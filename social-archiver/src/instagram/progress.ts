/**
 * Progress and ETA of a (possibly multi-hour) Instagram backlog run.
 *
 * Pure bookkeeping, no I/O: the clock is injected so every number is testable.
 * The percentage and the ETA are global (all accounts together), counted over
 * the posts that still had to be downloaded when the download phase started
 * (already archived posts are excluded from the total).
 */

import { formatClock } from '../log.js';

/**
 * Where the run is. Active phases (a run is going on): `discovering`,
 * `downloading`, `migrating`. Final ones: `done`, `error` (an account failed or
 * the run was cut short, see `stopReason`), `stopped` (SIGTERM). `idle` only
 * before the first phase starts.
 */
export type RunPhase =
  | 'idle'
  | 'discovering'
  | 'downloading'
  | 'migrating'
  | 'done'
  | 'error'
  | 'stopped';

/** Every phase, in a stable order (the Home Assistant enum options). */
export const RUN_PHASES: readonly RunPhase[] = [
  'idle',
  'discovering',
  'downloading',
  'migrating',
  'done',
  'error',
  'stopped',
];

/** Progress of one account in the download phase. */
export interface AccountProgress {
  username: string;
  /** Posts found by the (full) discovery so far. */
  discovered: number;
  /** Total known from an earlier discovery, used as an estimate while discovering. */
  estimatedTotal?: number;
  /** Discovery finished for this account. */
  discoveryDone: boolean;
  /** Posts to download in this run (queue minus already archived). */
  total: number;
  /** Posts already archived when the run planned the downloads. */
  alreadyArchived: number;
  /** Downloaded in this run. */
  done: number;
  /** Given up in this run (kept for the next run). */
  failed: number;
  percent: number;
  /** Set when the account failed and was skipped in this run. */
  error?: string;
}

/** Global figures plus per-account detail. */
export interface ProgressSnapshot {
  phase: RunPhase;
  /** Account being discovered or downloaded right now. */
  currentAccount: string | null;
  total: number;
  done: number;
  failed: number;
  remaining: number;
  /** 0-100, one decimal. */
  percent: number;
  /** Moving average of the wall time between two completed posts. */
  avgMsPerPost: number | null;
  /** Milliseconds left at the current pace; `null` until the pace is known. */
  etaMs: number | null;
  /** Expected finish time (ISO 8601); `null` while the ETA is unknown. */
  etaAt: string | null;
  /** Accounts that failed and were skipped in this run. */
  failedAccounts: string[];
  /** Why the run stopped early (safety switch, Byparr down), if it did. */
  stopReason: string | null;
  accounts: AccountProgress[];
}

export interface ProgressOptions {
  now: () => number;
  /** Completions the moving average looks at. Defaults to 30. */
  window?: number;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

const percentOf = (done: number, total: number): number =>
  total <= 0 ? 0 : Math.min(100, round1((done / total) * 100));

export class ProgressTracker {
  private phase: RunPhase = 'idle';
  private current: string | null = null;
  private readonly accounts = new Map<string, AccountProgress>();
  private readonly completions: number[] = [];
  private readonly window: number;
  private readonly now: () => number;

  constructor(options: ProgressOptions) {
    this.now = options.now;
    this.window = Math.max(2, options.window ?? 30);
  }

  private reason: string | null = null;

  setPhase(phase: RunPhase): void {
    this.phase = phase;
    if (phase === 'done' || phase === 'idle' || phase === 'error' || phase === 'stopped') {
      this.current = null;
    }
  }

  /** The run was cut short: record why (shown in the log, Discord and Home Assistant). */
  setStopReason(reason: string): void {
    this.reason = reason;
  }

  /** The account failed and is skipped for this run. */
  failAccount(username: string, error: string): void {
    this.ensure(username).error = error;
  }

  setCurrentAccount(username: string | null): void {
    this.current = username;
  }

  /** Start discovering an account. `estimatedTotal` comes from an earlier run. */
  startDiscovery(username: string, estimatedTotal?: number): void {
    const account = this.ensure(username);
    account.discoveryDone = false;
    account.discovered = 0;
    if (estimatedTotal !== undefined) account.estimatedTotal = estimatedTotal;
  }

  discoveryProgress(username: string, discovered: number): void {
    this.ensure(username).discovered = discovered;
  }

  endDiscovery(username: string, discovered: number): void {
    const account = this.ensure(username);
    account.discovered = discovered;
    account.discoveryDone = true;
  }

  /** Fix the download plan of an account: `total` posts to fetch, the rest already on disk. */
  plan(username: string, total: number, alreadyArchived: number): void {
    const account = this.ensure(username);
    account.total = total;
    account.alreadyArchived = alreadyArchived;
    account.done = 0;
    account.failed = 0;
    account.percent = percentOf(0, total);
  }

  /** One post of the account was downloaded. */
  complete(username: string): void {
    const account = this.ensure(username);
    account.done += 1;
    account.percent = percentOf(account.done, account.total);
    this.completions.push(this.now());
    if (this.completions.length > this.window) this.completions.shift();
  }

  /** One post of the account was given up for this run. */
  fail(username: string): void {
    const account = this.ensure(username);
    account.failed += 1;
  }

  snapshot(): ProgressSnapshot {
    const accounts = [...this.accounts.values()].map((a) => ({ ...a }));
    const total = accounts.reduce((sum, a) => sum + a.total, 0);
    const done = accounts.reduce((sum, a) => sum + a.done, 0);
    const failed = accounts.reduce((sum, a) => sum + a.failed, 0);
    const remaining = Math.max(0, total - done - failed);
    const avgMsPerPost = this.averageMs();
    const etaMs =
      total === 0 ? null : remaining === 0 ? 0 : avgMsPerPost === null ? null : avgMsPerPost * remaining;
    return {
      phase: this.phase,
      currentAccount: this.current,
      total,
      done,
      failed,
      remaining,
      percent: total === 0 && this.phase === 'done' ? 100 : percentOf(done, total),
      avgMsPerPost,
      etaMs,
      etaAt: etaMs === null ? null : new Date(this.now() + etaMs).toISOString(),
      failedAccounts: accounts.filter((a) => a.error !== undefined).map((a) => a.username),
      stopReason: this.reason,
      accounts,
    };
  }

  private averageMs(): number | null {
    if (this.completions.length < 2) return null;
    const first = this.completions[0];
    const last = this.completions[this.completions.length - 1];
    return (last - first) / (this.completions.length - 1);
  }

  private ensure(username: string): AccountProgress {
    let account = this.accounts.get(username);
    if (!account) {
      account = {
        username,
        discovered: 0,
        discoveryDone: false,
        total: 0,
        alreadyArchived: 0,
        done: 0,
        failed: 0,
        percent: 0,
      };
      this.accounts.set(username, account);
    }
    return account;
  }
}

/** `3h 12m`, `45m`, `20s`; `?` while unknown. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '?';
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${totalSeconds}s`;
}

/** The words of the periodic progress log, per source. */
export interface ProgressLabels {
  /** What is counted: `posts`, `products`. */
  items: string;
  /** Prefix of the current account in the global line: `@` for Instagram, nothing for a shop. */
  at: string;
}

export const INSTAGRAM_LABELS: ProgressLabels = { items: 'posts', at: '@' };

/** Lines of the periodic progress log, each with the account it is about (or none). */
export interface ProgressLine {
  account?: string;
  text: string;
}

/**
 * The periodic progress log: one line per active account and a global one.
 * The ETA is shown as local clock time (`HH:MM`, with the date when not today).
 */
export function formatProgress(
  snapshot: ProgressSnapshot,
  now: Date = new Date(),
  timeZone?: string,
  labels: ProgressLabels = INSTAGRAM_LABELS,
): ProgressLine[] {
  const lines: ProgressLine[] = [];
  if (snapshot.phase === 'discovering') {
    for (const a of snapshot.accounts) {
      if (a.discoveryDone || a.error !== undefined) continue;
      const estimate = a.estimatedTotal ? ` (~${a.estimatedTotal} at the last discovery)` : '';
      lines.push({ account: a.username, text: `discovery: ${a.discovered} ${labels.items} so far${estimate}` });
    }
    return lines;
  }
  if (snapshot.phase !== 'downloading') return lines;
  for (const a of snapshot.accounts) {
    if (a.total === 0) continue;
    lines.push({
      account: a.username,
      text: `${a.done}/${a.total} (${a.percent}%)${a.failed ? `, ${a.failed} failed` : ''}`,
    });
  }
  const eta =
    snapshot.etaMs === null
      ? 'ETA ?'
      : `ETA ${formatDuration(snapshot.etaMs)}${snapshot.etaAt ? ` (${formatClock(new Date(snapshot.etaAt), now, timeZone)})` : ''}`;
  lines.push({
    text:
      `progress ${snapshot.percent}% · ${snapshot.done}/${snapshot.total}` +
      `${snapshot.failed ? ` · ${snapshot.failed} failed` : ''} · ${eta}` +
      `${snapshot.currentAccount ? ` · now ${labels.at}${snapshot.currentAccount}` : ''}`,
  });
  return lines;
}
