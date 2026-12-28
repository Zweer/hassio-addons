import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/log.js';
import { ShopifyStorage } from '../../src/shopify/storage.js';
import { Storage } from '../../src/storage.js';
import { Thumbnailer } from '../../src/thumbs/thumbnailer.js';
import type { IngestItem } from '../../src/types.js';
import { realProducts } from '../shopify/helpers.js';
import { GARBAGE, jpeg } from './images.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-thumbs-int-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const item = (id: string, source: string, media: IngestItem['media']): IngestItem => ({
  id,
  type: 'image',
  createdTime: '2026-01-01T00:00:00Z',
  caption: 'hello',
  stats: {},
  url: `https://example.com/${id}`,
  media,
  source,
});

const image = (bytes: Uint8Array): IngestItem['media'][number] => ({ kind: 'image', download: async () => bytes });
const video = (): IngestItem['media'][number] => ({
  kind: 'video',
  download: async () => new Uint8Array([0, 0, 0, 1]),
});

/** metadata.yaml without the clock line. */
const meta = async (path: string): Promise<string> =>
  (await readFile(path, 'utf8')).replace(/^downloaded_at:.*$/m, '');

describe('Storage with thumbnails (Instagram / Pinterest)', () => {
  it('writes thumbs/ inside the committed folder, with metadata.yaml unchanged', async () => {
    const img = await jpeg(1200, 900);
    const plainDir = join(dir, 'plain');
    const withDir = join(dir, 'with');
    const make = (out: string, thumbs: boolean) =>
      new Storage({
        outputDir: out,
        requestDelayMs: 0,
        ...(thumbs ? { thumbnailer: new Thumbnailer(silentLogger) } : {}),
      });
    const post = () => item('p1', 'pixnoy', [image(img), video(), image(img)]);

    await make(plainDir, false).saveAccountItem('nasa', post());
    const saved = await make(withDir, true).saveAccountItem('nasa', post());

    const folder = join(withDir, 'instagram', 'nasa', '2026-01-01_p1');
    expect(saved.folder).toBe(folder);
    expect(saved.mediaCount).toBe(3);
    expect(existsSync(`${folder}.partial`)).toBe(false);
    expect((await readdir(join(folder, 'thumbs'))).sort()).toEqual(['001.webp', '003.webp']);
    expect(await meta(join(folder, 'metadata.yaml'))).toBe(
      await meta(join(plainDir, 'instagram', 'nasa', '2026-01-01_p1', 'metadata.yaml')),
    );
  });

  it('a corrupt image does not fail the save: logged, counted, marked', async () => {
    const thumbnailer = new Thumbnailer(silentLogger);
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0, thumbnailer });

    const saved = await storage.saveQueryItem('Red Dress', item('7', 'pinterest', [image(GARBAGE)]));

    expect(saved.mediaCount).toBe(1);
    expect(thumbnailer.stats).toEqual({ created: 0, failed: 1 });
    const folder = join(dir, 'pinterest', 'red-dress', '7');
    expect(await readdir(join(folder, 'thumbs'))).toEqual(['001.fail']);
    expect(existsSync(join(folder, '001.jpg'))).toBe(true);
  });

  it('thumbs/ does not change dedup, folder lists or counts, also for a fresh Storage', async () => {
    const img = await jpeg(800, 600);
    const first = new Storage({ outputDir: dir, requestDelayMs: 0, thumbnailer: new Thumbnailer(silentLogger) });
    await first.saveAccountItem('nasa', item('p1', 'pixnoy', [image(img)]));
    await first.saveAccountItem('nasa', item('p2', 'pixnoy', [image(img), image(img)]));
    await first.saveQueryItem('Red Dress', item('111', 'pinterest', [image(img)]));
    await first.saveQueryItem('Blue Dress', item('222', 'pinterest', [image(img)]));

    // a new process: everything comes from the directory scan
    const fresh = new Storage({ outputDir: dir, requestDelayMs: 0 });
    expect([...fresh.accountArchivedIds('nasa')].sort()).toEqual(['p1', 'p2']);
    expect(fresh.listAccountFolders('nasa').sort()).toEqual(['2026-01-01_p1', '2026-01-01_p2']);
    expect(fresh.isAccountItemArchived('nasa', item('p1', 'pixnoy', []))).toBe(true);
    expect(fresh.findArchivedPin('111')).toBe('red-dress');
    expect(fresh.findArchivedPin('222')).toBe('blue-dress');
    expect(fresh.findArchivedPin('thumbs')).toBeUndefined();
    expect(fresh.isQueryItemArchived('Red Dress', item('111', 'pinterest', []))).toBe(true);
    expect(fresh.isBootstrap('nasa')).toBe(false);
  });

  it('a download that fails midway leaves a .partial folder that is not archived', async () => {
    const img = await jpeg(800, 600);
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0, thumbnailer: new Thumbnailer(silentLogger) });
    const broken = { kind: 'image' as const, download: async (): Promise<Uint8Array> => { throw new Error('boom'); } };

    await expect(storage.saveAccountItem('nasa', item('p9', 'pixnoy', [image(img), broken]))).rejects.toThrow('boom');

    expect(storage.isAccountItemArchived('nasa', item('p9', 'pixnoy', []))).toBe(false);
    expect(new Storage({ outputDir: dir, requestDelayMs: 0 }).accountArchivedIds('nasa').size).toBe(0);
    expect(existsSync(join(dir, 'instagram', 'nasa', '2026-01-01_p9', 'thumbs'))).toBe(false);
  });
});

describe('ShopifyStorage with thumbnails', () => {
  const NONE = new Set<string>();
  const [product] = realProducts();
  const options = (bytes: (id: number) => Uint8Array) => ({
    download: async (i: { id: number }) => bytes(i.id),
    isGone: () => false,
    goneKeys: NONE,
  });

  it('thumbnails go into the new product folder with the commit; metadata and plan ignore them', async () => {
    const img = await jpeg(1500, 1000);
    const plainDir = join(dir, 'plain');
    const plain = new ShopifyStorage(plainDir, () => new Date('2026-12-24T10:00:00Z'));
    const storage = new ShopifyStorage(join(dir, 'with'), () => new Date('2026-12-24T10:00:00Z'), new Thumbnailer(silentLogger));
    await plain.save('zuiki.it', product, plain.plan('zuiki.it', product, NONE), options(() => img));
    const saved = await storage.save('zuiki.it', product, storage.plan('zuiki.it', product, NONE), options(() => img));

    expect(saved.isNew).toBe(true);
    expect(existsSync(`${saved.folder}.partial`)).toBe(false);
    const files = (await readdir(saved.folder, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
    const thumbs = await readdir(join(saved.folder, 'thumbs'));
    expect(thumbs.sort()).toEqual(files.filter((f) => f !== 'metadata.yaml').map((f) => f.replace(/\.\w+$/, '.webp')).sort());
    expect(thumbs.length).toBe(product.images.length);
    const plainFolder = plain.folderPath('zuiki.it', plain.plan('zuiki.it', product, NONE).folder as string);
    expect(await meta(join(saved.folder, 'metadata.yaml'))).toBe(await meta(join(plainFolder, 'metadata.yaml')));

    // dedup / counts / plan: same as without thumbnails, also for a fresh instance
    const fresh = new ShopifyStorage(join(dir, 'with'));
    expect(fresh.count('zuiki.it')).toBe(1);
    expect(fresh.plan('zuiki.it', product, NONE).missing).toEqual([]);
  });

  it('adds the thumbnail of an image downloaded later into the existing folder', async () => {
    const img = await jpeg(900, 900);
    const storage = new ShopifyStorage(dir, undefined, new Thumbnailer(silentLogger));
    const plan = storage.plan('zuiki.it', product, NONE);
    await storage.save('zuiki.it', product, { ...plan, missing: plan.missing.slice(0, 1) }, options(() => img));
    const second = storage.plan('zuiki.it', product, NONE);
    expect(second.missing.length).toBe(product.images.length - 1);
    const saved = await storage.save('zuiki.it', product, second, options(() => img));

    expect(saved.isNew).toBe(false);
    expect((await readdir(join(saved.folder, 'thumbs'))).length).toBe(product.images.length);
    expect(storage.plan('zuiki.it', product, NONE).missing).toEqual([]);
  });

  it('a corrupt image is still saved', async () => {
    const thumbnailer = new Thumbnailer(silentLogger);
    const storage = new ShopifyStorage(dir, undefined, thumbnailer);
    const saved = await storage.save('zuiki.it', product, storage.plan('zuiki.it', product, NONE), options(() => GARBAGE));

    expect(saved.imagesDownloaded).toBe(product.images.length);
    expect(thumbnailer.stats.failed).toBe(product.images.length);
    expect(storage.plan('zuiki.it', product, NONE).missing).toEqual([]);
  });
});
