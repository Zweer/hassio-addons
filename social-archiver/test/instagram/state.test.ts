import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/instagram/state.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-state-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('StateStore', () => {
  it('starts empty and creates accounts on demand', async () => {
    const store = new StateStore(dir);
    await store.load();

    expect(store.isNew('nasa')).toBe(true);
    expect(store.account('nasa')).toMatchObject({
      discovery: 'pending',
      cursor: null,
      backlogComplete: false,
      unavailable: [],
      failures: {},
    });
    expect(store.isNew('nasa')).toBe(false);
  });

  it('survives a restart: cursor, flags, failures and Home Assistant accounts', async () => {
    const first = new StateStore(dir, () => new Date('2026-12-23T10:00:00Z'));
    await first.load();
    const a = first.account('nasa');
    a.discovery = 'running';
    a.cursor = { next: 'abc', userId: '1', id2: '2' };
    a.discovered = 24;
    a.failures.p1 = { attempts: 2, error: 'boom' };
    first.haAccounts = ['nasa'];
    await first.save();

    const second = new StateStore(dir);
    await second.load();

    expect(second.isNew('nasa')).toBe(false);
    expect(second.account('nasa')).toMatchObject({
      discovery: 'running',
      cursor: { next: 'abc', userId: '1', id2: '2' },
      discovered: 24,
      failures: { p1: { attempts: 2, error: 'boom' } },
      updatedAt: '2026-12-23T10:00:00.000Z',
    });
    expect(second.haAccounts).toEqual(['nasa']);
  });

  it('writes atomically: no temp file is left behind', async () => {
    const store = new StateStore(dir);
    await store.load();
    store.account('nasa');
    await Promise.all([store.save(), store.save(), store.save()]);

    await expect(readFile(join(dir, 'state.json.tmp'))).rejects.toThrow();
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).version).toBe(1);
  });

  it('rejects an unknown state version instead of discarding it', async () => {
    await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 9, accounts: {} }));

    await expect(new StateStore(dir).load()).rejects.toThrow(/version 9/);
  });

  it('keeps an append-only queue, deduplicated, tolerating a torn last line', async () => {
    const store = new StateStore(dir);
    await store.load();
    await store.appendQueue('nasa', [
      { id: '1', kind: 'image' },
      { id: '2', kind: 'video' },
    ]);
    await store.appendQueue('nasa', [{ id: '2', kind: 'video' }, { id: '3', kind: 'carousel' }]);
    await store.appendQueue('nasa', []);
    const file = join(dir, 'nasa.queue.ndjson');
    await writeFile(file, `${await readFile(file, 'utf8')}{"id":"4","ki`);

    expect((await store.readQueue('nasa')).map((r) => r.id)).toEqual(['1', '2', '3']);
    expect(await store.readQueue('nobody')).toEqual([]);
  });
});
