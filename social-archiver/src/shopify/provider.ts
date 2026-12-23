/**
 * Shopify source backed by `@zweer/shopify-client`. A thin adapter: one client
 * per shop (so Byparr is asked once per shop and session), the catalog as
 * pages of products, and the client's typed errors in the two the runner
 * reacts to.
 */

import {
  ByparrSolver,
  ChallengeError,
  type Product,
  type ProductImage,
  ShopifyClient,
} from '@zweer/shopify-client';
import { SolverUnavailableError } from '../instagram/provider.js';

/** What the runner needs from a source (a fake in tests). */
export interface ShopifySource {
  /** Page through a shop's whole catalog, pausing between pages. */
  catalog(shopUrl: string): AsyncIterable<Product[]>;
  /** Download an image from the CDN (no Byparr involved). */
  download(shopUrl: string, image: ProductImage): Promise<Uint8Array>;
}

/** `ChallengeError`s that come from the solver itself rather than from the shop. */
const SOLVER_FAILURE = /^Byparr solver (is unreachable|returned HTTP|returned a non-JSON)/;

export interface ShopifyProviderOptions {
  /** Byparr base URL. Without it a shop behind Cloudflare fails with a challenge error. */
  byparrUrl?: string;
  byparrTimeoutMs?: number;
  /** Pause between catalog pages. */
  pageDelayMs: number;
  maxDownloadBytes?: number;
  /** Replace the client factory (tests). */
  createClient?: (shopUrl: string) => Pick<ShopifyClient, 'pages' | 'downloadImage'>;
}

export class ShopifyProvider implements ShopifySource {
  private readonly clients = new Map<string, Pick<ShopifyClient, 'pages' | 'downloadImage'>>();

  constructor(private readonly options: ShopifyProviderOptions) {}

  private client(shopUrl: string): Pick<ShopifyClient, 'pages' | 'downloadImage'> {
    let client = this.clients.get(shopUrl);
    if (!client) {
      client =
        this.options.createClient?.(shopUrl) ??
        new ShopifyClient({
          baseUrl: shopUrl,
          pageDelayMs: this.options.pageDelayMs,
          ...(this.options.byparrUrl
            ? {
                solver: new ByparrSolver({
                  baseUrl: this.options.byparrUrl,
                  ...(this.options.byparrTimeoutMs !== undefined
                    ? { maxTimeoutMs: this.options.byparrTimeoutMs }
                    : {}),
                  blockMedia: true,
                }),
              }
            : {}),
          ...(this.options.maxDownloadBytes !== undefined
            ? { maxDownloadBytes: this.options.maxDownloadBytes }
            : {}),
        });
      this.clients.set(shopUrl, client);
    }
    return client;
  }

  async *catalog(shopUrl: string): AsyncIterable<Product[]> {
    try {
      for await (const page of this.client(shopUrl).pages()) {
        yield page.items;
      }
    } catch (err) {
      if (err instanceof ChallengeError && SOLVER_FAILURE.test(err.message)) {
        throw new SolverUnavailableError(err.message);
      }
      throw err;
    }
  }

  download(shopUrl: string, image: ProductImage): Promise<Uint8Array> {
    return this.client(shopUrl).downloadImage(image);
  }
}
