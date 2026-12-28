import { existsSync } from 'node:fs';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LockHeldError, acquireLock, lockPath } from '../../src/thumbs/lock.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-lock-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('run lock', () => {
  it('lives in .social-archiver/thumbs.lock and is released', async () => {
    const lock = await acquireLock(dir, { owner: 'thumbs' });
    expect(lockPath(dir)).toBe(join(dir, '.social-archiver', 'thumbs.lock'));
    expect(existsSync(lockPath(dir))).toBe(true);
    await lock.release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  it('refuses a second run, whatever its kind', async () => {
    const lock = await acquireLock(dir, { owner: 'thumbs' });
    await expect(acquireLock(dir, { owner: 'archive' })).rejects.toThrow(LockHeldError);
    await expect(acquireLock(dir, { owner: 'archive' })).rejects.toThrow(/"thumbs" run/);
    await lock.release();
    const again = await acquireLock(dir, { owner: 'archive' });
    await again.release();
  });

  it('takes over a lock nobody refreshed', async () => {
    await acquireLock(dir, { owner: 'thumbs', heartbeatMs: 3_600_000 });
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(lockPath(dir), old, old);
    const lock = await acquireLock(dir, { owner: 'archive' });
    expect(existsSync(lockPath(dir))).toBe(true);
    await lock.release();
  });

  it('keeps the lock fresh while the run lives', async () => {
    const lock = await acquireLock(dir, { owner: 'thumbs', heartbeatMs: 20 });
    const old = new Date(Date.now() - 4 * 60_000);
    await utimes(lockPath(dir), old, old);
    await new Promise((r) => setTimeout(r, 80));
    await expect(acquireLock(dir, { owner: 'archive', staleMs: 60_000 })).rejects.toThrow(LockHeldError);
    await lock.release();
  });
});
