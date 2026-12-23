import { describe, expect, it } from 'vitest';
import { normalizeShopUrl, shopKey } from '../src/shopify/shop.js';

describe('normalizeShopUrl', () => {
  it('reduces an address to its origin', () => {
    expect(normalizeShopUrl('https://www.zuiki.it/collections/all?page=2')).toBe('https://www.zuiki.it');
    expect(normalizeShopUrl('  https://shop.example.com/ ')).toBe('https://shop.example.com');
  });

  it('accepts a bare host name as https', () => {
    expect(normalizeShopUrl('www.zuiki.it')).toBe('https://www.zuiki.it');
  });

  it('keeps http (a local test shop) and a port', () => {
    expect(normalizeShopUrl('http://shop.test:8080/x')).toBe('http://shop.test:8080');
  });

  it('rejects other schemes, names without a domain and garbage', () => {
    expect(() => normalizeShopUrl('ftp://zuiki.it')).toThrow(/only http and https/);
    expect(() => normalizeShopUrl('localhost')).toThrow(/no domain/);
    expect(() => normalizeShopUrl('http://')).toThrow(/not a valid shop URL/);
  });
});

describe('shopKey', () => {
  it('is the host name without www', () => {
    expect(shopKey('https://www.zuiki.it')).toBe('zuiki.it');
    expect(shopKey('https://Shop.Example.COM')).toBe('shop.example.com');
  });
});
