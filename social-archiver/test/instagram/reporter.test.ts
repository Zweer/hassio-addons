import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from '../../src/instagram/progress.js';
import { ProgressReporter } from '../../src/instagram/reporter.js';
import { silentLogger } from '../../src/log.js';
import { memoryLogger } from '../logging.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('ProgressReporter', () => {
  it('logs and publishes on every interval, publishes on demand and when stopped', async () => {
    const tracker = new ProgressTracker({ now: Date.now });
    tracker.setPhase('downloading');
    tracker.plan('nasa', 10, 0);
    const { log, text } = memoryLogger();
    const publish = vi.fn(async () => {});
    const reporter = new ProgressReporter(tracker, log.child('instagram'), 60_000, { publish });

    reporter.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(text()).toContain('[instagram] progress 0% · 0/10 · ETA ?');
    expect(text()).toContain('[instagram/nasa] 0/10 (0%)');

    await reporter.publish();
    await reporter.stop();
    expect(publish).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(publish).toHaveBeenCalledTimes(4); // timer cleared
  });

  it('keeps going when the sink fails, with a warning', async () => {
    const tracker = new ProgressTracker({ now: Date.now });
    const { log, lines } = memoryLogger();
    const reporter = new ProgressReporter(tracker, log.child('instagram'), 1000, {
      publish: async () => Promise.reject(new Error('mqtt down')),
    });

    await expect(reporter.report()).resolves.toBeUndefined();

    expect(lines.some((l) => l.includes('WARN') && l.includes('mqtt down'))).toBe(true);
  });

  it('works without a sink', async () => {
    const reporter = new ProgressReporter(new ProgressTracker({ now: Date.now }), silentLogger, 1000);

    await expect(reporter.stop()).resolves.toBeUndefined();
  });
});

describe('ProgressReporter labels', () => {
  it('logs with the labels of the source', async () => {
    const tracker = new ProgressTracker({ now: Date.now });
    tracker.setPhase('downloading');
    tracker.plan('zuiki.it', 10, 0);
    tracker.setCurrentAccount('zuiki.it');
    const { log, text } = memoryLogger();
    const reporter = new ProgressReporter(
      tracker,
      log.child('shopify'),
      60_000,
      undefined,
      undefined,
      { items: 'products', at: '' },
    );

    await reporter.report();

    expect(text()).toContain('[shopify] progress 0% · 0/10 · ETA ? · now zuiki.it');
    expect(text()).toContain('[shopify/zuiki.it] 0/10 (0%)');
  });
});
