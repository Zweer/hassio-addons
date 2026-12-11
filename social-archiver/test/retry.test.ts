import { describe, expect, it, vi } from 'vitest';
import { runWithRetryPasses } from '../src/retry.js';
import type { SourceResult } from '../src/types.js';

const ok = (target: string): SourceResult => ({
  source: 'instagram',
  target,
  bootstrap: false,
  newItems: 1,
  newMediaFiles: 1,
  previews: [],
});
const failed = (target: string): SourceResult => ({ ...ok(target), newItems: 0, error: 'boom' });

const base = { passes: 1, pauseMs: 500, delayMs: 0, sleep: async () => {} };

describe('runWithRetryPasses', () => {
  it('re-runs only failed targets and keeps the latest result in input order', async () => {
    const calls: string[] = [];
    const flaky = new Set(['b']);
    const archive = async (t: string) => {
      calls.push(t);
      if (flaky.has(t)) {
        flaky.delete(t);
        return failed(t);
      }
      return ok(t);
    };

    const results = await runWithRetryPasses(['a', 'b', 'c'], archive, base);

    expect(calls).toEqual(['a', 'b', 'c', 'b']);
    expect(results.map((r) => r.target)).toEqual(['a', 'b', 'c']);
    expect(results.every((r) => r.error === undefined)).toBe(true);
  });

  it('pauses before the extra pass and skips it when nothing failed', async () => {
    const sleep = vi.fn(async () => {});

    await runWithRetryPasses(['a'], async (t) => ok(t), { ...base, sleep });
    expect(sleep).not.toHaveBeenCalled();

    await runWithRetryPasses(['a'], async (t) => failed(t), { ...base, sleep });
    expect(sleep).toHaveBeenCalledWith(500);
  });

  it('keeps the error after the passes are exhausted and honours passes=0', async () => {
    const archive = vi.fn(async (t: string) => failed(t));

    const none = await runWithRetryPasses(['a'], archive, { ...base, passes: 0 });
    expect(archive).toHaveBeenCalledTimes(1);
    expect(none[0].error).toBe('boom');

    archive.mockClear();
    const two = await runWithRetryPasses(['a'], archive, { ...base, passes: 2 });
    expect(archive).toHaveBeenCalledTimes(3);
    expect(two[0].error).toBe('boom');
  });

  it('flags targets that failed once and succeeded on a retry pass as recovered', async () => {
    const flaky = new Set(['b']);
    const archive = async (t: string) => {
      if (flaky.delete(t)) return failed(t);
      return ok(t);
    };

    const results = await runWithRetryPasses(['a', 'b'], archive, base);

    expect(results.map((r) => r.recovered)).toEqual([undefined, true]);
  });

  it('retries an account with failed saves, merges counts and flags it recovered only when fully OK', async () => {
    const attempts = new Map<string, number>();
    const archive = async (t: string): Promise<SourceResult> => {
      const n = (attempts.get(t) ?? 0) + 1;
      attempts.set(t, n);
      // pass 1: 2 saved, 1 failed; pass 2 (only the missing post): 1 saved
      return n === 1
        ? { ...ok(t), newItems: 2, newMediaFiles: 3, previews: ['p1'], failedItems: 1 }
        : { ...ok(t), newItems: 1, newMediaFiles: 1, previews: ['p2'], failedItems: 0 };
    };

    const [r] = await runWithRetryPasses(['a'], archive, base);

    expect(attempts.get('a')).toBe(2);
    expect(r.newItems).toBe(3);
    expect(r.newMediaFiles).toBe(4);
    expect(r.previews).toEqual(['p2', 'p1']);
    expect(r.failedItems).toBe(0);
    expect(r.recovered).toBe(true);
  });

  it('does not flag recovered when saves still fail after the passes', async () => {
    const archive = vi.fn(async (t: string) => ({ ...ok(t), failedItems: 1 }));

    const [r] = await runWithRetryPasses(['a'], archive, base);

    expect(archive).toHaveBeenCalledTimes(2);
    expect(r.failedItems).toBe(1);
    expect(r.recovered).toBeUndefined();
  });

  it('does not flag recovered when the read recovers but a save still fails', async () => {
    let n = 0;
    const archive = async (t: string): Promise<SourceResult> =>
      ++n === 1 ? failed(t) : { ...ok(t), failedItems: 1 };

    const [r] = await runWithRetryPasses(['a'], archive, base);

    expect(r.error).toBeUndefined();
    expect(r.failedItems).toBe(1);
    expect(r.recovered).toBeUndefined();
  });
});
