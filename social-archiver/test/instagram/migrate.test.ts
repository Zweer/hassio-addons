import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateAccounts, planMigration } from '../../src/instagram/migrate.js';
import { StateStore } from '../../src/instagram/state.js';
import { Storage } from '../../src/storage.js';
import { memoryLogger } from '../logging.js';

let dir: string;
let storage: Storage;
let state: StateStore;
let logs: string[];
let mlog: ReturnType<typeof memoryLogger>['log'];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-migrate-'));
  storage = new Storage({ outputDir: dir, requestDelayMs: 0 });
  state = new StateStore(join(dir, '.state'));
  await state.load();
  const m = memoryLogger();
  logs = m.lines;
  mlog = m.log.child('migrate');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function folder(user: string, name: string, source?: string): Promise<void> {
  const path = join(dir, 'instagram', user, name);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, '001.jpg'), 'x');
  if (source) await writeFile(join(path, 'metadata.yaml'), `id: "1"\nsource: "${source}"\n`);
}

const exists = (user: string, name: string): boolean =>
  existsSync(join(dir, 'instagram', user, name));

async function seed(): Promise<void> {
  await folder('nasa', '2026-01-01_4047129633062088525', 'instagram'); // legacy
  await folder('nasa', '2026-01-02_4047129633062088526', 'instagram'); // legacy
  await folder('nasa', '2026-02-01_6713595533501513216159', 'pixnoy'); // new
  await folder('nasa', '2026-03-01_mystery'); // no metadata
  await mkdir(join(dir, 'instagram', 'nasa', '2026-04-01_x.partial'), { recursive: true });
}

describe('planMigration', () => {
  it('sorts folders into legacy, kept and unknown, and ignores .partial leftovers', async () => {
    await seed();

    const plan = planMigration(storage, 'nasa');

    expect(plan.legacy.sort()).toEqual(['2026-01-01_4047129633062088525', '2026-01-02_4047129633062088526']);
    expect(plan.kept).toBe(1);
    expect(plan.unknown).toEqual(['2026-03-01_mystery']);
  });

  it('is empty for an account without folders', () => {
    expect(planMigration(storage, 'nobody')).toEqual({
      username: 'nobody',
      legacy: [],
      kept: 0,
      unknown: [],
    });
  });
});

describe('migrateAccounts', () => {
  it('refuses to delete while the backlog is incomplete (and says what is waiting)', async () => {
    await seed();

    const [r] = await migrateAccounts(['nasa'], {
      storage,
      state,
      mode: 'delete',
      log: mlog,
    });

    expect(r.action).toBe('blocked');
    expect(exists('nasa', '2026-01-01_4047129633062088525')).toBe(true);
    expect(logs.join('\n')).toContain('backlog not complete');
  });

  it('dry-run lists what would be deleted and deletes nothing', async () => {
    await seed();
    state.account('nasa').backlogComplete = true;

    const [r] = await migrateAccounts(['nasa'], {
      storage,
      state,
      mode: 'dry-run',
      log: mlog,
    });

    expect(r.action).toBe('dry-run');
    expect(logs.some((l) => l.endsWith('[migrate/nasa] would delete 2026-01-01_4047129633062088525'))).toBe(true);
    expect(logs.some((l) => l.endsWith('[migrate/nasa] would delete 2026-01-02_4047129633062088526'))).toBe(true);
    expect(exists('nasa', '2026-01-01_4047129633062088525')).toBe(true);
  });

  it('dry-run also shows the plan of an incomplete account, marked as waiting', async () => {
    await seed();

    await migrateAccounts(['nasa'], { storage, state, mode: 'dry-run', log: mlog });

    expect(logs.some((l) => l.includes('would delete 2026-01-01_4047129633062088525 (once complete)'))).toBe(true);
    expect(exists('nasa', '2026-01-01_4047129633062088525')).toBe(true);
  });

  it('deletes only legacy folders of a complete account, per account', async () => {
    await seed();
    await folder('other', '2026-01-01_111', 'instagram');
    state.account('nasa').backlogComplete = true; // 'other' is not complete

    const results = await migrateAccounts(['nasa', 'other'], {
      storage,
      state,
      mode: 'delete',
      log: mlog,
    });

    expect(results.map((r) => r.action)).toEqual(['deleted', 'blocked']);
    expect(exists('nasa', '2026-01-01_4047129633062088525')).toBe(false);
    expect(exists('nasa', '2026-01-02_4047129633062088526')).toBe(false);
    expect(exists('nasa', '2026-02-01_6713595533501513216159')).toBe(true);
    expect(exists('nasa', '2026-03-01_mystery')).toBe(true);
    expect(exists('nasa', '2026-04-01_x.partial')).toBe(true);
    expect(exists('other', '2026-01-01_111')).toBe(true);
    expect(planMigration(storage, 'nasa').legacy).toEqual([]);
  });

  it('refreshes the dedup index after deleting', async () => {
    await folder('nasa', '2026-01-01_111', 'instagram');
    expect(storage.accountArchivedIds('nasa').has('111')).toBe(true);
    state.account('nasa').backlogComplete = true;

    await migrateAccounts(['nasa'], { storage, state, mode: 'delete', log: mlog });

    expect(storage.accountArchivedIds('nasa').has('111')).toBe(false);
  });
});
