/**
 * Run lock in `<output>/.social-archiver/thumbs.lock`: one archiver process at
 * a time, whether it archives or builds thumbnails. The file is created
 * exclusively and its modification time is refreshed while the process lives;
 * a lock nobody refreshed for `staleMs` (a killed container) is taken over.
 */

import { mkdir, readFile, stat, utimes, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const LOCK_FILE = 'thumbs.lock';
const HEARTBEAT_MS = 30_000;
const STALE_MS = 5 * 60_000;

export class LockHeldError extends Error {}

export interface RunLock {
  release(): Promise<void>;
}

export interface LockOptions {
  /** What holds the lock, written in the file (`archive` or `thumbs`). */
  owner: string;
  now?: () => number;
  heartbeatMs?: number;
  staleMs?: number;
}

export function lockPath(outputDir: string): string {
  return join(outputDir, '.social-archiver', LOCK_FILE);
}

/** Take the lock or throw {@link LockHeldError} when another run holds it. */
export async function acquireLock(outputDir: string, options: LockOptions): Promise<RunLock> {
  const path = lockPath(outputDir);
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? STALE_MS;
  await mkdir(dirname(path), { recursive: true });
  const body = `${JSON.stringify({ owner: options.owner, pid: process.pid, started: new Date(now()).toISOString() })}\n`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(path, body, { flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let age = 0;
      let holder = 'another run';
      try {
        age = now() - (await stat(path)).mtimeMs;
        const info = JSON.parse(await readFile(path, 'utf8')) as { owner?: string; started?: string };
        holder = `a "${info.owner ?? '?'}" run started ${info.started ?? '?'}`;
      } catch {
        // unreadable lock: judge it by its age only
      }
      if (age <= staleMs || attempt === 1) {
        throw new LockHeldError(`${path} is held by ${holder}; wait for it to finish`);
      }
      await unlink(path).catch(() => {});
    }
  }

  const timer = setInterval(() => {
    const t = new Date(now());
    utimes(path, t, t).catch(() => {});
  }, options.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref();
  return {
    release: async () => {
      clearInterval(timer);
      await unlink(path).catch(() => {});
    },
  };
}
