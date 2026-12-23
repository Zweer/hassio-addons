import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type BacklogDeps,
  DEFAULT_BACKLOG_OPTIONS,
  runBacklog,
} from '../../src/instagram/backlog.js';
import { ProgressTracker } from '../../src/instagram/progress.js';
import {
  type FeedPage,
  type InstagramSource,
  ItemUnavailableError,
  SolverUnavailableError,
  SourceBusyError,
} from '../../src/instagram/provider.js';
import { type Cursor, type PostRef, StateStore } from '../../src/instagram/state.js';
import { Storage } from '../../src/storage.js';
import { memoryLogger } from '../logging.js';
import type { IngestItem } from '../../src/types.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-backlog-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A feed of `n` photo posts, `perPage` per page, ids `<user>-1`… newest first. */
function feedOf(user: string, n: number, perPage = 3): PostRef[][] {
  const refs: PostRef[] = Array.from({ length: n }, (_, i) => ({
    id: `${user}-${i + 1}`,
    kind: 'image',
  }));
  const pages: PostRef[][] = [];
  for (let i = 0; i < refs.length; i += perPage) pages.push(refs.slice(i, i + perPage));
  return pages;
}

class FakeSource implements InstagramSource {
  feeds = new Map<string, PostRef[][]>();
  /** Feed pages served, as "<user>@<page index>". */
  served: string[] = [];
  fetched: string[] = [];
  /** Per-id behaviour: throws these in order, then succeeds. */
  failures = new Map<string, Error[]>();
  /** Throw from `feed` once this many pages of an account were served. */
  crashAfterPages?: number;
  active = 0;
  maxActive = 0;

  async *feed(username: string, cursor?: Cursor): AsyncIterable<FeedPage> {
    const pages = this.feeds.get(username);
    if (!pages) throw new Error(`profile unavailable: ${username}`);
    let index = cursor ? Number(cursor.next) : 0;
    let served = 0;
    for (; index < pages.length; index += 1) {
      if (this.crashAfterPages !== undefined && served >= this.crashAfterPages) {
        throw new Error('network went away');
      }
      served += 1;
      this.served.push(`${username}@${index}`);
      const last = index === pages.length - 1;
      yield {
        items: pages[index],
        next: last ? null : { next: String(index + 1), userId: 'u', id2: 'i' },
      };
    }
  }

  async fetchItem(id: string): Promise<IngestItem> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.active -= 1;
    const queued = this.failures.get(id);
    if (queued?.length) throw queued.shift();
    this.fetched.push(id);
    return {
      id,
      type: 'image',
      createdTime: '2026-12-01T10:00:00.000Z',
      caption: `caption ${id}`,
      stats: {},
      url: `https://www.pixnoy.com/it/post/${id}/`,
      media: [{ kind: 'image', download: async () => new Uint8Array([1, 2, 3]) }],
      source: 'pixnoy',
    };
  }
}

interface Harness {
  source: FakeSource;
  storage: Storage;
  state: StateStore;
  progress: ProgressTracker;
  logs: string[];
  sleeps: number[];
  deps: BacklogDeps;
}

async function harness(overrides: Partial<BacklogDeps['options']> = {}): Promise<Harness> {
  const source = new FakeSource();
  const storage = new Storage({ outputDir: dir, requestDelayMs: 0 });
  const state = new StateStore(join(dir, '.state'));
  await state.load();
  const progress = new ProgressTracker({ now: Date.now });
  const { log, lines: logs } = memoryLogger();
  const sleeps: number[] = [];
  const deps: BacklogDeps = {
    source,
    storage,
    state,
    progress,
    options: { ...DEFAULT_BACKLOG_OPTIONS, postDelayMs: 0, cooldownMs: 100, ...overrides },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: Date.now,
    log: log.child('instagram'),
  };
  return { source, storage, state, progress, logs, sleeps, deps };
}

describe('runBacklog: full backlog', () => {
  it('discovers every page, then downloads every post into <date>_<id> folders', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 7));

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(h.source.served).toEqual(['nasa@0', 'nasa@1', 'nasa@2']);
    expect(r).toMatchObject({
      target: 'nasa',
      mode: 'full',
      bootstrap: true,
      newItems: 7,
      newMediaFiles: 7,
      failedItems: 0,
      backlogComplete: true,
    });
    expect(h.storage.accountArchivedIds('nasa').size).toBe(7);
    expect(existsSync(join(dir, 'instagram', 'nasa', '2026-12-01_nasa-1', 'metadata.yaml'))).toBe(
      true,
    );
    expect(h.state.account('nasa')).toMatchObject({
      discovery: 'complete',
      cursor: null,
      discovered: 7,
      knownTotal: 7,
      backlogComplete: true,
    });
    expect(h.progress.snapshot()).toMatchObject({ total: 7, done: 7, percent: 100 });
  });

  it('runs all discovery first, then a single queue across accounts', async () => {
    const h = await harness({ concurrency: 1 });
    h.source.feeds.set('a', feedOf('a', 4, 2));
    h.source.feeds.set('b', feedOf('b', 2, 2));

    await runBacklog(['a', 'b'], h.deps);

    expect(h.source.served).toEqual(['a@0', 'a@1', 'b@0']);
    expect(h.source.fetched).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'b-1', 'b-2']);
    expect(h.progress.snapshot().total).toBe(6);
  });

  it('skips posts already on disk and leaves them out of the progress total', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 5));
    await mkdir(join(dir, 'instagram', 'nasa', '2026-01-01_nasa-1'), { recursive: true });
    await mkdir(join(dir, 'instagram', 'nasa', '2026-01-01_nasa-2'), { recursive: true });

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(h.source.fetched).toEqual(['nasa-3', 'nasa-4', 'nasa-5']);
    expect(r.newItems).toBe(3);
    expect(h.progress.snapshot()).toMatchObject({ total: 3, done: 3 });
    expect(h.progress.snapshot().accounts[0].alreadyArchived).toBe(2);
  });

  it('downloads with the configured number of parallel workers', async () => {
    const h = await harness({ concurrency: 3 });
    h.source.feeds.set('nasa', feedOf('nasa', 12));

    await runBacklog(['nasa'], h.deps);

    expect(h.source.maxActive).toBe(3);
  });
});

describe('runBacklog: resume', () => {
  it('resumes discovery from the saved cursor instead of starting over', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 9)); // 3 pages
    h.source.crashAfterPages = 2;
    const {
      accounts: [crashed],
    } = await runBacklog(['nasa'], h.deps);
    expect(crashed.error).toMatch(/network went away/);
    expect(h.state.account('nasa')).toMatchObject({ discovery: 'running', discovered: 6 });
    expect(h.state.account('nasa').cursor?.next).toBe('2');

    // Restart: a fresh state store reads what the crash left on disk.
    const state = new StateStore(join(dir, '.state'));
    await state.load();
    const fresh = await harness();
    fresh.source.feeds.set('nasa', feedOf('nasa', 9));
    fresh.deps.state = state;
    const {
      accounts: [r],
    } = await runBacklog(['nasa'], fresh.deps);

    expect(fresh.source.served).toEqual(['nasa@2']);
    expect(r.error).toBeUndefined();
    expect(r.backlogComplete).toBe(true);
    expect(fresh.storage.accountArchivedIds('nasa').size).toBe(9);
  });

  it('downloads what an earlier crash left in the queue, without re-discovering', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 6));
    const controller = new AbortController();
    h.deps.signal = controller.signal;
    h.deps.options.concurrency = 1;
    const original = h.source.fetchItem.bind(h.source);
    h.source.fetchItem = async (id) => {
      const item = await original(id);
      if (id === 'nasa-2') controller.abort();
      return item;
    };
    const {
      accounts: [partial],
    } = await runBacklog(['nasa'], h.deps);
    expect(partial.newItems).toBe(2);
    expect(partial.backlogComplete).toBe(false);

    const again = await harness();
    again.source.feeds.set('nasa', feedOf('nasa', 6));
    const {
      accounts: [r],
    } = await runBacklog(['nasa'], { ...again.deps, state: h.state });

    expect(again.source.fetched).toEqual(['nasa-3', 'nasa-4', 'nasa-5', 'nasa-6']);
    expect(r.backlogComplete).toBe(true);
  });
});

describe('runBacklog: monitoring after the backlog is complete', () => {
  it('reads only the top of the feed and downloads the new posts', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 12)); // 4 pages
    await runBacklog(['nasa'], h.deps);

    // Two new posts appear on top; the rest is unchanged.
    const old = feedOf('nasa', 12);
    const fresh: PostRef[] = [
      { id: 'new-2', kind: 'image' },
      { id: 'new-1', kind: 'image' },
    ];
    h.source.feeds.set('nasa', [[...fresh, old[0][0]], ...old.slice(0)]);
    h.source.served = [];
    h.source.fetched = [];

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r.mode).toBe('incremental');
    expect(r.newItems).toBe(2);
    expect(h.source.fetched).toEqual(['new-2', 'new-1']);
    // page 0 (new), then two quiet pages end it: it never reads the whole feed.
    expect(h.source.served).toEqual(['nasa@0', 'nasa@1', 'nasa@2']);
    expect(r.backlogComplete).toBe(true);
  });

  it('does nothing when there is nothing new', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 9));
    await runBacklog(['nasa'], h.deps);
    h.source.served = [];
    h.source.fetched = [];

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r.newItems).toBe(0);
    expect(h.source.fetched).toEqual([]);
    expect(h.source.served).toHaveLength(2); // incrementalStopPages
  });
});

describe('runBacklog: failures', () => {
  it('records a discovery failure and still processes the other accounts', async () => {
    const h = await harness();
    h.source.feeds.set('good', feedOf('good', 3));

    const { accounts: results } = await runBacklog(['missing', 'good'], h.deps);

    expect(results[0].error).toMatch(/profile unavailable/);
    expect(results[0].backlogComplete).toBe(false);
    expect(results[1]).toMatchObject({ newItems: 3, backlogComplete: true });
  });

  it('retries a failing post, then gives up for the run and keeps it incomplete', async () => {
    const h = await harness({ maxAttempts: 3, concurrency: 1 });
    h.source.feeds.set('nasa', feedOf('nasa', 3));
    h.source.failures.set('nasa-2', [new Error('a'), new Error('b'), new Error('c')]);

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r.newItems).toBe(2);
    expect(r.failedItems).toBe(1);
    expect(r.backlogComplete).toBe(false);
    expect(h.state.account('nasa').failures['nasa-2']).toEqual({ attempts: 3, error: 'c' });
    expect(h.progress.snapshot()).toMatchObject({ total: 3, done: 2, failed: 1 });
  });

  it('succeeds after a transient failure and clears the failure record', async () => {
    const h = await harness({ maxAttempts: 3, concurrency: 1 });
    h.source.feeds.set('nasa', feedOf('nasa', 3));
    h.source.failures.set('nasa-2', [new Error('flaky')]);

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r).toMatchObject({ newItems: 3, failedItems: 0, backlogComplete: true });
    expect(h.state.account('nasa').failures).toEqual({});
  });

  it('counts a post that is gone from the site as done, once', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 3));
    h.source.failures.set('nasa-2', [new ItemUnavailableError('404')]);

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r).toMatchObject({ newItems: 2, backlogComplete: true });
    expect(h.state.account('nasa').unavailable).toEqual(['nasa-2']);
    expect(h.progress.snapshot()).toMatchObject({ total: 3, done: 3 });

    h.source.fetched = [];
    await runBacklog(['nasa'], h.deps);
    expect(h.source.fetched).toEqual([]); // not asked for again
  });

  it('backs every worker off when the site rate limits, then carries on', async () => {
    const h = await harness({ concurrency: 2, cooldownMs: 5000 });
    h.source.feeds.set('nasa', feedOf('nasa', 4));
    h.source.failures.set('nasa-1', [new SourceBusyError('429'), new SourceBusyError('429')]);

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r).toMatchObject({ newItems: 4, failedItems: 0, backlogComplete: true });
    expect(h.logs.filter((l) => l.includes('rate limited'))).toHaveLength(2);
    expect(h.sleeps.some((ms) => ms > 0 && ms <= 10_000)).toBe(true);
  });

  it('stops pulling work when aborted', async () => {
    const h = await harness({ concurrency: 1 });
    h.source.feeds.set('nasa', feedOf('nasa', 6));
    const controller = new AbortController();
    h.deps.signal = controller.signal;
    controller.abort();

    const {
      accounts: [r],
    } = await runBacklog(['nasa'], h.deps);

    expect(r.newItems).toBe(0);
    expect(h.source.fetched).toEqual([]);
  });
});

describe('runBacklog: safety switch', () => {
  it('stops the run after too many rate limits in a row, with a reason, keeping the rest queued', async () => {
    const h = await harness({ concurrency: 1, maxBusyStreak: 5, maxBusyRetries: 100 });
    h.source.feeds.set('nasa', feedOf('nasa', 3));
    for (const id of ['nasa-1', 'nasa-2', 'nasa-3']) {
      h.source.failures.set(id, Array.from({ length: 50 }, () => new SourceBusyError('429')));
    }

    const outcome = await runBacklog(['nasa'], h.deps);

    expect(outcome.stopReason).toMatch(/refused 5 requests in a row/);
    expect(outcome.left).toBe(3);
    expect(outcome.accounts[0]).toMatchObject({ newItems: 0, backlogComplete: false, failedItems: 0 });
    expect(h.progress.snapshot().stopReason).toMatch(/in a row/);
    expect(h.logs.some((l) => l.includes('ERROR [instagram] download stopped for this run'))).toBe(
      true,
    );
  });

  it('stops after too much cumulated pause even with successes in between', async () => {
    const h = await harness({ concurrency: 1, cooldownMs: 1000, maxPausedMs: 3000 });
    h.source.feeds.set('nasa', feedOf('nasa', 6));
    for (const id of ['nasa-1', 'nasa-2', 'nasa-3', 'nasa-4']) {
      h.source.failures.set(id, [new SourceBusyError('429')]);
    }

    const outcome = await runBacklog(['nasa'], h.deps);

    expect(outcome.stopReason).toMatch(/min of pauses/);
    expect(outcome.left).toBeGreaterThan(0);
  });

  it('stops at once when Byparr cannot be reached', async () => {
    const h = await harness({ concurrency: 1 });
    h.source.feeds.set('nasa', feedOf('nasa', 3));
    h.source.failures.set('nasa-2', [new SolverUnavailableError('Byparr solver is unreachable')]);

    const outcome = await runBacklog(['nasa'], h.deps);

    expect(h.source.fetched).toEqual(['nasa-1']);
    expect(outcome.stopReason).toMatch(/Byparr is not reachable/);
    expect(outcome.left).toBe(2);
    expect(h.state.account('nasa').failures).toEqual({}); // not counted against the post
  });

  it('resets the streak on success, so scattered rate limits never trip it', async () => {
    const h = await harness({ concurrency: 1, maxBusyStreak: 2 });
    h.source.feeds.set('nasa', feedOf('nasa', 4));
    h.source.failures.set('nasa-1', [new SourceBusyError('429')]);
    h.source.failures.set('nasa-3', [new SourceBusyError('429')]);

    const outcome = await runBacklog(['nasa'], h.deps);

    expect(outcome.stopReason).toBeUndefined();
    expect(outcome.accounts[0]).toMatchObject({ newItems: 4, backlogComplete: true });
  });
});

describe('runBacklog: failing accounts', () => {
  it('marks the account in the state, skips it, and reports it everywhere', async () => {
    const h = await harness();
    h.source.feeds.set('good', feedOf('good', 2));

    const outcome = await runBacklog(['gone', 'good'], h.deps);

    expect(outcome.failedAccounts).toEqual(['gone']);
    expect(h.state.account('gone')).toMatchObject({
      lastError: 'profile unavailable: gone',
      since: expect.any(String),
    });
    expect(h.progress.snapshot().failedAccounts).toEqual(['gone']);
    expect(h.progress.snapshot().accounts.find((a) => a.username === 'gone')?.error).toBe(
      'profile unavailable: gone',
    );
    expect(
      h.logs.some((l) => l.includes('ERROR [instagram/gone] discovery failed, skipped this run')),
    ).toBe(true);
    expect(outcome.accounts[1]).toMatchObject({ newItems: 2, backlogComplete: true });
  });

  it('keeps the first failure time across runs and clears it when the account works again', async () => {
    const h = await harness();
    await runBacklog(['flaky'], h.deps);
    const since = h.state.account('flaky').since;

    await runBacklog(['flaky'], h.deps);
    expect(h.state.account('flaky').since).toBe(since);

    h.source.feeds.set('flaky', feedOf('flaky', 1));
    await runBacklog(['flaky'], h.deps);
    expect(h.state.account('flaky').lastError).toBeUndefined();
    expect(h.state.account('flaky').since).toBeUndefined();
  });

  it('tells the discovery hook what is to download and which accounts were skipped', async () => {
    const h = await harness();
    h.source.feeds.set('good', feedOf('good', 4));
    await mkdir(join(dir, 'instagram', 'good', '2026-01-01_good-1'), { recursive: true });
    const summaries: unknown[] = [];
    h.deps.onDiscoveryDone = async (s) => {
      summaries.push(s);
    };

    await runBacklog(['gone', 'good'], h.deps);

    expect(summaries).toEqual([
      {
        toDownload: 3,
        alreadyArchived: 1,
        failedAccounts: [{ username: 'gone', error: 'profile unavailable: gone' }],
      },
    ]);
  });
});

describe('runBacklog: phase logs', () => {
  it('logs the start and end of every discovery, the download banners, and why discovery ended', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 7));

    await runBacklog(['nasa'], h.deps);
    const text = h.logs.join('\n');

    expect(text).toContain('[instagram] ── discovery: 1 account(s), full history ──');
    expect(text).toContain('[instagram/nasa] discovery: start, full feed from the first page');
    expect(text).toContain(
      '[instagram/nasa] discovery: done (end of the feed), 7 posts known, 7 new in 3 page(s)',
    );
    expect(text).toContain('[instagram] ── download: 7 post(s) to fetch from 1 account(s)');
    expect(text).toContain('[instagram] ── download: done, 7 saved, 0 left for a later run ──');

    h.logs.length = 0;
    await runBacklog(['nasa'], h.deps);
    expect(h.logs.join('\n')).toContain('discovery: start, newest pages only');
    expect(h.logs.join('\n')).toContain('discovery: done (no new posts in 2 pages)');
  });
});

describe('runBacklog: latest posts only (fullHistory false)', () => {
  it('reads only the first page and downloads only its posts, like StoryNavigation', async () => {
    const h = await harness({ fullHistory: false });
    h.source.feeds.set('nasa', feedOf('nasa', 9)); // 3 pages of 3

    const outcome = await runBacklog(['nasa'], h.deps);

    expect(h.source.served).toEqual(['nasa@0']);
    expect(h.source.fetched).toEqual(['nasa-1', 'nasa-2', 'nasa-3']);
    expect(outcome.accounts[0]).toMatchObject({ mode: 'latest', newItems: 3, backlogComplete: false });
    expect(outcome.left).toBe(0);
    expect(h.progress.snapshot()).toMatchObject({ total: 3, done: 3, percent: 100 });
    expect(h.logs.join('\n')).toContain('discovery: 1 account(s), latest posts only');
    expect(h.logs.join('\n')).toContain('discovery: done (latest posts only), 3 posts on the first page');
  });

  it('counts the first-page posts already on disk out of the total', async () => {
    const h = await harness({ fullHistory: false });
    h.source.feeds.set('nasa', feedOf('nasa', 9));
    await mkdir(join(dir, 'instagram', 'nasa', '2026-01-01_nasa-2'), { recursive: true });

    await runBacklog(['nasa'], h.deps);

    expect(h.source.fetched).toEqual(['nasa-1', 'nasa-3']);
    expect(h.progress.snapshot().accounts[0]).toMatchObject({ total: 2, alreadyArchived: 1 });
  });

  it('leaves a running full discovery untouched, and full history resumes it afterwards', async () => {
    // A full discovery that stopped after the first two pages.
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 12)); // 4 pages
    h.source.crashAfterPages = 2;
    await runBacklog(['nasa'], h.deps);
    const before = { ...h.state.account('nasa') };
    expect(before).toMatchObject({ discovery: 'running', discovered: 6 });

    // Switch to latest posts only: one page, cursor and status kept.
    h.source.crashAfterPages = undefined;
    h.source.served = [];
    h.deps.options.fullHistory = false;
    await runBacklog(['nasa'], h.deps);
    expect(h.source.served).toEqual(['nasa@0']);
    expect(h.state.account('nasa')).toMatchObject({
      discovery: 'running',
      cursor: before.cursor,
      discovered: 6,
      backlogComplete: false,
    });

    // Back to full history: resumes from the saved cursor and completes.
    h.source.served = [];
    h.deps.options.fullHistory = true;
    const outcome = await runBacklog(['nasa'], h.deps);
    expect(h.source.served).toEqual(['nasa@2', 'nasa@3']);
    expect(outcome.accounts[0].backlogComplete).toBe(true);
    expect(h.storage.accountArchivedIds('nasa').size).toBe(12);
  });

  it('keeps a completed backlog marked complete while in latest mode', async () => {
    const h = await harness();
    h.source.feeds.set('nasa', feedOf('nasa', 6));
    await runBacklog(['nasa'], h.deps);
    expect(h.state.account('nasa').backlogComplete).toBe(true);

    h.deps.options.fullHistory = false;
    const outcome = await runBacklog(['nasa'], h.deps);

    expect(outcome.accounts[0]).toMatchObject({ mode: 'latest', newItems: 0, backlogComplete: true });
    expect(h.state.account('nasa').discovery).toBe('complete');
  });

  it('still marks a failing account and skips it', async () => {
    const h = await harness({ fullHistory: false });

    const outcome = await runBacklog(['gone'], h.deps);

    expect(outcome.failedAccounts).toEqual(['gone']);
    expect(h.state.account('gone').lastError).toMatch(/profile unavailable/);
  });
});
