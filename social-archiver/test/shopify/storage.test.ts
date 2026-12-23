import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type SaveOptions,
  ShopifyStorage,
  goneKey,
  htmlToText,
  imageFileName,
} from '../../src/shopify/storage.js';
import { realProducts, replaceImage, restamp } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-shopify-storage-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SHOP = 'zuiki.it';
const NONE = new Set<string>();
const [first, second] = realProducts() as [
  ReturnType<typeof realProducts>[number],
  ReturnType<typeof realProducts>[number],
];
const FOLDER = join('shopify', SHOP, '2026-05-05_10466659402075');

function options(over: Partial<SaveOptions> = {}): SaveOptions & { calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    download: async (image) => {
      calls.push(image.id);
      return new Uint8Array([1, 2, 3]);
    },
    isGone: (err) => (err as Error).message === 'gone',
    goneKeys: NONE,
    ...over,
  };
}

describe('htmlToText', () => {
  it('turns the description markup into plain lines', () => {
    const html =
      "Abito lungo<div><br></div><div>La modella indossa la taglia IT S</div><div>L' altezza &amp; peso &lt;ok&gt;</div>";

    expect(htmlToText(html)).toBe(
      "Abito lungo\n\nLa modella indossa la taglia IT S\nL' altezza & peso <ok>",
    );
  });

  it('collapses runs of blank lines and trims', () => {
    expect(htmlToText('<p>a</p><p></p><p></p><p></p><p>b</p>  ')).toBe('a\n\nb');
  });
});

describe('imageFileName / goneKey', () => {
  it('names a file after the image id and the v stamp', () => {
    const image = first.images[0];

    expect(image && imageFileName(image)).toBe('72263457669467_1778034954.jpg');
    expect(image && goneKey(image)).toBe('10466659402075:72263457669467:1778034954');
  });

  it('uses 0 without a stamp and keeps the extension of the CDN file', () => {
    const image = {
      ...first.images[0]!,
      version: null,
      src: 'https://cdn.shopify.com/s/files/1/0/files/Foto.PNG',
    };

    expect(imageFileName(image)).toBe('72263457669467_0.png');
  });
});

describe('ShopifyStorage', () => {
  it('writes a new product as <date>_<id> with its images and metadata', async () => {
    const storage = new ShopifyStorage(dir);
    const opts = options();

    const saved = await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), opts);

    const folder = join(dir, FOLDER);
    expect(saved).toMatchObject({ folder, isNew: true, imagesDownloaded: 4, metadataWritten: true });
    expect(saved.preview).toBe(join(folder, '72263457669467_1778034954.jpg'));
    expect((await readdir(folder)).sort()).toEqual([
      '72263457669467_1778034954.jpg',
      '72263457800539_1778034955.jpg',
      '72263457997147_1778034956.jpg',
      '72263458357595_1778034957.jpg',
      'metadata.yaml',
    ]);
    expect(existsSync(`${folder}.partial`)).toBe(false);
    expect(storage.count(SHOP)).toBe(1);
  });

  it('writes the product metadata', async () => {
    const storage = new ShopifyStorage(dir, () => new Date('2026-12-24T09:00:00Z'));

    await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), options());

    const yaml = await readFile(join(dir, FOLDER, 'metadata.yaml'), 'utf8');
    expect(yaml).toContain('id: "10466659402075"');
    expect(yaml).toContain('handle: "z6026ab-abito-in-raso"');
    expect(yaml).toContain('url: "https://www.zuiki.it/products/z6026ab-abito-in-raso"');
    expect(yaml).toContain('title: "Abito in raso"');
    expect(yaml).toContain('  - "Colore_Nero"');
    expect(yaml).toContain('created_time: "2026-05-05T16:59:22+02:00"');
    expect(yaml).toContain('updated_time: ');
    expect(yaml).toContain('description: |\n  Abito lungo in raso con scollo morbido e spalline sottili.');
    expect(yaml).toContain('    sku: "Z6026AB"');
    expect(yaml).toContain('    price: "9.95"');
    expect(yaml).toContain('    compare_at_price: "19.95"');
    expect(yaml).toContain('  - file: "72263457669467_1778034954.jpg"');
    expect(yaml).toContain('    image_id: "72263457669467"');
    expect(yaml).toContain('    version: "1778034954"');
    expect(yaml).toContain('    width: 992');
    expect(yaml).toContain('    on_site: true');
    expect(yaml).toContain('source: "shopify"');
    expect(yaml).toContain('downloaded_at: "2026-12-24T09:00:00.000Z"');
    expect(yaml).not.toContain('refreshed_at');
  });

  it('plans nothing for a complete product and finds its folder by id alone', async () => {
    const storage = new ShopifyStorage(dir);
    await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), options());
    const later = new ShopifyStorage(dir);

    const plan = later.plan(SHOP, { ...first, createdAt: '2027-01-01T00:00:00Z' }, NONE);

    expect(plan).toEqual({ folder: '2026-05-05_10466659402075', missing: [] });
  });

  it('downloads only the new image of a replaced one and keeps the old file', async () => {
    const storage = new ShopifyStorage(dir);
    await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), options());
    const changed = replaceImage(first, 1, 99, '1800000000');
    const opts = options();

    const plan = storage.plan(SHOP, changed, NONE);
    const saved = await storage.save(SHOP, changed, plan, opts);

    expect(plan.missing.map((i) => i.id)).toEqual([99]);
    expect(opts.calls).toEqual([99]);
    expect(saved).toMatchObject({ isNew: false, imagesDownloaded: 1, metadataWritten: true });
    const files = await readdir(join(dir, FOLDER));
    expect(files).toContain('72263457800539_1778034955.jpg');
    expect(files).toContain('99_1800000000.jpg');
    const yaml = await readFile(join(dir, FOLDER, 'metadata.yaml'), 'utf8');
    expect(yaml).toContain('  - file: "99_1800000000.jpg"');
    expect(yaml).toMatch(/  - file: "72263457800539_1778034955.jpg"\n    on_site: false/);
    expect(yaml).toContain('downloaded_at: ');
    expect(yaml).toContain('refreshed_at: ');
  });

  it('keeps both files when the same image id gets a new ?v= stamp', async () => {
    const storage = new ShopifyStorage(dir);
    await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), options());
    const changed = restamp(first, 0, '1900000000');
    const opts = options();

    await storage.save(SHOP, changed, storage.plan(SHOP, changed, NONE), opts);

    expect(opts.calls).toEqual([72263457669467]);
    const files = await readdir(join(dir, FOLDER));
    expect(files).toContain('72263457669467_1778034954.jpg');
    expect(files).toContain('72263457669467_1900000000.jpg');
  });

  it('rewrites only metadata.yaml when just the product data changed, and not at all when nothing did', async () => {
    let clock = '2026-12-24T09:00:00Z';
    const storage = new ShopifyStorage(dir, () => new Date(clock));
    await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), options());
    const path = join(dir, FOLDER, 'metadata.yaml');
    const before = await readFile(path, 'utf8');

    clock = '2026-12-25T09:00:00Z';
    const same = await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), options());
    expect(same).toMatchObject({ imagesDownloaded: 0, metadataWritten: false });
    expect(await readFile(path, 'utf8')).toBe(before);

    const repriced = {
      ...first,
      title: 'Abito in raso nero',
      variants: first.variants.map((v) => ({ ...v, price: '7.95' })),
    };
    const opts = options();
    const changed = await storage.save(SHOP, repriced, storage.plan(SHOP, repriced, NONE), opts);
    expect(changed).toMatchObject({ imagesDownloaded: 0, metadataWritten: true });
    expect(opts.calls).toEqual([]);
    const yaml = await readFile(path, 'utf8');
    expect(yaml).toContain('title: "Abito in raso nero"');
    expect(yaml).toContain('    price: "7.95"');
    expect(yaml).toContain('downloaded_at: "2026-12-24T09:00:00.000Z"');
    expect(yaml).toContain('refreshed_at: "2026-12-25T09:00:00.000Z"');
  });

  it('skips an image the CDN no longer has and remembers it', async () => {
    const storage = new ShopifyStorage(dir);
    const opts = options({
      download: async (image) => {
        if (image.id === 72263457800539) throw new Error('gone');
        return new Uint8Array([1]);
      },
    });

    const saved = await storage.save(SHOP, first, storage.plan(SHOP, first, NONE), opts);

    expect(saved.imagesDownloaded).toBe(3);
    expect(saved.gone.map((i) => i.id)).toEqual([72263457800539]);
    const yaml = await readFile(join(dir, FOLDER, 'metadata.yaml'), 'utf8');
    expect(yaml).toMatch(/  - file: null\n    image_id: "72263457800539"[\s\S]*?    unavailable: true/);
    const known = new Set(saved.gone.map(goneKey));
    expect(storage.plan(SHOP, first, known).missing).toEqual([]);
  });

  it('leaves no folder behind when a download fails, and resumes from the partial files', async () => {
    const storage = new ShopifyStorage(dir);
    let n = 0;
    const flaky = options({
      download: async () => {
        n += 1;
        if (n === 3) throw new Error('network down');
        return new Uint8Array([n]);
      },
    });

    await expect(
      storage.save(SHOP, first, storage.plan(SHOP, first, NONE), flaky),
    ).rejects.toThrow('network down');

    const folder = join(dir, FOLDER);
    expect(existsSync(folder)).toBe(false);
    expect(await readdir(`${folder}.partial`)).toHaveLength(2);
    expect(new ShopifyStorage(dir).count(SHOP)).toBe(0);

    const retry = new ShopifyStorage(dir);
    const plan = retry.plan(SHOP, first, NONE);
    expect(plan.folder).toBeUndefined();
    expect(plan.missing).toHaveLength(2);
    const opts = options();
    const saved = await retry.save(SHOP, first, plan, opts);
    expect(opts.calls).toHaveLength(2);
    expect(saved.isNew).toBe(true);
    expect(existsSync(`${folder}.partial`)).toBe(false);
    expect((await readdir(folder)).filter((f) => f.endsWith('.jpg'))).toHaveLength(4);
  });

  it('saves a product with no image as a metadata-only folder', async () => {
    const storage = new ShopifyStorage(dir);
    const bare = { ...second, images: [] };

    const plan = storage.plan(SHOP, bare, NONE);
    const saved = await storage.save(SHOP, bare, plan, options());

    expect(plan.missing).toEqual([]);
    expect(saved).toMatchObject({ isNew: true, imagesDownloaded: 0 });
    const yaml = await readFile(join(dir, 'shopify', SHOP, '2026-03-20_10395796078939', 'metadata.yaml'), 'utf8');
    expect(yaml).toContain('images: []');
  });

  it('does not count an image listed twice twice', async () => {
    const storage = new ShopifyStorage(dir);
    const dup = { ...first, images: [...first.images, first.images[0]!] };

    expect(storage.plan(SHOP, dup, NONE).missing).toHaveLength(4);
  });

  it('knows a shop is new only before its folder exists', async () => {
    const storage = new ShopifyStorage(dir);
    expect(storage.isBootstrap(SHOP)).toBe(true);

    await mkdir(join(dir, 'shopify', SHOP), { recursive: true });
    expect(storage.isBootstrap(SHOP)).toBe(false);
  });

  it('ignores folders that are not product folders', async () => {
    await mkdir(join(dir, 'shopify', SHOP, '2026-05-05_10466659402075.partial'), { recursive: true });
    await mkdir(join(dir, 'shopify', SHOP, 'notes'), { recursive: true });
    await writeFile(join(dir, 'shopify', SHOP, '2026-05-05_1'), 'a file');

    expect(new ShopifyStorage(dir).count(SHOP)).toBe(0);
  });
});
