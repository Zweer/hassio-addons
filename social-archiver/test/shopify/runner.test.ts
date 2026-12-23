import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError, ImageNotFoundError, RateLimitError } from '@zweer/shopify-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProgressTracker } from '../../src/instagram/progress.js';
import {
  DEFAULT_SHOPIFY_OPTIONS,
  type ShopifyDeps,
  type ShopifyDiscoverySummary,
  runShopify,
} from '../../src/shopify/runner.js';
import { ShopifyStateStore } from '../../src/shopify/state.js';
import { ShopifyStorage } from '../../src/shopify/storage.js';
import { memoryLogger } from '../logging.js';
import { FakeSource, SHOP, realProducts, replaceImage, restamp } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-shopify-runner-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const [a, b, c] = realProducts();
const products = [a!, b!, c!];

/** Everything a run needs, over a temp archive. `sleeps` records the pauses. */
function setup(source: FakeSource, over: Partial<ShopifyDeps['options']> = {}) {
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const logs = memoryLogger();
  const state = new ShopifyStateStore(join(dir, '.social-archiver', 'shopify'));
  const storage = new ShopifyStorage(dir);
  const progress = new ProgressTracker({ now: () => clock });
  const summaries: ShopifyDiscoverySummary[] = [];
  const deps: ShopifyDeps = {
    source,
    storage,
    state,
    progress,
    options: { ...DEFAULT_SHOPIFY_OPTIONS, concurrency: 2, ...over },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    log: logs.log.child('shopify'),
    onDiscoveryDone: async (s) => {
      summaries.push(s);
    },
  };
  return { deps, sleeps, logs, state, storage, progress, summaries };
}

function shopWith(source: FakeSource, items = products, perPage = 2): void {
  const pages = [];
  for (let i = 0; i < items.length; i += perPage) pages.push(items.slice(i, i + perPage));
  source.catalogs.set(SHOP, pages);
}

const productDir = (p: (typeof products)[number]): string =>
  join(dir, 'shopify', 'zuiki.it', `${p.createdAt.slice(0, 10)}_${p.id}`);

describe('first pass', () => {
  it('reads the whole catalog and saves every product once, with every image', async () => {
    const source = new FakeSource();
    shopWith(source);
    const { deps, summaries, state } = setup(source);

    const outcome = await runShopify([SHOP], deps);

    expect(source.downloaded).toHaveLength(12);
    expect(outcome.aborted).toBe(false);
    expect(outcome.left).toBe(0);
    expect(outcome.failedShops).toEqual([]);
    expect(outcome.shops).toHaveLength(1);
    expect(outcome.shops[0]).toMatchObject({
      source: 'shopify',
      target: 'zuiki.it',
      bootstrap: true,
      newItems: 3,
      newMediaFiles: 12,
      images: 12,
      catalog: 3,
      failedItems: 0,
    });
    expect(outcome.shops[0]?.previews.length).toBeLessThanOrEqual(3);
    expect(outcome.shops[0]?.previews.length).toBeGreaterThan(0);
    for (const p of products) {
      const files = await readdir(productDir(p));
      expect(files.filter((f) => f.endsWith('.jpg'))).toHaveLength(4);
      expect(files).toContain('metadata.yaml');
    }
    expect(summaries).toEqual([
      { toDownload: 3, images: 12, alreadyArchived: 0, shops: 1, failedShops: [] },
    ]);
    expect(state.shop('zuiki.it').knownTotal).toBe(3);
  });

  it('downloads with the configured concurrency, never more', async () => {
    const source = new FakeSource();
    source.delayMs = 5;
    shopWith(source);
    const { deps } = setup(source, { concurrency: 2 });

    await runShopify([SHOP], deps);

    expect(source.maxActive).toBe(2);
  });

  it('archives a product listed on two pages once', async () => {
    const source = new FakeSource();
    source.catalogs.set(SHOP, [[a!, b!], [b!, c!]]);
    const { deps } = setup(source);

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.shops[0]).toMatchObject({ newItems: 3, catalog: 3 });
    expect(source.downloaded).toHaveLength(12);
  });

  it('reports progress per shop and overall', async () => {
    const source = new FakeSource();
    shopWith(source);
    const { deps, progress } = setup(source);

    await runShopify([SHOP], deps);

    const snapshot = progress.snapshot();
    expect(snapshot).toMatchObject({ total: 3, done: 3, failed: 0, remaining: 0, percent: 100 });
    expect(snapshot.accounts[0]).toMatchObject({
      username: 'zuiki.it',
      discovered: 3,
      discoveryDone: true,
      total: 3,
      done: 3,
    });
  });

  it('logs the phases under [shopify] and [shopify/<shop>]', async () => {
    const source = new FakeSource();
    shopWith(source);
    const { deps, logs } = setup(source);

    await runShopify([SHOP], deps);

    const text = logs.text();
    expect(text).toContain('[shopify] ── discovery: 1 shop(s) ──');
    expect(text).toContain('[shopify/zuiki.it] discovery: start, whole catalog');
    expect(text).toContain('[shopify/zuiki.it] discovery: done, 3 products in 2 page(s)');
    expect(text).toContain('[shopify] ── download: 3 product(s), 12 image(s) from 1 shop(s)');
    expect(text).toContain('[shopify] ── download: done, 3 product(s) saved, 0 left for a later run ──');
  });
});

describe('later passes', () => {
  it('downloads nothing and writes nothing when nothing changed', async () => {
    const source = new FakeSource();
    shopWith(source);
    await runShopify([SHOP], setup(source).deps);
    source.downloaded.length = 0;
    const metadata = await readFile(join(productDir(a!), 'metadata.yaml'), 'utf8');
    const second = setup(source);

    const outcome = await runShopify([SHOP], second.deps);

    expect(source.downloaded).toEqual([]);
    expect(outcome.shops[0]).toMatchObject({ bootstrap: false, newItems: 0, newMediaFiles: 0, catalog: 3 });
    expect(second.summaries[0]).toMatchObject({ toDownload: 0, images: 0, alreadyArchived: 3 });
    expect(await readFile(join(productDir(a!), 'metadata.yaml'), 'utf8')).toBe(metadata);
  });

  it('downloads only the new product', async () => {
    const source = new FakeSource();
    shopWith(source, [a!, b!]);
    await runShopify([SHOP], setup(source).deps);
    source.downloaded.length = 0;
    shopWith(source, [c!, a!, b!]);

    const outcome = await runShopify([SHOP], setup(source).deps);

    expect(source.downloaded).toHaveLength(4);
    expect(outcome.shops[0]).toMatchObject({ newItems: 1, newMediaFiles: 4 });
    expect(existsSync(productDir(c!))).toBe(true);
  });

  it('keeps both versions of a replaced image (new id) and downloads only the new one', async () => {
    const source = new FakeSource();
    shopWith(source);
    await runShopify([SHOP], setup(source).deps);
    source.downloaded.length = 0;
    shopWith(source, [replaceImage(a!, 2, 777, '1801111111'), b!, c!]);

    const outcome = await runShopify([SHOP], setup(source).deps);

    expect(source.downloaded).toEqual(['777_1801111111']);
    expect(outcome.shops[0]).toMatchObject({ newItems: 1, newMediaFiles: 1, images: 1 });
    const files = await readdir(productDir(a!));
    expect(files).toContain('72263457997147_1778034956.jpg');
    expect(files).toContain('777_1801111111.jpg');
    expect(files.filter((f) => f.endsWith('.jpg'))).toHaveLength(5);
  });

  it('keeps both versions of an image replaced in place (same id, new ?v=)', async () => {
    const source = new FakeSource();
    shopWith(source);
    await runShopify([SHOP], setup(source).deps);
    source.downloaded.length = 0;
    shopWith(source, [a!, restamp(b!, 0, '1809999999'), c!]);

    await runShopify([SHOP], setup(source).deps);

    expect(source.downloaded).toEqual(['71181907558747_1809999999']);
    const files = await readdir(productDir(b!));
    expect(files).toContain('71181907558747_1774062977.jpg');
    expect(files).toContain('71181907558747_1809999999.jpg');
  });

  it('rewrites metadata.yaml, without any download, when only the product data changed', async () => {
    const source = new FakeSource();
    shopWith(source);
    await runShopify([SHOP], setup(source).deps);
    source.downloaded.length = 0;
    shopWith(source, [{ ...a!, title: 'Abito in raso, nuovo titolo' }, b!, c!]);
    const second = setup(source);

    const outcome = await runShopify([SHOP], second.deps);

    expect(source.downloaded).toEqual([]);
    expect(outcome.shops[0]?.newItems).toBe(0);
    expect(await readFile(join(productDir(a!), 'metadata.yaml'), 'utf8')).toContain(
      'title: "Abito in raso, nuovo titolo"',
    );
    expect(second.logs.text()).toContain('1 product(s) changed: metadata updated');
  });

  it('resumes after a stop: what is on disk is not downloaded again', async () => {
    const source = new FakeSource();
    shopWith(source);
    const controller = new AbortController();
    let count = 0;
    source.onDownload = () => {
      count += 1;
      if (count === 5) controller.abort();
    };
    const first = setup(source, { concurrency: 1 });
    first.deps.signal = controller.signal;

    const stopped = await runShopify([SHOP], first.deps);

    expect(stopped.aborted).toBe(true);
    expect(stopped.left).toBeGreaterThan(0);
    source.onDownload = undefined;
    const done = source.downloaded.length;

    const resumed = await runShopify([SHOP], setup(source).deps);

    expect(resumed.left).toBe(0);
    expect(source.downloaded).toHaveLength(12);
    expect(new Set(source.downloaded).size).toBe(12);
    expect(done).toBeLessThan(12);
  });
});

describe('failures', () => {
  it('skips a shop whose discovery fails and still serves the others', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.broken.set('https://broken.example.com', new Error('Cloudflare challenge'));
    const { deps, state, summaries, logs, progress } = setup(source);

    const outcome = await runShopify(['https://broken.example.com', SHOP], deps);

    expect(outcome.failedShops).toEqual(['broken.example.com']);
    expect(outcome.shops[0]).toMatchObject({ target: 'broken.example.com', error: 'Cloudflare challenge' });
    expect(outcome.shops[1]).toMatchObject({ target: 'zuiki.it', newItems: 3 });
    expect(state.shop('broken.example.com')).toMatchObject({ lastError: 'Cloudflare challenge' });
    expect(state.shop('broken.example.com').since).toBeDefined();
    expect(summaries[0]?.failedShops).toEqual([
      { username: 'broken.example.com', error: 'Cloudflare challenge' },
    ]);
    expect(logs.text()).toContain('[shopify/broken.example.com] discovery failed, skipped this run: Cloudflare challenge');
    expect(progress.snapshot().failedAccounts).toEqual(['broken.example.com']);
  });

  it('forgets the failure once the shop works again', async () => {
    const source = new FakeSource();
    source.broken.set(SHOP, new Error('down'));
    const first = setup(source);
    await runShopify([SHOP], first.deps);
    expect(first.state.shop('zuiki.it').lastError).toBe('down');

    source.broken.clear();
    shopWith(source);
    await runShopify([SHOP], { ...first.deps, progress: new ProgressTracker({ now: Date.now }) });

    expect(first.state.shop('zuiki.it').lastError).toBeUndefined();
    expect(first.state.shop('zuiki.it').since).toBeUndefined();
  });

  it('retries a product that fails, then gives up after maxAttempts and leaves it for the next run', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.failures.set(72263457800539, [new Error('disk'), new Error('disk'), new Error('disk')]);
    const { deps, logs } = setup(source, { concurrency: 1, maxAttempts: 3 });

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.shops[0]).toMatchObject({ newItems: 2, failedItems: 1 });
    expect(outcome.left).toBe(1);
    expect(outcome.stopReason).toBeUndefined();
    expect(logs.text()).toContain('given up for this run after 3 attempts: disk');
    expect(existsSync(productDir(a!))).toBe(false);

    const next = await runShopify([SHOP], setup(source).deps);
    expect(next.shops[0]).toMatchObject({ newItems: 1, failedItems: 0 });
    expect(next.left).toBe(0);
  });

  it('recovers when the failure was transient (a second attempt works)', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.failures.set(72263457800539, [new Error('blip')]);
    const { deps } = setup(source, { concurrency: 1 });

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.shops[0]).toMatchObject({ newItems: 3, failedItems: 0 });
  });

  it('skips an image the CDN does not have, remembers it, and does not ask again', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.failures.set(72263457800539, [new ImageNotFoundError('https://cdn.shopify.com/x.jpg')]);
    const first = setup(source);

    const outcome = await runShopify([SHOP], first.deps);

    expect(outcome.shops[0]).toMatchObject({ newItems: 3, newMediaFiles: 11, failedItems: 0 });
    expect(first.state.shop('zuiki.it').gone).toEqual(['10466659402075:72263457800539:1778034955']);
    expect(first.logs.text()).toContain('image 72263457800539 of z6026ab-abito-in-raso is gone from the CDN');
    source.downloaded.length = 0;

    const again = await runShopify([SHOP], { ...setup(source).deps, state: first.state });

    expect(source.downloaded).toEqual([]);
    expect(again.shops[0]?.newItems).toBe(0);
  });
});

describe('safety switch', () => {
  it('pauses all workers when the CDN refuses, then carries on', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.failures.set(72263457669467, [new HttpError(429, 'https://cdn.shopify.com/x')]);
    const { deps, sleeps, logs } = setup(source, { concurrency: 1, cooldownMs: 1000 });

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.stopReason).toBeUndefined();
    expect(outcome.shops[0]?.newItems).toBe(3);
    expect(sleeps).toContain(1000);
    expect(logs.text()).toContain('CDN refused a request, all workers pause 1s (1 in a row)');
  });

  it('stops the run after too many refusals in a row, keeping the rest for the next run', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.alwaysFail = new HttpError(503, 'https://cdn.shopify.com/x');
    const { deps, state, logs } = setup(source, {
      concurrency: 1,
      cooldownMs: 10,
      maxCooldownMs: 10,
      maxBusyStreak: 4,
    });

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.stopReason).toMatch(/the CDN refused 4 requests in a row/);
    expect(outcome.left).toBe(3);
    expect(outcome.shops[0]?.newItems).toBe(0);
    expect(logs.text()).toContain('download stopped for this run: the CDN refused 4 requests in a row');
    expect(state.lastMsPerProduct).toBeUndefined();
  });

  it('stops after too much time spent paused', async () => {
    const source = new FakeSource();
    shopWith(source);
    source.alwaysFail = new RateLimitError('https://cdn.shopify.com/x');
    const { deps } = setup(source, {
      concurrency: 1,
      cooldownMs: 600_000,
      maxCooldownMs: 600_000,
      maxPausedMs: 1_200_000,
      maxBusyStreak: 50,
    });

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.stopReason).toMatch(/the CDN kept refusing: 20 min of pauses/);
  });

  it('counts a refusal that keeps coming for one product as a failed attempt', async () => {
    const source = new FakeSource();
    shopWith(source, [a!]);
    source.alwaysFail = new HttpError(503, 'https://cdn.shopify.com/x');
    const { deps } = setup(source, {
      concurrency: 1,
      cooldownMs: 1,
      maxCooldownMs: 1,
      maxBusyRetries: 2,
      maxAttempts: 1,
      maxBusyStreak: 100,
    });

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.shops[0]?.failedItems).toBe(1);
    expect(outcome.stopReason).toBeUndefined();
  });
});

describe('stop and notes', () => {
  it('does not announce a discovery when stopped first, and ends aborted', async () => {
    const source = new FakeSource();
    shopWith(source);
    const controller = new AbortController();
    controller.abort();
    const { deps, summaries } = setup(source);
    deps.signal = controller.signal;

    const outcome = await runShopify([SHOP], deps);

    expect(outcome.aborted).toBe(true);
    expect(summaries).toEqual([]);
    expect(source.downloaded).toEqual([]);
  });

  it('remembers the pace for the next first estimate', async () => {
    const source = new FakeSource();
    shopWith(source);
    let t = 0;
    const { deps, state } = setup(source, { concurrency: 1 });
    deps.progress = new ProgressTracker({ now: () => (t += 1000) });

    await runShopify([SHOP], deps);

    expect(state.lastMsPerProduct).toBeGreaterThan(0);
  });
});
