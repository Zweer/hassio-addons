/**
 * Durable state of the Instagram backlog, so a crash or restart resumes where
 * it stopped instead of re-walking thousands of feed pages.
 *
 * Layout under the state directory:
 * - `state.json`: small, rewritten atomically (temp file + rename).
 * - `<username>.queue.ndjson`: append-only list of every post id discovered
 *   for the account, one JSON object per line. Appended page by page.
 *
 * What is already downloaded is NOT stored here: the archive folders are the
 * source of truth (a post is done when its folder exists), so the state can
 * never disagree with the disk.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Resumable feed position (opaque `next` plus the ids the site needs). */
export interface Cursor {
  next: string;
  userId: string;
  id2: string;
}

export type PostKind = 'image' | 'carousel' | 'video';

/** A post found in the feed. */
export interface PostRef {
  id: string;
  kind: PostKind;
}

export interface FailureRecord {
  attempts: number;
  error: string;
}

export interface AccountState {
  /** `complete` once the whole feed was walked. */
  discovery: 'pending' | 'running' | 'complete';
  /** Where a full discovery stopped; `null` when not started or finished. */
  cursor: Cursor | null;
  /** Posts found by the last full discovery. */
  discovered: number;
  /** Total seen when the last full discovery finished (estimate for the next one). */
  knownTotal?: number;
  /** Every post was downloaded (or is gone): the account may be migrated. */
  backlogComplete: boolean;
  /** Posts the site no longer has (404). Counted as done. */
  unavailable: string[];
  /** Posts that failed in earlier runs, with the attempts so far. */
  failures: Record<string, FailureRecord>;
  /** Why the account failed in the latest run (cleared when it works again). */
  lastError?: string;
  /** When the account started failing, ISO 8601 (kept across failing runs). */
  since?: string;
  updatedAt?: string;
}

interface StateFile {
  version: 1;
  accounts: Record<string, AccountState>;
  /** Accounts that had Home Assistant sensors, to clean up removed ones. */
  haAccounts: string[];
  /** Average wall time per downloaded post in the last run, for the next first ETA. */
  lastMsPerPost?: number;
}

const emptyAccount = (): AccountState => ({
  discovery: 'pending',
  cursor: null,
  discovered: 0,
  backlogComplete: false,
  unavailable: [],
  failures: {},
});

export class StateStore {
  private data: StateFile = { version: 1, accounts: {}, haAccounts: [] };
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private get file(): string {
    return join(this.dir, 'state.json');
  }

  private queueFile(username: string): string {
    return join(this.dir, `${username}.queue.ndjson`);
  }

  /** Read the state file if present. A corrupt file is reported, not swallowed. */
  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const parsed = JSON.parse(raw) as StateFile;
    if (parsed.version !== 1) {
      throw new Error(`Unsupported state file version ${String(parsed.version)} (${this.file})`);
    }
    this.data = {
      version: 1,
      accounts: parsed.accounts ?? {},
      haAccounts: parsed.haAccounts ?? [],
      ...(parsed.lastMsPerPost !== undefined ? { lastMsPerPost: parsed.lastMsPerPost } : {}),
    };
  }

  /** True when this account was never touched by the new pipeline. */
  isNew(username: string): boolean {
    return this.data.accounts[username] === undefined;
  }

  /** State of an account (created empty on first use). */
  account(username: string): AccountState {
    this.data.accounts[username] ??= emptyAccount();
    return this.data.accounts[username];
  }

  /** Mark an account as failing; `since` keeps the first failure time. */
  markFailed(username: string, error: string): void {
    const account = this.account(username);
    account.lastError = error;
    account.since ??= this.now().toISOString();
  }

  /** The account worked again: forget its failure. */
  clearFailure(username: string): void {
    const account = this.account(username);
    delete account.lastError;
    delete account.since;
  }

  get lastMsPerPost(): number | undefined {
    return this.data.lastMsPerPost;
  }

  set lastMsPerPost(ms: number | undefined) {
    if (ms === undefined) delete this.data.lastMsPerPost;
    else this.data.lastMsPerPost = ms;
  }

  get haAccounts(): string[] {
    return this.data.haAccounts;
  }

  set haAccounts(accounts: string[]) {
    this.data.haAccounts = accounts;
  }

  /** Write the state file atomically. Writes are serialized. */
  save(): Promise<void> {
    for (const account of Object.values(this.data.accounts)) {
      account.updatedAt = this.now().toISOString();
    }
    const body = `${JSON.stringify(this.data, null, 2)}\n`;
    this.writing = this.writing.then(async () => {
      await mkdir(this.dir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, body);
      await rename(tmp, this.file);
    });
    return this.writing;
  }

  /** Append discovered posts to the account's queue file. */
  async appendQueue(username: string, refs: PostRef[]): Promise<void> {
    if (refs.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.queueFile(username), refs.map((r) => `${JSON.stringify(r)}\n`).join(''));
  }

  /** Every discovered post of the account, oldest discovery first, no duplicates. */
  async readQueue(username: string): Promise<PostRef[]> {
    let raw: string;
    try {
      raw = await readFile(this.queueFile(username), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const seen = new Set<string>();
    const refs: PostRef[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let ref: PostRef;
      try {
        ref = JSON.parse(line) as PostRef;
      } catch {
        continue; // a torn last line after a crash: the page is re-fetched on resume
      }
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      refs.push(ref);
    }
    return refs;
  }
}
