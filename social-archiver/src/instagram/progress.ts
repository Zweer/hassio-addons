/**
 * Progress and ETA of a (possibly multi-hour) Instagram backlog run.
 *
 * Pure bookkeeping, no I/O: the clock is injected so every number is testable.
 * The percentage and the ETA are global (all accounts together), counted over
 * the posts that still had to be downloaded when the download phase started
 * (already archived posts are excluded from the total).
 */

/** Where the run is. */
export type RunPhase = 'idle' | 'discovering' | 'downloading' | 'migrating' | 'done' | 'error';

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

  setPhase(phase: RunPhase): void {
    this.phase = phase;
    if (phase === 'done' || phase === 'idle' || phase === 'error') this.current = null;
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

/** One log line per account plus a global one, for the periodic progress log. */
export function formatProgress(snapshot: ProgressSnapshot): string[] {
  const lines: string[] = [];
  if (snapshot.phase === 'discovering') {
    for (const a of snapshot.accounts) {
      if (a.discoveryDone) continue;
      const estimate = a.estimatedTotal ? ` of ~${a.estimatedTotal}` : '';
      lines.push(`[progress] discovering @${a.username}: ${a.discovered}${estimate} posts found`);
    }
    return lines;
  }
  for (const a of snapshot.accounts) {
    if (a.total === 0 && a.alreadyArchived === 0) continue;
    lines.push(
      `[progress] @${a.username}: ${a.done}/${a.total} (${a.percent}%)` +
        `${a.failed ? `, ${a.failed} failed` : ''}, ${a.alreadyArchived} already archived`,
    );
  }
  lines.push(
    `[progress] TOTAL ${snapshot.phase}: ${snapshot.done}/${snapshot.total} ` +
      `(${snapshot.percent}%), ETA ${formatDuration(snapshot.etaMs)}` +
      `${snapshot.etaAt ? ` (${snapshot.etaAt})` : ''}` +
      `${snapshot.currentAccount ? `, now @${snapshot.currentAccount}` : ''}`,
  );
  return lines;
}
