import { ChallengeError, type Product, type ProductImage, type ProductsPage } from '@zweer/shopify-client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SolverUnavailableError } from '../../src/instagram/provider.js';
import { ShopifyProvider } from '../../src/shopify/provider.js';
import { SHOP, realProducts } from './helpers.js';

const [a, b, c] = realProducts();

function fakeClient(pages: ProductsPage[], failWith?: Error) {
  return {
    pages: vi.fn(async function* () {
      for (const page of pages) yield page;
      if (failWith) throw failWith;
    }),
    downloadImage: vi.fn(async (image: ProductImage | string) => new Uint8Array([typeof image === 'string' ? 0 : image.id % 100])),
  };
}

const page = (n: number, items: Product[]): ProductsPage => ({ page: n, items, hasNext: true });

describe('ShopifyProvider', () => {
  it('yields the products page by page', async () => {
    const client = fakeClient([page(1, [a!, b!]), page(2, [c!])]);
    const provider = new ShopifyProvider({ pageDelayMs: 0, createClient: () => client as never });

    const pages: Product[][] = [];
    for await (const items of provider.catalog(SHOP)) pages.push(items);

    expect(pages.map((p) => p.map((x) => x.id))).toEqual([[a!.id, b!.id], [c!.id]]);
  });

  it('builds one client per shop and reuses it, so Byparr is asked once per session', async () => {
    const created: string[] = [];
    const client = fakeClient([page(1, [a!])]);
    const provider = new ShopifyProvider({
      pageDelayMs: 0,
      createClient: (url) => {
        created.push(url);
        return client as never;
      },
    });

    for await (const _ of provider.catalog(SHOP)) {
    }
    for await (const _ of provider.catalog(SHOP)) {
    }
    await provider.download(SHOP, a!.images[0]!);
    await provider.download('https://other.example.com', a!.images[0]!);

    expect(created).toEqual([SHOP, 'https://other.example.com']);
  });

  it('downloads an image through the shop client', async () => {
    const client = fakeClient([]);
    const provider = new ShopifyProvider({ pageDelayMs: 0, createClient: () => client as never });

    const bytes = await provider.download(SHOP, a!.images[0]!);

    expect(client.downloadImage).toHaveBeenCalledWith(a!.images[0]);
    expect([...bytes]).toEqual([67]);
  });

  it('maps a Byparr failure to SolverUnavailableError', async () => {
    for (const text of [
      'Byparr solver is unreachable',
      'Byparr solver returned HTTP 502',
      'Byparr solver returned a non-JSON body',
    ]) {
      const client = fakeClient([], new ChallengeError(text, 'https://www.zuiki.it/products.json'));
      const provider = new ShopifyProvider({ pageDelayMs: 0, createClient: () => client as never });

      await expect(async () => {
        for await (const _ of provider.catalog(SHOP)) {
        }
      }).rejects.toThrow(SolverUnavailableError);
    }
  });

  it('leaves a challenge the solver could not clear, and other errors, as they are', async () => {
    const challenge = new ChallengeError(undefined, 'https://www.zuiki.it/products.json');
    const provider = new ShopifyProvider({
      pageDelayMs: 0,
      createClient: () => fakeClient([], challenge) as never,
    });

    await expect(async () => {
      for await (const _ of provider.catalog(SHOP)) {
      }
    }).rejects.toBe(challenge);
  });

  describe('with the real client', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubNetwork() {
      const calls: string[] = [];
      const catalog = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'shopify-products.json'), 'utf8');
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const cookie = (init?.headers as Record<string, string> | undefined)?.Cookie;
          calls.push(`${init?.method ?? 'GET'} ${url}${cookie ? ' (cookie)' : ''}`);
          if (url === 'http://byparr:8191/v1') {
            return Response.json({
              status: 'ok',
              solution: {
                status: 200,
                response: '<html></html>',
                userAgent: 'UA/1',
                cookies: [{ name: '_shopify_essential', value: 'x' }],
              },
            });
          }
          if (url.startsWith('https://www.zuiki.it/products.json')) {
            return cookie
              ? new Response(catalog, { headers: { 'content-type': 'application/json' } })
              : new Response('<title>Verifying your connection...</title>', {
                  status: 403,
                  headers: { 'cf-mitigated': 'challenge' },
                });
          }
          if (url.startsWith('https://cdn.shopify.com/')) return new Response(new Uint8Array([7, 7]));
          throw new Error(`unexpected request ${url}`);
        }),
      );
      return calls;
    }

    it('asks Byparr once to clear the challenge, then reads and downloads with plain requests', async () => {
      const calls = stubNetwork();
      const provider = new ShopifyProvider({
        pageDelayMs: 0,
        byparrUrl: 'http://byparr:8191',
        byparrTimeoutMs: 45000,
      });

      const pages: Product[][] = [];
      for await (const items of provider.catalog(SHOP)) pages.push(items);
      const bytes = await provider.download(SHOP, pages[0]![0]!.images[0]!);

      expect(pages.flat().map((p) => p.handle)).toEqual([
        'z6026ab-abito-in-raso',
        'b6e214ab-abito-midi-aderente',
        'z5a260ma-maglia-lurex',
      ]);
      expect([...bytes]).toEqual([7, 7]);
      expect(calls.filter((c) => c.startsWith('POST http://byparr:8191'))).toHaveLength(1);
      expect(calls.filter((c) => c.includes('products.json'))).toEqual([
        `GET ${SHOP}/products.json?limit=250&page=1`,
        `GET ${SHOP}/products.json?limit=250&page=1 (cookie)`,
      ]);
      expect(calls.at(-1)).toMatch(/^GET https:\/\/cdn\.shopify\.com\//);
    });

    it('asks Byparr when the shop answers 429 local_rate_limited, before backing off', async () => {
      const catalog = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'shopify-products.json'), 'utf8');
      const calls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const cookie = (init?.headers as Record<string, string> | undefined)?.Cookie;
          calls.push(`${init?.method ?? 'GET'} ${url}${cookie ? ' (cookie)' : ''}`);
          if (url === 'http://byparr:8191/v1') {
            return Response.json({
              status: 'ok',
              solution: {
                status: 200,
                response: `<html><body><pre>${catalog}</pre></body></html>`,
                userAgent: 'UA/1',
                cookies: [{ name: '_shopify_essential', value: 'x' }],
              },
            });
          }
          if (url.startsWith('https://www.zuiki.it/products.json')) {
            return cookie
              ? new Response(catalog, { headers: { 'content-type': 'application/json' } })
              : new Response('local_rate_limited', { status: 429 });
          }
          throw new Error(`unexpected request ${url}`);
        }),
      );
      const provider = new ShopifyProvider({ pageDelayMs: 0, byparrUrl: 'http://byparr:8191' });

      const pages: Product[][] = [];
      for await (const items of provider.catalog(SHOP)) pages.push(items);

      expect(pages.flat()).toHaveLength(3);
      expect(calls.filter((c) => c.startsWith('POST http://byparr:8191'))).toHaveLength(1);
    });

    it('fails with a challenge error when the shop is protected and no Byparr is set', async () => {
      stubNetwork();
      const provider = new ShopifyProvider({ pageDelayMs: 0 });

      await expect(async () => {
        for await (const _ of provider.catalog(SHOP)) {
        }
      }).rejects.toThrow(ChallengeError);
    });
  });
});
