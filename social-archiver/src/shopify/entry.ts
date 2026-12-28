/**
 * Wiring of the Shopify source for a run: state, Home Assistant sensors,
 * progress log, Discord discovery message, then the runner. The orchestrator
 * (`index.ts`) only calls {@link runShopifySource}.
 */

import { join } from 'node:path';
import type { Config } from '../config.js';
import { HaPublisher, SHOPIFY_PROFILE, resolveMqtt } from '../instagram/ha.js';
import { ProgressTracker, formatDuration, type ProgressLabels } from '../instagram/progress.js';
import { ProgressReporter } from '../instagram/reporter.js';
import { formatClock, getLogger } from '../log.js';
import type { DiscordNotifier, RunNotes } from '../notify.js';
import type { SourceResult } from '../types.js';
import { type ShopifySource, ShopifyProvider } from './provider.js';
import {
  DEFAULT_SHOPIFY_OPTIONS,
  type ShopifyOutcome,
  runShopify,
} from './runner.js';
import { shopKey } from './shop.js';
import { ShopifyStateStore } from './state.js';
import { ShopifyStorage } from './storage.js';
import type { Thumbnailer } from '../thumbs/thumbnailer.js';

const log = getLogger('shopify');
const haLog = getLogger('ha');

const LABELS: ProgressLabels = { items: 'products', at: '' };

/** Rough wall time per product before this run measured one (about 13 images). */
const FIRST_GUESS_MS_PER_PRODUCT = 6_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Replaceable parts, for tests. */
export interface ShopifyEntryDeps {
  source?: ShopifySource;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  thumbnailer?: Thumbnailer;
}

export async function runShopifySource(
  config: Config,
  results: SourceResult[],
  signal: AbortSignal,
  notifier: DiscordNotifier | undefined,
  deps: ShopifyEntryDeps = {},
): Promise<RunNotes> {
  const shops = config.shopify.shops;
  if (shops.length === 0) {
    log.info('no shops configured, skipping');
    return {};
  }
  const keys = shops.map(shopKey);
  log.info(
    `start: ${shops.length} shop(s) (${keys.join(', ')}), whole catalog, ` +
      `${config.shopify.concurrency} worker(s), ` +
      `Byparr ${config.byparrUrl ?? 'not set (only a shop with no Cloudflare challenge works)'}`,
  );

  const storage = new ShopifyStorage(config.outputDir, undefined, deps.thumbnailer);
  const state = new ShopifyStateStore(join(config.outputDir, '.social-archiver', 'shopify'));
  await state.load();
  const now = deps.now ?? Date.now;
  const progress = new ProgressTracker({ now });

  let publisher: HaPublisher | undefined;
  const mqtt = await resolveMqtt(config.mqtt);
  if (mqtt.credentials) {
    try {
      publisher = await HaPublisher.connect(
        mqtt.credentials,
        keys,
        state.haShops,
        haLog,
        undefined,
        SHOPIFY_PROFILE,
      );
      state.haShops = keys;
      await state.save();
    } catch (err) {
      haLog.warn(`could not connect to MQTT, continuing without sensors: ${(err as Error).message}`);
    }
  } else {
    haLog.info(`no Home Assistant sensors: ${mqtt.reason}`);
  }
  const reporter = new ProgressReporter(
    progress,
    log,
    config.progressIntervalSeconds * 1000,
    publisher,
    undefined,
    LABELS,
  );
  reporter.start();

  const notes: RunNotes = { source: 'shopify' };
  try {
    const source =
      deps.source ??
      new ShopifyProvider({
        pageDelayMs: config.shopify.pageDelayMs,
        ...(config.byparrUrl !== undefined ? { byparrUrl: config.byparrUrl } : {}),
        ...(config.byparrTimeoutMs !== undefined ? { byparrTimeoutMs: config.byparrTimeoutMs } : {}),
        ...(config.maxDownloadBytes !== undefined ? { maxDownloadBytes: config.maxDownloadBytes } : {}),
      });
    const msPerProduct =
      state.lastMsPerProduct ?? FIRST_GUESS_MS_PER_PRODUCT / config.shopify.concurrency;
    await reporter.publish();
    const outcome = await runShopify(shops, {
      source,
      storage,
      state,
      progress,
      options: { ...DEFAULT_SHOPIFY_OPTIONS, concurrency: config.shopify.concurrency },
      sleep: deps.sleep ?? sleep,
      now,
      log,
      signal,
      onDiscoveryDone: async (summary) => {
        const etaMs = summary.toDownload * msPerProduct;
        const etaAt = formatClock(new Date(now() + etaMs), new Date(now()));
        log.info(
          `discovery finished: ${summary.toDownload} product(s) to download ` +
            `(${summary.images} image(s)), first estimate ~${formatDuration(etaMs)} (${etaAt})` +
            `${summary.failedShops.length ? `, ${summary.failedShops.length} shop(s) skipped` : ''}`,
        );
        await reporter.publish();
        if (!notifier) return;
        try {
          await notifier.sendDiscovery(
            {
              source: 'shopify',
              toDownload: summary.toDownload,
              images: summary.images,
              alreadyArchived: summary.alreadyArchived,
              accounts: summary.shops,
              failedAccounts: summary.failedShops,
              etaMs,
              etaAt,
            },
            config.notifyEmpty,
          );
        } catch (err) {
          getLogger('discord').warn(`discovery message failed: ${(err as Error).message}`);
        }
      },
    });
    results.push(...outcome.shops);
    if (outcome.stopReason) notes.stopReason = outcome.stopReason;
    if (outcome.left > 0) notes.left = outcome.left;
    if (outcome.aborted) notes.stopped = true;
    progress.setPhase(
      outcome.aborted
        ? 'stopped'
        : outcome.stopReason || outcome.failedShops.length > 0
          ? 'error'
          : 'done',
    );
    logSummary(outcome);
  } catch (err) {
    progress.setPhase('error');
    progress.setStopReason((err as Error).message);
    throw err;
  } finally {
    await reporter.stop();
    await publisher?.close();
  }
  return notes;
}

/** The end-of-run summary. */
function logSummary(outcome: ShopifyOutcome): void {
  const saved = outcome.shops.reduce((sum, r) => sum + r.newItems, 0);
  const files = outcome.shops.reduce((sum, r) => sum + r.newMediaFiles, 0);
  const given = outcome.shops.reduce((sum, r) => sum + (r.failedItems ?? 0), 0);
  const parts = [`${saved} product(s) with news (${files} image file(s))`];
  if (given > 0) parts.push(`${given} not saved`);
  if (outcome.failedShops.length > 0) {
    parts.push(`${outcome.failedShops.length} shop(s) skipped: ${outcome.failedShops.join(', ')}`);
  }
  const how = outcome.aborted ? 'stopped' : outcome.stopReason ? 'cut short' : 'done';
  const line = `── summary: run ${how}, ${parts.join(', ')} ──`;
  if (outcome.stopReason || outcome.failedShops.length > 0) log.warn(line);
  else log.info(line);
  if (outcome.left > 0) log.info(`next run continues with the ${outcome.left} product(s) left`);
}
