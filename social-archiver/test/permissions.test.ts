import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../src/log.js';
import { ShopifyStorage } from '../src/shopify/storage.js';
import { applyArchiveUmask } from '../src/permissions.js';
import { Storage } from '../src/storage.js';
import { runBackfill } from '../src/thumbs/backfill.js';
import { Thumbnailer } from '../src/thumbs/thumbnailer.js';
import type { IngestItem } from '../src/types.js';
import { realProducts } from './shopify/helpers.js';
import { jpeg } from './thumbs/images.js';

let dir: string;
let previous: number;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-perm-'));
  previous = process.umask(0o077); // a hostile umask, like the one that made 750/640
  applyArchiveUmask();
});
afterEach(async () => {
  process.umask(previous);
  await rm(dir, { recursive: true, force: true });
});

const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

/** Every entry under `root` with its mode, to check them all at once. */
async function modes(root: string): Promise<Array<[string, number, boolean]>> {
  const out: Array<[string, number, boolean]> = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const path = join(root, e.name);
    out.push([path, await mode(path), e.isDirectory()]);
    if (e.isDirectory()) out.push(...(await modes(path)));
  }
  return out;
}

function expectReadable(entries: Array<[string, number, boolean]>): void {
  expect(entries.length).toBeGreaterThan(0);
  for (const [path, m, isDir] of entries) expect([path, m]).toEqual([path, isDir ? 0o755 : 0o644]);
}

const post = async (): Promise<IngestItem> => {
  const bytes = await jpeg(900, 600);
  return {
    id: 'p1',
    type: 'image',
    createdTime: '2026-01-01T00:00:00Z',
    caption: '',
    stats: {},
    url: 'https://example.com/p1',
    media: [{ kind: 'image', download: async () => bytes }],
    source: 'pixnoy',
  };
};

describe('archive permissions', () => {
  it('folders are 755 and files 644 for Instagram and Pinterest, thumbs/ included', async () => {
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0, thumbnailer: new Thumbnailer(silentLogger) });
    await storage.saveAccountItem('nasa', await post());
    await storage.saveQueryItem('Red Dress', await post());
    await storage.writeQueryMeta({ query: 'Red Dress', level: 1, from: 'seed' });

    expectReadable(await modes(join(dir, 'instagram')));
    expectReadable(await modes(join(dir, 'pinterest')));
  });

  it('the same for a Shopify product', async () => {
    const [product] = realProducts();
    const img = await jpeg(900, 600);
    const storage = new ShopifyStorage(dir, undefined, new Thumbnailer(silentLogger));
    await storage.save('zuiki.it', product, storage.plan('zuiki.it', product, new Set()), {
      download: async () => img,
      isGone: () => false,
      goneKeys: new Set(),
    });

    expectReadable(await modes(join(dir, 'shopify')));
  });

  it('the thumbs backfill writes readable thumbnails', async () => {
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0 });
    await storage.saveAccountItem('nasa', await post());

    await runBackfill({
      outputDir: dir,
      concurrency: 1,
      signal: new AbortController().signal,
      progressIntervalMs: 60_000,
      log: silentLogger,
    });

    const thumbs = join(dir, 'instagram', 'nasa', '2026-01-01_p1', 'thumbs');
    expectReadable(await modes(thumbs));
    expect(await mode(thumbs)).toBe(0o755);
  });
});
