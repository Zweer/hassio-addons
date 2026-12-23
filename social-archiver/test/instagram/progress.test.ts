import { describe, expect, it } from 'vitest';
import {
  ProgressTracker,
  formatDuration,
  formatProgress,
} from '../../src/instagram/progress.js';

function tracker(): { t: ProgressTracker; clock: { now: number } } {
  const clock = { now: 1_000_000 };
  return { t: new ProgressTracker({ now: () => clock.now, window: 5 }), clock };
}

describe('ProgressTracker', () => {
  it('is global over every account and leaves out the already archived posts', () => {
    const { t } = tracker();
    t.plan('a', 80, 20); // 100 known, 20 on disk
    t.plan('b', 20, 980);

    const s = t.snapshot();

    expect(s.total).toBe(100);
    expect(s.accounts.map((a) => [a.username, a.total, a.alreadyArchived])).toEqual([
      ['a', 80, 20],
      ['b', 20, 980],
    ]);
    expect(s.percent).toBe(0);
  });

  it('computes percentages per account and globally', () => {
    const { t } = tracker();
    t.plan('a', 4, 0);
    t.plan('b', 6, 0);
    t.complete('a');
    t.complete('b');
    t.complete('b');

    const s = t.snapshot();

    expect(s.done).toBe(3);
    expect(s.percent).toBe(30);
    expect(s.accounts.find((a) => a.username === 'a')?.percent).toBe(25);
    expect(s.accounts.find((a) => a.username === 'b')?.percent).toBe(33.3);
  });

  it('has no ETA until two posts completed, then uses the moving average', () => {
    const { t, clock } = tracker();
    t.plan('a', 10, 0);
    expect(t.snapshot().etaMs).toBeNull();
    expect(t.snapshot().etaAt).toBeNull();

    t.complete('a');
    expect(t.snapshot().etaMs).toBeNull();

    clock.now += 10_000;
    t.complete('a');
    clock.now += 20_000;
    t.complete('a');

    const s = t.snapshot();
    expect(s.avgMsPerPost).toBe(15_000); // (30 s) / 2 intervals
    expect(s.etaMs).toBe(15_000 * 7);
    expect(s.etaAt).toBe(new Date(clock.now + 15_000 * 7).toISOString());
  });

  it('only averages the last `window` completions', () => {
    const { t, clock } = tracker(); // window 5
    t.plan('a', 100, 0);
    for (let i = 0; i < 4; i += 1) {
      t.complete('a');
      clock.now += 100_000; // slow start
    }
    for (let i = 0; i < 6; i += 1) {
      t.complete('a');
      clock.now += 1_000; // fast now
    }

    expect(t.snapshot().avgMsPerPost).toBe(1_000);
  });

  it('counts failures out of the remaining work but not as done', () => {
    const { t, clock } = tracker();
    t.plan('a', 5, 0);
    t.complete('a');
    clock.now += 2_000;
    t.complete('a');
    t.fail('a');

    const s = t.snapshot();

    expect(s.done).toBe(2);
    expect(s.failed).toBe(1);
    expect(s.remaining).toBe(2);
    expect(s.percent).toBe(40);
    expect(s.etaMs).toBe(2 * 2_000);
  });

  it('reports 0 ETA once everything is done, and none for an empty plan', () => {
    const { t } = tracker();
    t.setPhase('downloading');
    t.plan('a', 2, 0);
    t.complete('a');
    t.complete('a');
    expect(t.snapshot().etaMs).toBe(0);
    expect(t.snapshot().percent).toBe(100);

    const empty = tracker().t;
    empty.setPhase('downloading');
    empty.plan('a', 0, 12);
    expect(empty.snapshot()).toMatchObject({ etaMs: null, percent: 0 });

    empty.setPhase('done');
    expect(empty.snapshot().percent).toBe(100);
  });

  it('keeps the current account and clears it when the run ends', () => {
    const { t } = tracker();
    t.setCurrentAccount('nasa');
    expect(t.snapshot().currentAccount).toBe('nasa');

    t.setPhase('done');

    expect(t.snapshot().currentAccount).toBeNull();
  });

  it('tracks discovery with an estimate from an earlier run', () => {
    const { t } = tracker();
    t.setPhase('discovering');
    t.startDiscovery('nasa', 5000);
    t.discoveryProgress('nasa', 240);

    const [a] = t.snapshot().accounts;
    expect(a).toMatchObject({ discovered: 240, estimatedTotal: 5000, discoveryDone: false });

    t.endDiscovery('nasa', 5063);
    expect(t.snapshot().accounts[0]).toMatchObject({ discovered: 5063, discoveryDone: true });
  });
});

describe('formatDuration', () => {
  it.each([
    [null, '?'],
    [20_000, '20s'],
    [45 * 60_000, '45m'],
    [(3 * 60 + 12) * 60_000, '3h 12m'],
  ])('formats %s as %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('formatProgress', () => {
  it('logs one line per account and a global line with percentage, counts and a local ETA', () => {
    const { t, clock } = tracker();
    clock.now = Date.parse('2026-12-23T13:00:00Z');
    t.setPhase('downloading');
    t.plan('a', 10, 5);
    t.complete('a');
    clock.now += 60_000;
    t.complete('a');
    t.setCurrentAccount('a');

    const lines = formatProgress(t.snapshot(), new Date(clock.now), 'Europe/Rome');

    expect(lines[0]).toEqual({ account: 'a', text: '2/10 (20%)' });
    // 8 posts left at 1 min each: 14:01 Rome + 8 min.
    expect(lines[1]).toEqual({ text: 'progress 20% · 2/10 · ETA 8m (14:09) · now @a' });
  });

  it('shows the date of an ETA that is not today', () => {
    const { t, clock } = tracker();
    clock.now = Date.parse('2026-12-23T22:00:00Z');
    t.setPhase('downloading');
    t.plan('a', 100, 0);
    t.complete('a');
    clock.now += 60_000;
    t.complete('a');

    const [, global] = formatProgress(t.snapshot(), new Date(clock.now), 'Europe/Rome');

    expect(global.text).toContain('ETA 1h 38m (2026-12-24 00:39)');
  });

  it('logs discovery progress with the estimate, and skips failed accounts', () => {
    const { t } = tracker();
    t.setPhase('discovering');
    t.startDiscovery('nasa', 5000);
    t.discoveryProgress('nasa', 120);
    t.startDiscovery('gone');
    t.failAccount('gone', 'Profile unavailable');

    expect(formatProgress(t.snapshot())).toEqual([
      { account: 'nasa', text: 'discovery: 120 posts so far (~5000 at the last discovery)' },
    ]);
  });

  it('logs nothing outside discovery and download', () => {
    const { t } = tracker();
    t.setPhase('done');

    expect(formatProgress(t.snapshot())).toEqual([]);
  });
});

describe('failed accounts and stop reason', () => {
  it('lists failed accounts and the reason a run stopped', () => {
    const { t } = tracker();
    t.plan('ok', 3, 0);
    t.failAccount('gone', 'Profile unavailable: gone (code 403, 21408)');
    t.setStopReason('Byparr is not reachable');
    t.setPhase('error');

    const s = t.snapshot();

    expect(s.failedAccounts).toEqual(['gone']);
    expect(s.accounts.find((a) => a.username === 'gone')?.error).toMatch(/403/);
    expect(s.stopReason).toBe('Byparr is not reachable');
    expect(s.phase).toBe('error');
  });

  it('clears the current account when stopped', () => {
    const { t } = tracker();
    t.setCurrentAccount('nasa');
    t.setPhase('stopped');

    expect(t.snapshot()).toMatchObject({ phase: 'stopped', currentAccount: null });
  });
});

describe('formatProgress labels', () => {
  it('speaks of products and names the shop without an @', () => {
    const { t, clock } = tracker();
    clock.now = Date.parse('2026-12-23T13:00:00Z');
    t.setPhase('downloading');
    t.plan('zuiki.it', 10, 0);
    t.complete('zuiki.it');
    clock.now += 60_000;
    t.complete('zuiki.it');
    t.setCurrentAccount('zuiki.it');

    const lines = formatProgress(t.snapshot(), new Date(clock.now), 'Europe/Rome', {
      items: 'products',
      at: '',
    });

    expect(lines[1]?.text).toContain('· now zuiki.it');
    expect(lines[1]?.text).not.toContain('@');
  });

  it('counts the products found while discovering', () => {
    const { t } = tracker();
    t.setPhase('discovering');
    t.startDiscovery('zuiki.it', 1677);
    t.discoveryProgress('zuiki.it', 500);

    const lines = formatProgress(t.snapshot(), new Date(0), undefined, { items: 'products', at: '' });

    expect(lines).toEqual([
      { account: 'zuiki.it', text: 'discovery: 500 products so far (~1677 at the last discovery)' },
    ]);
  });
});
