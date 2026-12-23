import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from '@zweer/shopify-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { configureLogging } from '../../src/log.js';
import type { DiscordNotifier } from '../../src/notify.js';
import { runShopifySource } from '../../src/shopify/entry.js';
import type { SourceResult } from '../../src/types.js';
import { memoryLogger } from '../logging.js';
import { FakeSource, SHOP, realProducts } from './helpers.js';

let dir: string;
let logs: ReturnType<typeof memoryLogger>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-shopify-entry-'));
  logs = memoryLogger();
  configureLogging({
    level: 'debug',
    color: false,
    stdout: (line) => logs.lines.push(line),
    stderr: (line) => logs.lines.push(line),
  });
});
afterEach(async () => {
  configureLogging({});
  await rm(dir, { recursive: true, force: true });
});

const config = (extra: Record<string, string> = {}) =>
  loadConfig({ SA_OUTPUT_DIR: dir, SA_SHOPIFY_SHOPS: SHOP, SA_SHOPIFY_CONCURRENCY: '2', ...extra }, []);

function catalogSource(): FakeSource {
  const source = new FakeSource();
  source.catalogs.set(SHOP, [realProducts()]);
  return source;
}

const notifier = () => ({ sendDiscovery: vi.fn(async () => {}) }) as unknown as DiscordNotifier & {
  sendDiscovery: ReturnType<typeof vi.fn>;
};

describe('runShopifySource', () => {
  it('does nothing without shops', async () => {
    const results: SourceResult[] = [];

    const notes = await runShopifySource(
      loadConfig({ SA_OUTPUT_DIR: dir }, []),
      results,
      new AbortController().signal,
      undefined,
    );

    expect(notes).toEqual({});
    expect(results).toEqual([]);
    expect(logs.lines.join('\n')).toContain('[shopify] no shops configured, skipping');
    expect(existsSync(join(dir, 'shopify'))).toBe(false);
  });

  it('archives the shop, logs the phases and returns the results', async () => {
    const results: SourceResult[] = [];

    const notes = await runShopifySource(config(), results, new AbortController().signal, undefined, {
      source: catalogSource(),
      sleep: async () => {},
    });

    expect(notes).toEqual({ source: 'shopify' });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ source: 'shopify', target: 'zuiki.it', newItems: 3, newMediaFiles: 12 });
    const text = logs.lines.join('\n');
    expect(text).toContain('[shopify] start: 1 shop(s) (zuiki.it), whole catalog, 2 worker(s)');
    expect(text).toContain('[shopify] discovery finished: 3 product(s) to download (12 image(s)), first estimate');
    expect(text).toContain('[shopify] ── summary: run done, 3 product(s) with news (12 image file(s)) ──');
    expect(text).toContain('[ha] no Home Assistant sensors:');
    expect(existsSync(join(dir, '.social-archiver', 'shopify', 'state.json'))).toBe(true);
    const state = JSON.parse(await readFile(join(dir, '.social-archiver', 'shopify', 'state.json'), 'utf8'));
    expect(state.shops['zuiki.it'].knownTotal).toBe(3);
    expect(state.lastMsPerProduct).toBeGreaterThanOrEqual(0);
  });

  it('sends the Discord discovery message with the product and image counts and the ETA', async () => {
    const discord = notifier();

    await runShopifySource(config(), [], new AbortController().signal, discord, {
      source: catalogSource(),
      sleep: async () => {},
    });

    expect(discord.sendDiscovery).toHaveBeenCalledTimes(1);
    const [notice, notifyEmpty] = discord.sendDiscovery.mock.calls[0] as [Record<string, unknown>, boolean];
    expect(notice).toMatchObject({
      source: 'shopify',
      toDownload: 3,
      images: 12,
      alreadyArchived: 0,
      accounts: 1,
      failedAccounts: [],
    });
    expect(notice.etaMs).toBe(9_000);
    expect(typeof notice.etaAt).toBe('string');
    expect(notifyEmpty).toBe(false);
  });

  it('survives a failing Discord discovery message', async () => {
    const discord = {
      sendDiscovery: vi.fn(async () => {
        throw new Error('webhook down');
      }),
    } as unknown as DiscordNotifier;
    const results: SourceResult[] = [];

    await runShopifySource(config(), results, new AbortController().signal, discord, {
      source: catalogSource(),
      sleep: async () => {},
    });

    expect(results[0]?.newItems).toBe(3);
    expect(logs.lines.join('\n')).toContain('[discord] discovery message failed: webhook down');
  });

  it('reports a shop that failed in the log and in the notes of a clean run', async () => {
    const source = new FakeSource();
    source.broken.set(SHOP, new Error('Cloudflare challenge'));
    const results: SourceResult[] = [];

    const notes = await runShopifySource(config(), results, new AbortController().signal, undefined, {
      source,
      sleep: async () => {},
    });

    expect(notes).toEqual({ source: 'shopify' });
    expect(results[0]).toMatchObject({ target: 'zuiki.it', error: 'Cloudflare challenge' });
    expect(logs.lines.join('\n')).toMatch(/WARN {2}\[shopify\] ── summary: run done, 0 product\(s\) with news \(0 image file\(s\)\), 1 shop\(s\) skipped: zuiki.it ──/);
  });

  it('puts the stop reason and the products left in the notes', async () => {
    const source = catalogSource();
    source.alwaysFail = new HttpError(503, 'https://cdn.shopify.com/x');
    const results: SourceResult[] = [];

    const notes = await runShopifySource(
      config({ SA_SHOPIFY_CONCURRENCY: '1' }),
      results,
      new AbortController().signal,
      undefined,
      { source, sleep: async () => {} },
    );

    expect(notes.source).toBe('shopify');
    expect(notes.stopReason).toMatch(/the CDN kept refusing: \d+ min of pauses/);
    expect(notes.left).toBe(3);
    expect(logs.lines.join('\n')).toContain('next run continues with the 3 product(s) left');
  });

  it('marks a stopped run', async () => {
    const controller = new AbortController();
    controller.abort();

    const notes = await runShopifySource(config(), [], controller.signal, undefined, {
      source: catalogSource(),
      sleep: async () => {},
    });

    expect(notes).toMatchObject({ source: 'shopify', stopped: true });
  });
});
