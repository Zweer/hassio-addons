/**
 * Durable state of the Shopify source. Small on purpose: what is archived is
 * read from the disk (a product is done when its folder holds every image file
 * the shop lists), so the state can never disagree with it. It only keeps what
 * the disk cannot say.
 *
 * `state.json` is rewritten atomically (temp file + rename).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface ShopState {
  /** Image files the CDN no longer has (404/410), as `<product>:<image>:<version>`. Counted as done. */
  gone: string[];
  /** Products found by the last complete discovery (an estimate while the next one runs). */
  knownTotal?: number;
  /** Why the shop failed in the latest run (cleared when it works again). */
  lastError?: string;
  /** When the shop started failing, ISO 8601 (kept across failing runs). */
  since?: string;
  updatedAt?: string;
}

interface StateFile {
  version: 1;
  shops: Record<string, ShopState>;
  /** Shops that had Home Assistant sensors, to clean up removed ones. */
  haShops: string[];
  /** Average wall time per downloaded product in the last run, for the next first ETA. */
  lastMsPerProduct?: number;
}

const emptyShop = (): ShopState => ({ gone: [] });

export class ShopifyStateStore {
  private data: StateFile = { version: 1, shops: {}, haShops: [] };
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private get file(): string {
    return join(this.dir, 'state.json');
  }

  /** Read the state file if present. A corrupt file is reported, not swallowed. */
  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const parsed = JSON.parse(raw) as StateFile;
    if (parsed.version !== 1) {
      throw new Error(`Unsupported state file version ${String(parsed.version)} (${this.file})`);
    }
    this.data = {
      version: 1,
      shops: parsed.shops ?? {},
      haShops: parsed.haShops ?? [],
      ...(parsed.lastMsPerProduct !== undefined ? { lastMsPerProduct: parsed.lastMsPerProduct } : {}),
    };
  }

  /** State of a shop (created empty on first use). */
  shop(key: string): ShopState {
    this.data.shops[key] ??= emptyShop();
    return this.data.shops[key];
  }

  /** True when this shop was never touched by the archiver. */
  isNew(key: string): boolean {
    return this.data.shops[key] === undefined;
  }

  /** Mark a shop as failing; `since` keeps the first failure time. */
  markFailed(key: string, error: string): void {
    const shop = this.shop(key);
    shop.lastError = error;
    shop.since ??= this.now().toISOString();
  }

  /** The shop worked again: forget its failure. */
  clearFailure(key: string): void {
    const shop = this.shop(key);
    delete shop.lastError;
    delete shop.since;
  }

  get lastMsPerProduct(): number | undefined {
    return this.data.lastMsPerProduct;
  }

  set lastMsPerProduct(ms: number | undefined) {
    if (ms === undefined) delete this.data.lastMsPerProduct;
    else this.data.lastMsPerProduct = ms;
  }

  get haShops(): string[] {
    return this.data.haShops;
  }

  set haShops(shops: string[]) {
    this.data.haShops = shops;
  }

  /** Write the state file atomically. Writes are serialized. */
  save(): Promise<void> {
    for (const shop of Object.values(this.data.shops)) {
      shop.updatedAt = this.now().toISOString();
    }
    const body = `${JSON.stringify(this.data, null, 2)}\n`;
    this.writing = this.writing.then(async () => {
      await mkdir(this.dir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, body);
      await rename(tmp, this.file);
    });
    return this.writing;
  }
}
