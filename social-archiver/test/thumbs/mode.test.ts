import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureLogging } from '../../src/log.js';
import { loadConfig } from '../../src/config.js';
import { nextStopTime, todayStopTime } from '../../src/thumbs/stop.js';
import { acquireLock } from '../../src/thumbs/lock.js';

vi.mock('../../src/thumbs/backfill.js', () => ({
  runBackfill: vi.fn(async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { total: 10, alreadyDone: 3, knownFailures: 0, created: 2, failed: 0, left: 5, aborted: true };
  }),
}));

const { runBackfillAfterArchive, runThumbsMode } = await import('../../src/thumbs/mode.js');
const { runBackfill } = await import('../../src/thumbs/backfill.js');

const realSetTimeout = globalThis.setTimeout;
const started = async (): Promise<void> => {
  while (vi.mocked(runBackfill).mock.calls.length === 0) await new Promise((r) => realSetTimeout(r, 2));
};

let dir: string;
beforeEach(async () => {
  configureLogging({ stdout: () => {}, stderr: () => {} });
  dir = await mkdtemp(join(tmpdir(), 'sa-mode-'));
  vi.mocked(runBackfill).mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

const cfg = (env: Record<string, string>) =>
  loadConfig({ SA_OUTPUT_DIR: dir, SA_MODE: 'thumbs', ...env }, []);

describe('nextStopTime', () => {
  it('is today when the time is still ahead, tomorrow when it has passed', () => {
    const now = new Date(2026, 5, 10, 5, 30, 0);
    expect(nextStopTime(now, '07:30')).toEqual(new Date(2026, 5, 10, 7, 30, 0));
    expect(nextStopTime(new Date(2026, 5, 10, 8, 0, 0), '07:30')).toEqual(new Date(2026, 5, 11, 7, 30, 0));
    expect(nextStopTime(new Date(2026, 5, 10, 23, 0, 0), '01:15')).toEqual(new Date(2026, 5, 11, 1, 15, 0));
    expect(nextStopTime(new Date(2026, 5, 10, 7, 30, 0), '07:30')).toEqual(new Date(2026, 5, 11, 7, 30, 0));
  });
});

describe('todayStopTime', () => {
  it('is today when ahead, undefined when passed or now', () => {
    expect(todayStopTime(new Date(2026, 5, 10, 5, 30), '07:30')).toEqual(new Date(2026, 5, 10, 7, 30));
    expect(todayStopTime(new Date(2026, 5, 10, 8, 0), '07:30')).toBeUndefined();
    expect(todayStopTime(new Date(2026, 5, 10, 7, 30), '07:30')).toBeUndefined();
  });
});

describe('backfill after the archive pass', () => {
  const after = (env: Record<string, string> = {}) =>
    cfg({ SA_MODE: 'archive', SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE: 'true', SA_THUMBNAILS_STOP_AT: '07:30', ...env });

  it('runs until today\'s stop_at, in its own phase, without taking the lock again', async () => {
    vi.setSystemTime(new Date(2026, 5, 10, 5, 30, 0));
    const held = await acquireLock(dir, { owner: 'archive' }); // the archive run holds it
    const done = runBackfillAfterArchive(after(), new AbortController().signal);
    await started();
    expect(vi.mocked(runBackfill).mock.calls[0]?.[0].concurrency).toBe(1);
    await vi.advanceTimersByTimeAsync(121 * 60_000);
    await done;
    expect(vi.mocked(runBackfill).mock.calls[0]?.[0].signal.aborted).toBe(true);
    await held.release();
  });

  it('uses thumbnails.concurrency', async () => {
    vi.setSystemTime(new Date(2026, 5, 10, 5, 30, 0));
    const done = runBackfillAfterArchive(after({ SA_THUMBNAILS_CONCURRENCY: '2' }), new AbortController().signal);
    await started();
    expect(vi.mocked(runBackfill).mock.calls[0]?.[0].concurrency).toBe(2);
    await vi.advanceTimersByTimeAsync(121 * 60_000);
    await done;
  });

  it('does nothing when stop_at has already passed', async () => {
    vi.setSystemTime(new Date(2026, 5, 10, 8, 0, 0));
    await runBackfillAfterArchive(after(), new AbortController().signal);
    expect(runBackfill).not.toHaveBeenCalled();
  });

  it('does nothing when off, without stop_at, with thumbnails off, or after SIGTERM', async () => {
    vi.setSystemTime(new Date(2026, 5, 10, 5, 30, 0));
    const live = new AbortController().signal;
    await runBackfillAfterArchive(after({ SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE: 'false' }), live);
    await runBackfillAfterArchive(after({ SA_THUMBNAILS_STOP_AT: '' }), live);
    await runBackfillAfterArchive(after({ SA_THUMBNAILS_ENABLED: 'false' }), live);
    const stopped = new AbortController();
    stopped.abort();
    await runBackfillAfterArchive(after(), stopped.signal);
    expect(runBackfill).not.toHaveBeenCalled();
  });

  it('never throws: a failing backfill is only logged', async () => {
    vi.setSystemTime(new Date(2026, 5, 10, 5, 30, 0));
    vi.mocked(runBackfill).mockRejectedValueOnce(new Error('disk full'));
    await expect(runBackfillAfterArchive(after(), new AbortController().signal)).resolves.toBeUndefined();
  });
});

describe('mode thumbs', () => {
  it('aborts the backfill at stop_at', async () => {
    vi.setSystemTime(new Date(2026, 5, 10, 5, 30, 0));
    const done = runThumbsMode(cfg({ SA_THUMBNAILS_STOP_AT: '07:30' }), new AbortController().signal);

    await started();
    let finished = false;
    void done.then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(119 * 60_000);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * 60_000);

    const { code, result } = await done;
    expect(code).toBe(0);
    expect(result?.aborted).toBe(true);
    expect(vi.mocked(runBackfill).mock.calls.at(-1)?.[0].signal.aborted).toBe(true);
  });

  it('stops on SIGTERM (the parent signal) too', async () => {
    const parent = new AbortController();
    const done = runThumbsMode(cfg({}), parent.signal);
    await started();
    parent.abort();
    expect((await done).code).toBe(0);
  });

  it('does not start while another run holds the lock, and releases it at the end', async () => {
    const held = await acquireLock(dir, { owner: 'archive' });
    expect((await runThumbsMode(cfg({}), new AbortController().signal)).code).toBe(1);
    await held.release();

    const parent = new AbortController();
    parent.abort();
    expect((await runThumbsMode(cfg({}), parent.signal)).code).toBe(0);
    const next = await acquireLock(dir, { owner: 'archive' });
    await next.release();
  });

  it('refuses to run with thumbnails switched off', async () => {
    expect((await runThumbsMode(cfg({ SA_THUMBNAILS_ENABLED: 'false' }), new AbortController().signal)).code).toBe(1);
  });
});
