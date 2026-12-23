import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from '../../src/instagram/progress.js';
import { ProgressReporter } from '../../src/instagram/reporter.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('ProgressReporter', () => {
  it('logs and publishes at start, on every interval, and once more when stopped', async () => {
    const tracker = new ProgressTracker({ now: Date.now });
    tracker.setPhase('downloading');
    tracker.plan('nasa', 10, 0);
    const logs: string[] = [];
    const publish = vi.fn(async () => {});
    const reporter = new ProgressReporter(tracker, (m) => logs.push(m), 60_000, { publish });

    reporter.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(publish).toHaveBeenCalledTimes(3);

    await reporter.stop();
    expect(publish).toHaveBeenCalledTimes(4);
    expect(logs.some((l) => l.includes('TOTAL downloading: 0/10 (0%)'))).toBe(true);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(publish).toHaveBeenCalledTimes(4); // timer cleared
  });

  it('keeps going when the sink fails', async () => {
    const tracker = new ProgressTracker({ now: Date.now });
    const logs: string[] = [];
    const reporter = new ProgressReporter(tracker, (m) => logs.push(m), 1000, {
      publish: async () => Promise.reject(new Error('mqtt down')),
    });

    await expect(reporter.report()).resolves.toBeUndefined();

    expect(logs.some((l) => l.includes('mqtt down'))).toBe(true);
  });

  it('works without a sink', async () => {
    const reporter = new ProgressReporter(new ProgressTracker({ now: Date.now }), () => {}, 1000);

    await expect(reporter.stop()).resolves.toBeUndefined();
  });
});
