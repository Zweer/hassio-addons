/**
 * Instagram backlog runner: discover every post of every account, then download
 * them from one queue.
 *
 * Phase 1, discovery: walk each account's feed (about 12 posts per page, a
 * pause between pages), saving the cursor and the discovered ids as it goes.
 * An account whose full discovery already finished only re-reads the top of
 * the feed, until a few pages in a row hold nothing new: that is the daily
 * monitoring. An account that fails (unknown or private profile, site errors)
 * is marked in the state and skipped for this run.
 *
 * Phase 2, download: a single queue of the posts not on disk yet, drained by a
 * few workers. Each worker loads the post page (one Byparr browser load) and
 * saves the media at once, because the signed media URLs expire in about four
 * days. What is on disk is the record of what is done, so a restart simply
 * rebuilds the queue.
 *
 * Safety switch: when the site keeps refusing (20 rate limits in a row with no
 * success, or 30 minutes of cumulated pauses) or Byparr cannot be reached, the
 * download stops for this run instead of waiting for hours.
 */

import { type Logger, formatTimestamp } from '../log.js';
import type { Storage } from '../storage.js';
import type { SourceResult } from '../types.js';
import type { ProgressTracker } from './progress.js';
import {
  type InstagramSource,
  ItemUnavailableError,
  SolverUnavailableError,
  SourceBusyError,
} from './provider.js';
import type { PostRef, StateStore } from './state.js';

export interface BacklogOptions {
  /**
   * `true`: archive the whole history (resumable full discovery, then the
   * newest pages). `false`: only the first feed page (about 12 posts), like the
   * old StoryNavigation source; the saved discovery state is left untouched.
   */
  fullHistory: boolean;
  /** Parallel download workers (each one Byparr browser load at a time). */
  concurrency: number;
  /** Pause (ms) a worker takes after every post. */
  postDelayMs: number;
  /** Failed attempts per post in one run before it is left for the next run. */
  maxAttempts: number;
  /** Consecutive feed pages without anything new that end an incremental discovery. */
  incrementalStopPages: number;
  /** First back-off (ms) when the site rate limits; doubles up to `maxCooldownMs`. */
  cooldownMs: number;
  maxCooldownMs: number;
  /** Rate-limit hits one post may absorb before it counts as a failed attempt. */
  maxBusyRetries: number;
  /** Safety switch: rate limits in a row, with no success in between, that stop the run. */
  maxBusyStreak: number;
  /** Safety switch: cumulated rate-limit pauses (ms) that stop the run. */
  maxPausedMs: number;
  /** Log a discovery line every this many feed pages. */
  discoveryLogEveryPages: number;
}

export const DEFAULT_BACKLOG_OPTIONS: BacklogOptions = {
  fullHistory: true,
  concurrency: 2,
  postDelayMs: 2000,
  maxAttempts: 3,
  incrementalStopPages: 2,
  cooldownMs: 30_000,
  maxCooldownMs: 600_000,
  maxBusyRetries: 10,
  maxBusyStreak: 20,
  maxPausedMs: 30 * 60_000,
  discoveryLogEveryPages: 25,
};

/** What the discovery found, for the end-of-discovery notification. */
export interface DiscoverySummary {
  /** Posts to download in this run, all accounts. */
  toDownload: number;
  /** Posts already on disk. */
  alreadyArchived: number;
  /** Accounts that failed and are skipped this run, with the reason. */
  failedAccounts: Array<{ username: string; error: string }>;
}

export interface BacklogDeps {
  source: InstagramSource;
  storage: Storage;
  state: StateStore;
  progress: ProgressTracker;
  options: BacklogOptions;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** The `[instagram]` logger; accounts log through `log.child(<account>)`. */
  log: Logger;
  signal?: AbortSignal;
  /** Called once, between discovery and download. */
  onDiscoveryDone?: (summary: DiscoverySummary) => Promise<void>;
}

/** Per-account outcome of a run, for the Discord summary. */
export interface AccountRunResult extends SourceResult {
  /** How the account was discovered: whole feed, the newest pages, or only the first page. */
  mode: 'full' | 'incremental' | 'latest';
  /** Every known post is on disk (or gone from the site): ready to migrate. */
  backlogComplete: boolean;
}

/** The whole run. */
export interface BacklogOutcome {
  accounts: AccountRunResult[];
  /** Accounts that failed and were skipped. */
  failedAccounts: string[];
  /** Why the download stopped early (safety switch, Byparr), if it did. */
  stopReason?: string;
  /** Stopped by SIGTERM/abort. */
  aborted: boolean;
  /** Posts left for a later run (stopped early or given up). */
  left: number;
}

interface Task {
  username: string;
  ref: PostRef;
  attempts: number;
  busy: number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Latest posts only: read the first feed page, queue what is new, and return
 * the ids of that page. The full-discovery state (status, cursor, totals) is
 * not touched, so turning `fullHistory` back on resumes where it was.
 */
async function discoverLatest(username: string, deps: BacklogDeps): Promise<Set<string>> {
  const { source, state, progress, signal } = deps;
  const log = deps.log.child(username);
  const known = new Set((await state.readQueue(username)).map((r) => r.id));
  progress.setCurrentAccount(username);
  progress.startDiscovery(username);
  log.info('discovery: start, latest posts only (first page)');
  const ids = new Set<string>();
  for await (const page of source.feed(username)) {
    if (signal?.aborted) break;
    const fresh = page.items.filter((i) => !known.has(i.id));
    await state.appendQueue(username, fresh);
    for (const ref of page.items) ids.add(ref.id);
    log.debug(`discovery: first page, ${page.items.length} posts, ${fresh.length} new`);
    break;
  }
  await state.save();
  progress.endDiscovery(username, ids.size);
  log.info(`discovery: done (latest posts only), ${ids.size} posts on the first page`);
  return ids;
}

/** Walk an account's feed and queue what is new. Returns the discovery mode. */
async function discoverAccount(
  username: string,
  deps: BacklogDeps,
): Promise<'full' | 'incremental'> {
  const { source, state, progress, options, signal } = deps;
  const log = deps.log.child(username);
  const account = state.account(username);
  const mode = account.discovery === 'complete' ? 'incremental' : 'full';
  const known = new Set((await state.readQueue(username)).map((r) => r.id));
  const before = known.size;

  progress.setCurrentAccount(username);
  progress.startDiscovery(username, account.knownTotal);
  progress.discoveryProgress(username, known.size);
  if (mode === 'full') account.discovery = 'running';

  const cursor = mode === 'full' ? (account.cursor ?? undefined) : undefined;
  if (mode === 'incremental') {
    log.info(`discovery: start, newest pages only (backlog known: ${known.size} posts)`);
  } else if (cursor) {
    log.info(`discovery: start, resuming the full feed (${known.size} posts found so far)`);
  } else {
    const last = account.knownTotal ? `, ~${account.knownTotal} at the last discovery` : '';
    log.info(`discovery: start, full feed from the first page${last}`);
  }

  let quiet = 0;
  let pages = 0;
  let reason = 'stopped';
  for await (const page of source.feed(username, cursor)) {
    if (signal?.aborted) break;
    pages += 1;
    const fresh = page.items.filter((i) => !known.has(i.id));
    for (const ref of fresh) known.add(ref.id);
    await state.appendQueue(username, fresh);
    quiet = fresh.length === 0 ? quiet + 1 : 0;
    account.discovered = known.size;
    progress.discoveryProgress(username, known.size);
    log.debug(`discovery: page ${pages}, ${page.items.length} posts, ${fresh.length} new`);
    if (mode === 'full' && pages % options.discoveryLogEveryPages === 0) {
      log.info(`discovery: page ${pages}, ${known.size} posts so far`);
    }

    if (mode === 'full') {
      account.cursor = page.next;
      if (!page.next) {
        account.discovery = 'complete';
        account.knownTotal = known.size;
      }
    }
    await state.save();
    if (!page.next) {
      reason = 'end of the feed';
      break;
    }
    if (mode === 'incremental' && quiet >= options.incrementalStopPages) {
      reason = `no new posts in ${quiet} pages`;
      break;
    }
  }
  progress.endDiscovery(username, known.size);
  log.info(
    `discovery: done (${reason}), ${known.size} posts known, ${known.size - before} new in ${pages} page(s)`,
  );
  return mode;
}

/**
 * Posts of an account that still have to be downloaded. With `only`, just the
 * posts whose id is in it (latest-posts mode).
 */
async function pendingFor(
  username: string,
  deps: BacklogDeps,
  only?: Set<string>,
): Promise<PostRef[]> {
  const queue = (await deps.state.readQueue(username)).filter((r) => !only || only.has(r.id));
  const archived = deps.storage.accountArchivedIds(username);
  const gone = new Set(deps.state.account(username).unavailable);
  return queue.filter((r) => !archived.has(r.id) && !gone.has(r.id));
}

/**
 * Run discovery for every account, then drain the shared download queue.
 * Never throws for a single bad account or post: those end up in the outcome.
 */
export async function runBacklog(accounts: string[], deps: BacklogDeps): Promise<BacklogOutcome> {
  const { storage, state, progress, options, sleep, now, log, signal } = deps;

  const results = new Map<string, AccountRunResult>();
  for (const username of accounts) {
    results.set(username, {
      source: 'instagram',
      target: username,
      bootstrap: state.isNew(username) && storage.isBootstrap(username),
      newItems: 0,
      newMediaFiles: 0,
      previews: [],
      failedItems: 0,
      mode: 'full',
      backlogComplete: false,
    });
  }
  const result = (u: string): AccountRunResult => results.get(u) as AccountRunResult;
  const failed = new Map<string, string>();
  const latest = new Map<string, Set<string>>();
  const fullHistory = options.fullHistory;

  // ── Phase 1: discovery ────────────────────────────────────────────────
  progress.setPhase('discovering');
  log.info(
    `── discovery: ${accounts.length} account(s), ${fullHistory ? 'full history' : 'latest posts only'} ──`,
  );
  for (const username of accounts) {
    if (signal?.aborted) break;
    try {
      if (fullHistory) {
        result(username).mode = await discoverAccount(username, deps);
      } else {
        result(username).mode = 'latest';
        latest.set(username, await discoverLatest(username, deps));
      }
      state.clearFailure(username);
    } catch (err) {
      const error = message(err);
      result(username).error = error;
      failed.set(username, error);
      state.markFailed(username, error);
      progress.failAccount(username, error);
      progress.endDiscovery(username, state.account(username).discovered);
      const since = state.account(username).since;
      const when = since ? ` (failing since ${formatTimestamp(new Date(since))})` : '';
      log.child(username).error(`discovery failed, skipped this run: ${error}${when}`);
    }
    await state.save();
  }

  // ── Phase 2: one queue, a few workers ──────────────────────────────────
  const tasks: Task[] = [];
  let alreadyArchived = 0;
  for (const username of accounts) {
    const only = fullHistory ? undefined : (latest.get(username) ?? new Set<string>());
    const pending = failed.has(username) ? [] : await pendingFor(username, deps, only);
    const considered = fullHistory ? (await state.readQueue(username)).length : (only?.size ?? 0);
    const archived = failed.has(username) ? 0 : Math.max(0, considered - pending.length);
    progress.plan(username, pending.length, archived);
    alreadyArchived += archived;
    for (const ref of pending) tasks.push({ username, ref, attempts: 0, busy: 0 });
  }
  if (!signal?.aborted) {
    await deps.onDiscoveryDone?.({
      toDownload: tasks.length,
      alreadyArchived,
      failedAccounts: [...failed].map(([username, error]) => ({ username, error })),
    });
  }

  progress.setPhase('downloading');
  const active = accounts.length - failed.size;
  log.info(
    `── download: ${tasks.length} post(s) to fetch from ${active} account(s), ` +
      `${alreadyArchived} already archived, ${options.concurrency} worker(s) ──`,
  );

  const cooldown = { until: 0, streak: 0, pausedMs: 0 };
  let stopReason: string | undefined;
  const stop = (reason: string): void => {
    if (stopReason) return;
    stopReason = reason;
    progress.setStopReason(reason);
    log.error(`download stopped for this run: ${reason}`);
  };

  const worker = async (): Promise<void> => {
    while (!signal?.aborted && !stopReason) {
      const task = tasks.shift();
      if (!task) return;
      const wait = cooldown.until - now();
      if (wait > 0) await sleep(wait);
      if (stopReason || signal?.aborted) {
        tasks.unshift(task);
        return;
      }
      progress.setCurrentAccount(task.username);
      const { username, ref } = task;
      const account = state.account(username);
      const alog = log.child(username);
      try {
        const item = await deps.source.fetchItem(ref.id);
        const saved = await storage.saveAccountItem(username, item);
        const r = result(username);
        r.newItems += 1;
        r.newMediaFiles += saved.mediaCount;
        if (saved.preview && r.previews.length < 3) r.previews.push(saved.preview);
        delete account.failures[ref.id];
        cooldown.streak = 0;
        progress.complete(username);
        alog.debug(`saved ${ref.id} (${saved.mediaCount} file(s))`);
      } catch (err) {
        if (err instanceof ItemUnavailableError) {
          account.unavailable.push(ref.id);
          alog.warn(`post ${ref.id} is gone from the site, skipped`);
          progress.complete(username);
        } else if (err instanceof SolverUnavailableError) {
          tasks.unshift(task);
          stop(`Byparr is not reachable (${message(err)})`);
        } else if (err instanceof SourceBusyError && task.busy < options.maxBusyRetries) {
          task.busy += 1;
          cooldown.streak += 1;
          const backoff = Math.min(
            options.cooldownMs * 2 ** (cooldown.streak - 1),
            options.maxCooldownMs,
          );
          cooldown.pausedMs += backoff;
          cooldown.until = Math.max(cooldown.until, now() + backoff);
          tasks.push(task);
          if (cooldown.streak >= options.maxBusyStreak) {
            stop(`Pixnoy refused ${cooldown.streak} requests in a row (${message(err)})`);
          } else if (cooldown.pausedMs >= options.maxPausedMs) {
            stop(
              `Pixnoy kept rate limiting: ${Math.round(cooldown.pausedMs / 60_000)} min of pauses in this run`,
            );
          } else {
            log.warn(
              `rate limited by Pixnoy, all workers pause ${Math.round(backoff / 1000)}s ` +
                `(${cooldown.streak} in a row)`,
            );
          }
        } else {
          task.attempts += 1;
          account.failures[ref.id] = { attempts: task.attempts, error: message(err) };
          if (task.attempts >= options.maxAttempts) {
            result(username).failedItems = (result(username).failedItems ?? 0) + 1;
            progress.fail(username);
            alog.warn(`post ${ref.id} given up for this run after ${task.attempts} attempts: ${message(err)}`);
          } else {
            alog.debug(`post ${ref.id} failed (attempt ${task.attempts}): ${message(err)}`);
            tasks.push(task);
          }
          await state.save();
        }
      }
      if (options.postDelayMs > 0 && !stopReason) await sleep(options.postDelayMs);
    }
  };

  await Promise.all(Array.from({ length: options.concurrency }, () => worker()));

  // ── Wrap up: what is complete now? ─────────────────────────────────────
  let left = 0;
  for (const username of accounts) {
    const account = state.account(username);
    const only = fullHistory ? undefined : (latest.get(username) ?? new Set<string>());
    const pending = await pendingFor(username, deps, only);
    // Latest-posts mode says nothing about the backlog: keep what is recorded.
    if (fullHistory) {
      account.backlogComplete = account.discovery === 'complete' && pending.length === 0;
    }
    const r = result(username);
    r.backlogComplete = account.backlogComplete;
    if (!failed.has(username)) left += pending.length;
    if (
      (r.failedItems ?? 0) === 0 &&
      pending.length > 0 &&
      !r.error &&
      !signal?.aborted &&
      !stopReason
    ) {
      r.failedItems = pending.length;
    }
  }
  const avg = progress.snapshot().avgMsPerPost;
  if (avg !== null) state.lastMsPerPost = Math.round(avg);
  await state.save();
  progress.setCurrentAccount(null);

  const done = accounts.reduce((sum, u) => sum + result(u).newItems, 0);
  const end = signal?.aborted ? 'stopped' : stopReason ? 'cut short' : 'done';
  log.info(`── download: ${end}, ${done} saved, ${left} left for a later run ──`);

  const outcome: BacklogOutcome = {
    accounts: accounts.map(result),
    failedAccounts: [...failed.keys()],
    aborted: signal?.aborted ?? false,
    left,
  };
  if (stopReason) outcome.stopReason = stopReason;
  return outcome;
}
