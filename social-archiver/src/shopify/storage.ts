/**
 * On-disk layout of the Shopify source:
 *
 *   shopify/<shop>/<YYYY-MM-DD>_<product id>/
 *     metadata.yaml
 *     <image id>_<version>.<ext>   one file per image version
 *
 * One folder per product, whatever collections it is in. The date is the
 * product's creation date. A product is found again by its id alone, so a
 * changed date prefix never makes a second folder.
 *
 * An image file is named after the image id and the `?v=` stamp of its CDN URL.
 * A replaced image has a new id (or a new stamp), hence a new file name: the
 * old file stays and the new one is added next to it. `metadata.yaml` lists
 * every file in the folder, marking the ones the shop no longer shows.
 *
 * Writes are crash-safe: a new product is built in `<folder>.partial` and
 * renamed once complete; later images and `metadata.yaml` are written to a
 * temporary name and renamed.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Product, type ProductImage, parseImageUrl } from '@zweer/shopify-client';
import { datePrefix, yamlCaption, yamlString } from '../storage.js';
import type { Thumbnailer } from '../thumbs/thumbnailer.js';

/** Metadata keys that change on every write and never count as a difference. */
const VOLATILE = /^(downloaded_at|refreshed_at):/;

/** Plain text of the product description (HTML in, text out). */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(div|p|li|h[1-6]|tr)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.replace(/\s+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Stamp of an image URL made safe for a file name. */
function safeVersion(version: string | null): string {
  return (version ?? '0').replace(/[^A-Za-z0-9]/g, '') || '0';
}

/** Extension of the CDN file name (`jpg`, `png`, `webp`...), `jpg` when unknown. */
function extensionOf(src: string): string {
  const match = /\.([A-Za-z0-9]{2,5})$/.exec(parseImageUrl(src).filename);
  return match?.[1]?.toLowerCase() ?? 'jpg';
}

/** File name of one version of an image. */
export function imageFileName(image: ProductImage): string {
  return `${image.id}_${safeVersion(image.version)}.${extensionOf(image.src)}`;
}

/** Key of an image version in the state's list of files the CDN no longer has. */
export function goneKey(image: ProductImage): string {
  return `${image.productId}:${image.id}:${safeVersion(image.version)}`;
}

/** What is on disk for one product and what is still to download. */
export interface ProductPlan {
  /** Existing folder name; `undefined` for a product not archived yet. */
  folder?: string;
  /** Images of the shop whose file is not on disk (and not known to be gone). */
  missing: ProductImage[];
}

export interface SavedProduct {
  folder: string;
  /** The product folder was created by this call. */
  isNew: boolean;
  /** Image files downloaded by this call. */
  imagesDownloaded: number;
  /** `metadata.yaml` was written (new, or its content changed). */
  metadataWritten: boolean;
  /** Images the CDN no longer has: skipped, remembered in the state. */
  gone: ProductImage[];
  /** Absolute path of the first image downloaded, for the Discord preview. */
  preview?: string;
}

export interface SaveOptions {
  /** Fetch the bytes of an image. */
  download: (image: ProductImage) => Promise<Uint8Array>;
  /** Called for an image the CDN reports as gone (404/410). */
  isGone: (error: unknown) => boolean;
  /** Keys of images already known to be gone. */
  goneKeys: ReadonlySet<string>;
}

function buildMetadata(
  shop: string,
  product: Product,
  files: Array<{ file: string; image?: ProductImage; unavailable?: boolean }>,
  downloadedAt: string,
  refreshedAt: string | undefined,
): string {
  const lines: string[] = [
    `id: ${yamlString(String(product.id))}`,
    'type: product',
    `shop: ${yamlString(shop)}`,
    `handle: ${yamlString(product.handle)}`,
    `url: ${yamlString(product.url)}`,
    `title: ${yamlString(product.title)}`,
    `vendor: ${yamlString(product.vendor)}`,
    `product_type: ${yamlString(product.productType)}`,
    product.tags.length === 0 ? 'tags: []' : 'tags:',
    ...product.tags.map((tag) => `  - ${yamlString(tag)}`),
    `created_time: ${yamlString(product.createdAt)}`,
    `updated_time: ${yamlString(product.updatedAt)}`,
    `published_time: ${product.publishedAt ? yamlString(product.publishedAt) : 'null'}`,
    `description: ${yamlCaption(htmlToText(product.bodyHtml))}`,
    product.options.length === 0 ? 'options: []' : 'options:',
    ...product.options.flatMap((option) => [
      `  - name: ${yamlString(option.name)}`,
      option.values.length === 0 ? '    values: []' : '    values:',
      ...option.values.map((value) => `      - ${yamlString(value)}`),
    ]),
    product.variants.length === 0 ? 'variants: []' : 'variants:',
    ...product.variants.flatMap((v) => [
      `  - id: ${yamlString(String(v.id))}`,
      `    title: ${yamlString(v.title)}`,
      `    sku: ${v.sku ? yamlString(v.sku) : 'null'}`,
      `    price: ${yamlString(v.price)}`,
      `    compare_at_price: ${v.compareAtPrice ? yamlString(v.compareAtPrice) : 'null'}`,
      `    available: ${v.available === null ? 'null' : String(v.available)}`,
    ]),
    files.length === 0 ? 'images: []' : 'images:',
    ...files.flatMap(({ file, image, unavailable }) => {
      const ref = (value: string | number | null | undefined): string =>
        value === null || value === undefined ? 'null' : String(value);
      if (!image) return [`  - file: ${yamlString(file)}`, '    on_site: false'];
      return [
        `  - file: ${unavailable ? 'null' : yamlString(file)}`,
        `    image_id: ${yamlString(String(image.id))}`,
        `    version: ${image.version ? yamlString(image.version) : 'null'}`,
        `    position: ${image.position}`,
        `    width: ${ref(image.width)}`,
        `    height: ${ref(image.height)}`,
        `    alt: ${image.alt ? yamlString(image.alt) : 'null'}`,
        `    variant_ids: [${image.variantIds.map((id) => yamlString(String(id))).join(', ')}]`,
        '    on_site: true',
        ...(unavailable ? ['    unavailable: true'] : []),
      ];
    }),
    `source: ${yamlString('shopify')}`,
    `downloaded_at: ${yamlString(downloadedAt)}`,
  ];
  if (refreshedAt) lines.push(`refreshed_at: ${yamlString(refreshedAt)}`);
  return `${lines.join('\n')}\n`;
}

/** Everything but the lines that change on every write. */
const stable = (yaml: string): string =>
  yaml
    .split('\n')
    .filter((line) => !VOLATILE.test(line))
    .join('\n');

export class ShopifyStorage {
  /** shop key → product id → folder name. Scanned once, then kept current. */
  private readonly index = new Map<string, Map<string, string>>();

  constructor(
    private readonly outputDir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly thumbnailer?: Thumbnailer,
  ) {}

  /** `<output>/shopify/<shop>`. */
  shopDir(shop: string): string {
    return join(this.outputDir, 'shopify', shop);
  }

  /** True if the shop has never been archived (→ first pass). */
  isBootstrap(shop: string): boolean {
    return !existsSync(this.shopDir(shop));
  }

  /** Product id → folder name of the committed folders (`.partial` leftovers do not count). */
  private products(shop: string): Map<string, string> {
    let products = this.index.get(shop);
    if (!products) {
      products = new Map();
      const dir = this.shopDir(shop);
      if (existsSync(dir)) {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const match = /^\d{4}-\d{2}-\d{2}_(\d+)$/.exec(entry.name);
          if (entry.isDirectory() && match?.[1] && !products.has(match[1])) {
            products.set(match[1], entry.name);
          }
        }
      }
      this.index.set(shop, products);
    }
    return products;
  }

  /** Number of committed product folders of a shop. */
  count(shop: string): number {
    return this.products(shop).size;
  }

  /** Absolute path of a product folder. */
  folderPath(shop: string, folder: string): string {
    return join(this.shopDir(shop), folder);
  }

  private filesIn(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.endsWith('.partial'))
      .map((e) => e.name);
  }

  /** What is on disk for a product, and which of its images are still to download. */
  plan(shop: string, product: Product, goneKeys: ReadonlySet<string>): ProductPlan {
    const folder = this.products(shop).get(String(product.id));
    const dir = folder ? join(this.shopDir(shop), folder) : this.partialDir(shop, product);
    const present = new Set(this.filesIn(dir));
    const seen = new Set<string>();
    const missing: ProductImage[] = [];
    for (const image of product.images) {
      const file = imageFileName(image);
      if (seen.has(file)) continue;
      seen.add(file);
      if (!present.has(file) && !goneKeys.has(goneKey(image))) missing.push(image);
    }
    return folder === undefined ? { missing } : { folder, missing };
  }

  private folderName(product: Product): string {
    return `${datePrefix(product.createdAt)}_${product.id}`;
  }

  private partialDir(shop: string, product: Product): string {
    return `${join(this.shopDir(shop), this.folderName(product))}.partial`;
  }

  /**
   * Save a product: download the images that are missing and write
   * `metadata.yaml` when it is new or changed. Safe to call again after a
   * failure: files already written (also in a `.partial` folder) are reused.
   */
  async save(
    shop: string,
    product: Product,
    plan: ProductPlan,
    options: SaveOptions,
  ): Promise<SavedProduct> {
    const isNew = plan.folder === undefined;
    const name = plan.folder ?? this.folderName(product);
    const finalDir = join(this.shopDir(shop), name);
    const workDir = isNew ? `${finalDir}.partial` : finalDir;
    await mkdir(workDir, { recursive: true });

    const result: SavedProduct = {
      folder: finalDir,
      isNew,
      imagesDownloaded: 0,
      metadataWritten: false,
      gone: [],
    };
    for (const image of plan.missing) {
      const file = imageFileName(image);
      let bytes: Uint8Array;
      try {
        bytes = await options.download(image);
      } catch (err) {
        if (options.isGone(err)) {
          result.gone.push(image);
          continue;
        }
        throw err;
      }
      await this.writeAtomic(join(workDir, file), bytes);
      // In workDir (`.partial` for a new product): the thumbnail joins the atomic commit.
      await this.thumbnailer?.create(workDir, file, bytes);
      result.imagesDownloaded += 1;
      result.preview ??= join(finalDir, file);
    }

    result.metadataWritten = await this.writeMetadata(shop, product, workDir, options.goneKeys, result.gone);
    if (isNew) {
      await rename(workDir, finalDir);
      this.products(shop).set(String(product.id), name);
    }
    return result;
  }

  private async writeAtomic(path: string, bytes: Uint8Array | string): Promise<void> {
    const tmp = `${path}.partial`;
    await writeFile(tmp, bytes);
    await rename(tmp, path);
  }

  /** Write `metadata.yaml` unless it already says the same. Returns whether it wrote. */
  private async writeMetadata(
    shop: string,
    product: Product,
    dir: string,
    goneKeys: ReadonlySet<string>,
    justGone: ProductImage[],
  ): Promise<boolean> {
    const present = new Set(this.filesIn(dir).filter((f) => f !== 'metadata.yaml'));
    const gone = new Set([...goneKeys, ...justGone.map(goneKey)]);
    const listed = new Set<string>();
    const files: Array<{ file: string; image?: ProductImage; unavailable?: boolean }> = [];
    for (const image of product.images) {
      const file = imageFileName(image);
      if (listed.has(file)) continue;
      if (present.has(file)) {
        files.push({ file, image });
        listed.add(file);
      } else if (gone.has(goneKey(image))) {
        files.push({ file, image, unavailable: true });
        listed.add(file);
      }
    }
    for (const file of [...present].sort()) {
      if (!listed.has(file)) files.push({ file });
    }

    const path = join(dir, 'metadata.yaml');
    const stamp = this.now().toISOString();
    let firstDownload = stamp;
    let previous: string | undefined;
    if (existsSync(path)) {
      previous = readFileSync(path, 'utf8');
      firstDownload = /^downloaded_at: "(.*)"$/m.exec(previous)?.[1] ?? stamp;
    }
    const next = buildMetadata(shop, product, files, firstDownload, previous ? stamp : undefined);
    if (previous !== undefined && stable(previous) === stable(next)) return false;
    await this.writeAtomic(path, next);
    return true;
  }
}
