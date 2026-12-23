/**
 * Shopify runner: for every shop, read the whole catalog, then download the
 * images of the products that are new or changed.
 *
 * Phase 1, discovery: page through `/products.json` (250 products a page, a
 * pause between pages; about 8 requests for a 1,700-product shop). This is
 * cheap, so every run does it in full: there is no cursor to keep. A shop that
 * fails (challenge, solver down, site errors) is marked in the state and
 * skipped for this run. Then each product is compared with the disk: not
 * archived yet, or an image file missing (a new image, or a replaced one: the
 * old file stays), means a download; a product whose metadata changed only
 * gets `metadata.yaml` rewritten, with no request.
 *
 * Phase 2, download: one queue of products, drained by a few workers. The CDN
 * needs no Byparr. Each product is saved whole (its missing images, then its
 * metadata). What is on disk is the record of what is done, so a restart
 * simply rebuilds the queue.
 *
 * Safety switch: when the CDN keeps refusing (20 failures in a row with no
 * success, or 30 minutes of cumulated pauses) the download stops for this run
 * instead of waiting for hours.
 */

import { HttpError, ImageNotFoundError, type Product, RateLimitError } from '@zweer/shopify-client';
import { formatTimestamp, type Logger } from '../log.js';
import type { ProgressTracker } from '../instagram/progress.js';
import type { SourceResult } from '../types.js';
import { shopKey } from './shop.js';
import type { ShopifySource } from './provider.js';
import type { ShopifyStateStore } from './state.js';
import { goneKey, type ProductPlan, type ShopifyStorage } from './storage.js';

export interface ShopifyOptions {
  /** Parallel products downloaded from the CDN. */
  concurrency: number;
  /** Failed attempts per product in one run before it is left for the next run. */
  maxAttempts: number;
  /** First back-off (ms) when the CDN refuses; doubles up to `maxCooldownMs`. */
  cooldownMs: number;
  maxCooldownMs: number;
  /** Refusals one product may absorb before it counts as a failed attempt. */
  maxBusyRetries: number;
  /** Safety switch: refusals in a row, with no success in between, that stop the run. */
  maxBusyStreak: number;
  /** Safety switch: cumulated pauses (ms) that stop the run. */
  maxPausedMs: number;
}

export const DEFAULT_SHOPIFY_OPTIONS: ShopifyOptions = {
  concurrency: 4,
  maxAttempts: 3,
  cooldownMs: 30_000,
  maxCooldownMs: 600_000,
  maxBusyRetries: 10,
  maxBusyStreak: 20,
  maxPausedMs: 30 * 60_000,
};

/** What the discovery found, for the end-of-discovery notification. */
export interface ShopifyDiscoverySummary {
  /** Products to download in this run, all shops. */
  toDownload: number;
  /** Image files to download in this run, all shops. */
  images: number;
  /** Products already complete on disk. */
  alreadyArchived: number;
  shops: number;
  failedShops: Array<{ username: string; error: string }>;
}

export interface ShopifyDeps {
  source: ShopifySource;
  storage: ShopifyStorage;
  state: ShopifyStateStore;
  progress: ProgressTracker;
  options: ShopifyOptions;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** The `[shopify]` logger; shops log through `log.child(<shop>)`. */
  log: Logger;
  signal?: AbortSignal;
  /** Called once, between discovery and download. */
  onDiscoveryDone?: (summary: ShopifyDiscoverySummary) => Promise<void>;
}

/** Per-shop outcome of a run, for the Discord summary. */
export interface ShopRunResult extends SourceResult {
  /** Products of the catalog. */
  catalog: number;
  /** Image files downloaded, new products and new versions alike. */
  images: number;
}

export interface ShopifyOutcome {
  shops: ShopRunResult[];
  /** Shops that failed and were skipped. */
  failedShops: string[];
  /** Why the download stopped early (safety switch), if it did. */
  stopReason?: string;
  /** Stopped by SIGTERM/abort. */
  aborted: boolean;
  /** Products left for a later run (stopped early or given up). */
  left: number;
}

interface Task {
  url: string;
  key: string;
  product: Product;
  plan: ProductPlan;
  attempts: number;
  busy: number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The CDN is refusing or overloaded: back off before the next product. */
function isBusy(err: unknown): boolean {
  if (err instanceof RateLimitError) return true;
  return err instanceof HttpError && (err.status === 429 || err.status === 403 || err.status >= 500);
}

/** Read a shop's whole catalog; one entry per product id (the first seen wins). */
async function discoverShop(
  url: string,
  key: string,
  deps: ShopifyDeps,
): Promise<Product[] | undefined> {
  const { source, state, progress, signal } = deps;
  const log = deps.log.child(key);
  const products = new Map<number, Product>();
  progress.setCurrentAccount(key);
  progress.startDiscovery(key, state.shop(key).knownTotal);
  log.info(`discovery: start, whole catalog (250 products a page)`);
  let pages = 0;
  for await (const page of source.catalog(url)) {
    if (signal?.aborted) return undefined;
    pages += 1;
    for (const product of page) {
      if (!products.has(product.id)) products.set(product.id, product);
    }
    progress.discoveryProgress(key, products.size);
    log.debug(`discovery: page ${pages}, ${page.length} products, ${products.size} so far`);
  }
  if (signal?.aborted) return undefined;
  progress.endDiscovery(key, products.size);
  state.shop(key).knownTotal = products.size;
  log.info(`discovery: done, ${products.size} products in ${pages} page(s)`);
  return [...products.values()];
}

/**
 * Run discovery for every shop, then drain the shared download queue.
 * Never throws for a single bad shop or product: those end up in the outcome.
 */
export async function runShopify(shops: string[], deps: ShopifyDeps): Promise<ShopifyOutcome> {
  const { storage, state, progress, options, sleep, now, log, signal } = deps;

  const results = new Map<string, ShopRunResult>();
  const keyOf = new Map<string, string>(shops.map((url) => [url, shopKey(url)]));
  for (const url of shops) {
    const key = shopKey(url);
    results.set(key, {
      source: 'shopify',
      target: key,
      bootstrap: state.isNew(key) && storage.isBootstrap(key),
      newItems: 0,
      newMediaFiles: 0,
      previews: [],
      failedItems: 0,
      catalog: 0,
      images: 0,
    });
  }
  const result = (key: string): ShopRunResult => results.get(key) as ShopRunResult;
  const failed = new Map<string, string>();
  const catalogs = new Map<string, Product[]>();

  // ── Phase 1: discovery ────────────────────────────────────────────────
  progress.setPhase('discovering');
  log.info(`── discovery: ${shops.length} shop(s) ──`);
  for (const url of shops) {
    if (signal?.aborted) break;
    const key = shopKey(url);
    try {
      const catalog = await discoverShop(url, key, deps);
      if (catalog) {
        catalogs.set(key, catalog);
        result(key).catalog = catalog.length;
        state.clearFailure(key);
      }
    } catch (err) {
      const error = message(err);
      result(key).error = error;
      failed.set(key, error);
      state.markFailed(key, error);
      progress.failAccount(key, error);
      progress.endDiscovery(key, 0);
      const since = state.shop(key).since;
      const when = since ? ` (failing since ${formatTimestamp(new Date(since))})` : '';
      log.child(key).error(`discovery failed, skipped this run: ${error}${when}`);
    }
    await state.save();
  }

  // ── Plan: compare the catalog with the disk ─────────────────────────────
  const tasks: Task[] = [];
  let alreadyArchived = 0;
  let images = 0;
  for (const url of shops) {
    const key = keyOf.get(url) as string;
    const catalog = catalogs.get(key);
    if (!catalog) continue;
    const goneKeys = new Set(state.shop(key).gone);
    let pending = 0;
    let refreshed = 0;
    for (const product of catalog) {
      if (signal?.aborted) break;
      const plan = storage.plan(key, product, goneKeys);
      if (plan.missing.length > 0) {
        tasks.push({ url, key, product, plan, attempts: 0, busy: 0 });
        pending += 1;
        images += plan.missing.length;
        continue;
      }
      try {
        // Complete on disk: only rewrite metadata.yaml if the shop changed it.
        const saved = await storage.save(key, product, plan, noDownload(goneKeys));
        if (saved.isNew) result(key).newItems += 1;
        else if (saved.metadataWritten) refreshed += 1;
      } catch (err) {
        result(key).failedItems = (result(key).failedItems ?? 0) + 1;
        log.child(key).warn(`product ${product.id} (${product.handle}) not saved: ${message(err)}`);
      }
    }
    const archived = catalog.length - pending;
    progress.plan(key, pending, archived);
    alreadyArchived += archived;
    if (refreshed > 0) log.child(key).info(`${refreshed} product(s) changed: metadata updated`);
  }
  if (!signal?.aborted) {
    await deps.onDiscoveryDone?.({
      toDownload: tasks.length,
      images,
      alreadyArchived,
      shops: shops.length,
      failedShops: [...failed].map(([username, error]) => ({ username, error })),
    });
  }

  // ── Phase 2: one queue, a few workers ──────────────────────────────────
  progress.setPhase('downloading');
  log.info(
    `── download: ${tasks.length} product(s), ${images} image(s) from ${shops.length - failed.size} shop(s), ` +
      `${alreadyArchived} already archived, ${options.concurrency} worker(s) ──`,
  );

  const cooldown = { until: 0, streak: 0, pausedMs: 0 };
  let stopReason: string | undefined;
  const stop = (reason: string): void => {
    if (stopReason) return;
    stopReason = reason;
    progress.setStopReason(reason);
    log.error(`download stopped for this run: ${reason}`);
  };

  const worker = async (): Promise<void> => {
    while (!signal?.aborted && !stopReason) {
      const task = tasks.shift();
      if (!task) return;
      const wait = cooldown.until - now();
      if (wait > 0) await sleep(wait);
      if (stopReason || signal?.aborted) {
        tasks.unshift(task);
        return;
      }
      const { key, product } = task;
      progress.setCurrentAccount(key);
      const slog = log.child(key);
      const shopState = state.shop(key);
      try {
        const goneKeys = new Set(shopState.gone);
        const saved = await storage.save(key, product, task.plan, {
          download: (image) => deps.source.download(task.url, image),
          isGone: (err) => err instanceof ImageNotFoundError,
          goneKeys,
        });
        const r = result(key);
        if (saved.isNew || saved.imagesDownloaded > 0) r.newItems += 1;
        r.newMediaFiles += saved.imagesDownloaded;
        r.images += saved.imagesDownloaded;
        if (saved.preview && r.previews.length < 3) r.previews.push(saved.preview);
        for (const image of saved.gone) {
          shopState.gone.push(goneKey(image));
          slog.warn(`image ${image.id} of ${product.handle} is gone from the CDN, skipped`);
        }
        cooldown.streak = 0;
        progress.complete(key);
        slog.debug(
          `saved ${product.handle} (${saved.imagesDownloaded} image(s)${saved.isNew ? ', new product' : ', new versions'})`,
        );
      } catch (err) {
        if (isBusy(err) && task.busy < options.maxBusyRetries) {
          task.busy += 1;
          cooldown.streak += 1;
          const backoff = Math.min(
            options.cooldownMs * 2 ** (cooldown.streak - 1),
            options.maxCooldownMs,
          );
          cooldown.pausedMs += backoff;
          cooldown.until = Math.max(cooldown.until, now() + backoff);
          tasks.push(task);
          if (cooldown.streak >= options.maxBusyStreak) {
            stop(`the CDN refused ${cooldown.streak} requests in a row (${message(err)})`);
          } else if (cooldown.pausedMs >= options.maxPausedMs) {
            stop(
              `the CDN kept refusing: ${Math.round(cooldown.pausedMs / 60_000)} min of pauses in this run`,
            );
          } else {
            log.warn(
              `CDN refused a request, all workers pause ${Math.round(backoff / 1000)}s ` +
                `(${cooldown.streak} in a row)`,
            );
          }
        } else {
          task.attempts += 1;
          if (task.attempts >= options.maxAttempts) {
            result(key).failedItems = (result(key).failedItems ?? 0) + 1;
            progress.fail(key);
            slog.warn(
              `product ${product.handle} given up for this run after ${task.attempts} attempts: ${message(err)}`,
            );
          } else {
            slog.debug(`product ${product.handle} failed (attempt ${task.attempts}): ${message(err)}`);
            tasks.push(task);
          }
        }
      }
    }
  };

  await Promise.all(Array.from({ length: options.concurrency }, () => worker()));

  // ── Wrap up ────────────────────────────────────────────────────────────
  // Whatever is still queued, or given up, is left for the next run.
  let left = tasks.length;
  for (const r of results.values()) left += r.failedItems ?? 0;
  for (const task of tasks) {
    const r = result(task.key);
    if (!r.error && !signal?.aborted && !stopReason) r.failedItems = (r.failedItems ?? 0) + 1;
  }
  const avg = progress.snapshot().avgMsPerPost;
  if (avg !== null) state.lastMsPerProduct = Math.round(avg);
  await state.save();
  progress.setCurrentAccount(null);

  const done = [...results.values()].reduce((sum, r) => sum + r.newItems, 0);
  const end = signal?.aborted ? 'stopped' : stopReason ? 'cut short' : 'done';
  log.info(`── download: ${end}, ${done} product(s) saved, ${left} left for a later run ──`);

  const outcome: ShopifyOutcome = {
    shops: shops.map((url) => result(keyOf.get(url) as string)),
    failedShops: [...failed.keys()],
    aborted: signal?.aborted ?? false,
    left,
  };
  if (stopReason) outcome.stopReason = stopReason;
  return outcome;
}

/** Save options for a product with nothing to download (metadata only). */
function noDownload(goneKeys: ReadonlySet<string>): Parameters<ShopifyStorage['save']>[3] {
  return {
    download: async () => {
      throw new Error('nothing to download');
    },
    isGone: () => false,
    goneKeys,
  };
}
