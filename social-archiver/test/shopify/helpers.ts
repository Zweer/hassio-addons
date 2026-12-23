import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Product, type ProductImage, type RawProduct, parseProduct } from '@zweer/shopify-client';
import type { ShopifySource } from '../../src/shopify/provider.js';

export const SHOP = 'https://www.zuiki.it';

/** Three real zuiki.it products (4 images each), as the client maps them. */
export function realProducts(): Product[] {
  const raw = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'fixtures', 'shopify-products.json'), 'utf8'),
  ) as { products: RawProduct[] };
  return raw.products.map((p) => parseProduct(p, SHOP));
}

/** A copy of a product whose image `index` was replaced by a new upload (new id and stamp). */
export function replaceImage(product: Product, index: number, newId: number, version: string): Product {
  const images = product.images.map((image, i): ProductImage => {
    if (i !== index) return image;
    return {
      ...image,
      id: newId,
      version,
      src: image.src.replace(/\?v=\d+/, `?v=${version}`),
    };
  });
  return { ...product, updatedAt: '2026-12-24T10:00:00+01:00', images };
}

/** A copy whose image `index` keeps its id but has a new `?v=` stamp. */
export function restamp(product: Product, index: number, version: string): Product {
  const images = product.images.map((image, i) =>
    i === index
      ? { ...image, version, src: image.src.replace(/\?v=\d+/, `?v=${version}`) }
      : image,
  );
  return { ...product, images };
}

export class FakeSource implements ShopifySource {
  catalogs = new Map<string, Product[][]>();
  /** Shops whose catalog throws. */
  broken = new Map<string, Error>();
  downloaded: string[] = [];
  /** Per image id: errors thrown in order, then success. */
  failures = new Map<number, Error[]>();
  alwaysFail?: Error;
  active = 0;
  maxActive = 0;
  delayMs = 0;
  /** Called after each successful download (to abort a run in a test). */
  onDownload?: () => void;

  async *catalog(shopUrl: string): AsyncIterable<Product[]> {
    const error = this.broken.get(shopUrl);
    if (error) throw error;
    const pages = this.catalogs.get(shopUrl);
    if (!pages) throw new Error(`unknown shop ${shopUrl}`);
    for (const page of pages) yield page;
  }

  async download(_shopUrl: string, image: ProductImage): Promise<Uint8Array> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      if (this.alwaysFail) throw this.alwaysFail;
      const queued = this.failures.get(image.id);
      const error = queued?.shift();
      if (error) throw error;
      this.downloaded.push(`${image.id}_${image.version}`);
      this.onDownload?.();
      return new Uint8Array([image.id % 251, 1, 2]);
    } finally {
      this.active -= 1;
    }
  }
}
