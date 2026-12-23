/**
 * Remove the folders the old StoryNavigation source wrote.
 *
 * StoryNavigation folders are `<date>_<numeric media id>` with
 * `source: "instagram"` in `metadata.yaml`; Pixnoy folders are
 * `<date>_<pixnoy id>` with `source: "pixnoy"`. There is no id mapping: once an
 * account's backlog is complete the old folders are simply deleted (a post
 * StoryNavigation had and Pixnoy lacks is lost, by decision).
 *
 * Only a folder whose `metadata.yaml` says `source: "instagram"` is treated as
 * legacy. Anything else (a Pixnoy folder, a folder without readable metadata,
 * a stray file) is left alone and counted as `kept` / `unknown`.
 */

import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { MigrateMode } from '../config.js';
import type { Logger } from '../log.js';
import type { Storage } from '../storage.js';
import type { StateStore } from './state.js';

export interface MigrationPlan {
  username: string;
  /** Legacy folders (names), to delete. */
  legacy: string[];
  /** Pixnoy folders that stay. */
  kept: number;
  /** Folders with no readable `source`: never touched. */
  unknown: string[];
}

export interface MigrationResult extends MigrationPlan {
  /** `blocked` while the account's backlog is incomplete. */
  action: 'blocked' | 'dry-run' | 'deleted';
}

/** The `source` recorded in a folder's `metadata.yaml`, if any. */
function readSource(folderPath: string): string | undefined {
  try {
    const yaml = readFileSync(join(folderPath, 'metadata.yaml'), 'utf8');
    return /^source: "([^"]*)"$/m.exec(yaml)?.[1];
  } catch {
    return undefined;
  }
}

/** Classify every folder of an account. Reads only the small metadata files. */
export function planMigration(storage: Storage, username: string): MigrationPlan {
  const plan: MigrationPlan = { username, legacy: [], kept: 0, unknown: [] };
  for (const folder of storage.listAccountFolders(username)) {
    const source = readSource(storage.accountFolderPath(username, folder));
    if (source === 'instagram') plan.legacy.push(folder);
    else if (source === 'pixnoy') plan.kept += 1;
    else plan.unknown.push(folder);
  }
  return plan;
}

export interface MigrateDeps {
  storage: Storage;
  state: StateStore;
  mode: Exclude<MigrateMode, 'off'>;
  /** The `[migrate]` logger; accounts log through `log.child(<account>)`. */
  log: Logger;
}

/**
 * Migrate the accounts, one by one. An account whose backlog is not complete is
 * `blocked` (and reported in dry-run too, so the log shows what is waiting).
 */
export async function migrateAccounts(
  accounts: string[],
  deps: MigrateDeps,
): Promise<MigrationResult[]> {
  const { storage, state, mode, log } = deps;
  const results: MigrationResult[] = [];
  for (const username of accounts) {
    const plan = planMigration(storage, username);
    const ready = state.account(username).backlogComplete;
    const alog = log.child(username);
    alog.info(
      `${plan.legacy.length} legacy folder(s), ${plan.kept} Pixnoy folder(s), ` +
        `${plan.unknown.length} unknown (never touched)`,
    );

    if (!ready) {
      alog.warn('backlog not complete yet: nothing is deleted');
      if (mode === 'dry-run') {
        for (const folder of plan.legacy) alog.info(`would delete ${folder} (once complete)`);
      }
      results.push({ ...plan, action: 'blocked' });
      continue;
    }
    if (mode === 'dry-run') {
      for (const folder of plan.legacy) alog.info(`would delete ${folder}`);
      results.push({ ...plan, action: 'dry-run' });
      continue;
    }
    for (const folder of plan.legacy) {
      await rm(storage.accountFolderPath(username, folder), { recursive: true, force: true });
    }
    storage.resetAccountIndex(username);
    alog.info(`deleted ${plan.legacy.length} legacy folder(s)`);
    results.push({ ...plan, action: 'deleted' });
  }
  return results;
}
