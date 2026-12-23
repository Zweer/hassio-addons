import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ShopifyStateStore } from '../../src/shopify/state.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-shopify-state-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('ShopifyStateStore', () => {
  it('starts empty and creates a shop on first use', async () => {
    const state = new ShopifyStateStore(dir);
    await state.load();

    expect(state.isNew('zuiki.it')).toBe(true);
    expect(state.shop('zuiki.it')).toEqual({ gone: [] });
    expect(state.isNew('zuiki.it')).toBe(false);
    expect(state.lastMsPerProduct).toBeUndefined();
    expect(state.haShops).toEqual([]);
  });

  it('saves atomically and loads what it saved', async () => {
    const now = () => new Date('2026-12-24T10:00:00Z');
    const state = new ShopifyStateStore(dir, now);
    state.shop('zuiki.it').gone.push('1:2:3');
    state.shop('zuiki.it').knownTotal = 1677;
    state.lastMsPerProduct = 1500;
    state.haShops = ['zuiki.it'];
    await state.save();

    const loaded = new ShopifyStateStore(dir, now);
    await loaded.load();

    expect(loaded.shop('zuiki.it')).toEqual({
      gone: ['1:2:3'],
      knownTotal: 1677,
      updatedAt: '2026-12-24T10:00:00.000Z',
    });
    expect(loaded.lastMsPerProduct).toBe(1500);
    expect(loaded.haShops).toEqual(['zuiki.it']);
    expect(await readFile(join(dir, 'state.json'), 'utf8')).toMatch(/"version": 1/);
  });

  it('keeps the time of the first failure and clears it on success', () => {
    let clock = '2026-12-24T10:00:00Z';
    const state = new ShopifyStateStore(dir, () => new Date(clock));

    state.markFailed('zuiki.it', 'challenge');
    clock = '2026-12-25T10:00:00Z';
    state.markFailed('zuiki.it', 'still challenge');

    expect(state.shop('zuiki.it')).toMatchObject({
      lastError: 'still challenge',
      since: '2026-12-24T10:00:00.000Z',
    });
    state.clearFailure('zuiki.it');
    expect(state.shop('zuiki.it').lastError).toBeUndefined();
    expect(state.shop('zuiki.it').since).toBeUndefined();
  });

  it('clears the pace with undefined', () => {
    const state = new ShopifyStateStore(dir);
    state.lastMsPerProduct = 10;
    state.lastMsPerProduct = undefined;

    expect(state.lastMsPerProduct).toBeUndefined();
  });

  it('refuses an unknown version and reports a corrupt file', async () => {
    await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2 }));
    await expect(new ShopifyStateStore(dir).load()).rejects.toThrow(/Unsupported state file version 2/);

    await writeFile(join(dir, 'state.json'), '{nope');
    await expect(new ShopifyStateStore(dir).load()).rejects.toThrow();
  });
});
