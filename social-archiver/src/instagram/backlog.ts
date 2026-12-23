/**
 * Instagram backlog runner: discover every post of every account, then download
 * them from one queue.
 *
 * Phase 1, discovery: walk each account's feed (about 12 posts per page, a
 * pause between pages), saving the cursor and the discovered ids as it goes.
 * An account whose full discovery already finished only re-reads the top of
 * the feed, until a few pages in a row hold nothing new: that is the daily
 * monitoring.
 *
 * Phase 2, download: a single queue of the posts not on disk yet, drained by a
 * few workers. Each worker loads the post page (one Byparr browser load) and
 * saves the media at once, because the signed media URLs expire in about four
 * days. What is on disk is the record of what is done, so a restart simply
 * rebuilds the queue.
 */

import type { Storage } from '../storage.js';
import type { SourceResult } from '../types.js';
import type { ProgressTracker } from './progress.js';
import { type InstagramSource, ItemUnavailableError, SourceBusyError } from './provider.js';
import type { PostRef, StateStore } from './state.js';

export interface BacklogOptions {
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
}

export const DEFAULT_BACKLOG_OPTIONS: BacklogOptions = {
  concurrency: 2,
  postDelayMs: 2000,
  maxAttempts: 3,
  incrementalStopPages: 2,
  cooldownMs: 30_000,
  maxCooldownMs: 600_000,
  maxBusyRetries: 10,
};

export interface BacklogDeps {
  source: InstagramSource;
  storage: Storage;
  state: StateStore;
  progress: ProgressTracker;
  options: BacklogOptions;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (message: string) => void;
  signal?: AbortSignal;
}

/** Per-account outcome of a run, for the Discord summary. */
export interface AccountRunResult extends SourceResult {
  /** How the account was discovered: whole feed, or just the newest pages. */
  mode: 'full' | 'incremental';
  /** Every known post is on disk (or gone from the site): ready to migrate. */
  backlogComplete: boolean;
}

interface Task {
  username: string;
  ref: PostRef;
  attempts: number;
  busy: number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Walk an account's feed and queue what is new. Returns the discovery mode. */
async function discoverAccount(username: string, deps: BacklogDeps): Promise<'full' | 'incremental'> {
  const { source, state, progress, options, log, signal } = deps;
  const account = state.account(username);
  const mode = account.discovery === 'complete' ? 'incremental' : 'full';
  const known = new Set((await state.readQueue(username)).map((r) => r.id));

  progress.setCurrentAccount(username);
  progress.startDiscovery(username, account.knownTotal);
  progress.discoveryProgress(username, known.size);
  if (mode === 'full') account.discovery = 'running';

  let quiet = 0;
  const cursor = mode === 'full' ? (account.cursor ?? undefined) : undefined;
  for await (const page of source.feed(username, cursor)) {
    if (signal?.aborted) break;
    const fresh = page.items.filter((i) => !known.has(i.id));
    for (const ref of fresh) known.add(ref.id);
    await state.appendQueue(username, fresh);
    quiet = fresh.length === 0 ? quiet + 1 : 0;
    account.discovered = known.size;
    progress.discoveryProgress(username, known.size);

    if (mode === 'full') {
      account.cursor = page.next;
      if (!page.next) {
        account.discovery = 'complete';
        account.knownTotal = known.size;
        log(`[instagram:${username}] discovery complete: ${known.size} posts`);
      }
    }
    await state.save();
    if (!page.next || (mode === 'incremental' && quiet >= options.incrementalStopPages)) break;
  }
  progress.endDiscovery(username, known.size);
  return mode;
}

/** Posts of an account that still have to be downloaded. */
async function pendingFor(username: string, deps: BacklogDeps): Promise<PostRef[]> {
  const queue = await deps.state.readQueue(username);
  const archived = deps.storage.accountArchivedIds(username);
  const gone = new Set(deps.state.account(username).unavailable);
  return queue.filter((r) => !archived.has(r.id) && !gone.has(r.id));
}

/**
 * Run discovery for every account, then drain the shared download queue.
 * Never throws for a single bad account or post: those end up in the results.
 */
export async function runBacklog(
  accounts: string[],
  deps: BacklogDeps,
): Promise<AccountRunResult[]> {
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

  // ── Phase 1: discovery ────────────────────────────────────────────────
  progress.setPhase('discovering');
  for (const username of accounts) {
    if (signal?.aborted) break;
    try {
      result(username).mode = await discoverAccount(username, deps);
    } catch (err) {
      result(username).error = message(err);
      log(`[instagram:${username}] discovery failed: ${message(err)}`);
    }
    await state.save();
  }

  // ── Phase 2: one queue, a few workers ──────────────────────────────────
  progress.setPhase('downloading');
  const tasks: Task[] = [];
  for (const username of accounts) {
    const pending = await pendingFor(username, deps);
    const queued = (await state.readQueue(username)).length;
    progress.plan(username, pending.length, queued - pending.length);
    for (const ref of pending) tasks.push({ username, ref, attempts: 0, busy: 0 });
  }
  log(`[instagram] ${tasks.length} post(s) to download across ${accounts.length} account(s)`);

  const cooldown = { until: 0, streak: 0 };

  const worker = async (): Promise<void> => {
    while (!signal?.aborted) {
      const task = tasks.shift();
      if (!task) return;
      const wait = cooldown.until - now();
      if (wait > 0) await sleep(wait);
      progress.setCurrentAccount(task.username);
      const { username, ref } = task;
      const account = state.account(username);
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
      } catch (err) {
        if (err instanceof ItemUnavailableError) {
          account.unavailable.push(ref.id);
          log(`[instagram:${username}] ${ref.id} is gone from the site, skipping`);
          progress.complete(username);
        } else if (err instanceof SourceBusyError && task.busy < options.maxBusyRetries) {
          task.busy += 1;
          cooldown.streak += 1;
          const backoff = Math.min(options.cooldownMs * 2 ** (cooldown.streak - 1), options.maxCooldownMs);
          cooldown.until = Math.max(cooldown.until, now() + backoff);
          log(`[instagram] rate limited, all workers pause ${Math.round(backoff / 1000)}s`);
          tasks.push(task);
        } else {
          task.attempts += 1;
          account.failures[ref.id] = { attempts: task.attempts, error: message(err) };
          if (task.attempts >= options.maxAttempts) {
            result(username).failedItems = (result(username).failedItems ?? 0) + 1;
            progress.fail(username);
            log(`[instagram:${username}] giving up on ${ref.id} for this run: ${message(err)}`);
          } else {
            tasks.push(task);
          }
          await state.save();
        }
      }
      if (options.postDelayMs > 0) await sleep(options.postDelayMs);
    }
  };

  await Promise.all(Array.from({ length: options.concurrency }, () => worker()));

  // ── Wrap up: what is complete now? ─────────────────────────────────────
  for (const username of accounts) {
    const account = state.account(username);
    const left = await pendingFor(username, deps);
    account.backlogComplete = account.discovery === 'complete' && left.length === 0;
    result(username).backlogComplete = account.backlogComplete;
    if (result(username).failedItems === 0 && left.length > 0 && !result(username).error && !signal?.aborted) {
      result(username).failedItems = left.length;
    }
  }
  await state.save();
  progress.setCurrentAccount(null);
  return accounts.map(result);
}
