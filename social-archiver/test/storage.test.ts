import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../src/storage.js';
import type { IngestItem } from '../src/types.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-storage-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const pin = (id: string): IngestItem => ({
  id,
  type: 'image',
  createdTime: '2026-01-01T00:00:00Z',
  caption: '',
  stats: {},
  url: `https://www.pinterest.com/pin/${id}/`,
  media: [{ kind: 'image', download: async () => new Uint8Array([1]) }],
  source: 'pinterest',
});

describe('Storage pin dedup index', () => {
  it('finds pins archived by a previous run under any query', async () => {
    await mkdir(join(dir, 'pinterest', 'red-dress', '111'), { recursive: true });
    await mkdir(join(dir, 'pinterest', 'red-dress', '222.partial'), { recursive: true });
    await mkdir(join(dir, 'pinterest', 'blue-dress', '333'), { recursive: true });
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0 });

    expect(storage.findArchivedPin('111')).toBe('red-dress');
    expect(storage.findArchivedPin('333')).toBe('blue-dress');
    expect(storage.findArchivedPin('222')).toBeUndefined(); // partial = not archived
    expect(storage.findArchivedPin('999')).toBeUndefined();
  });

  it('indexes newly saved pins and works with no pinterest folder yet', async () => {
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0 });
    expect(storage.findArchivedPin('1')).toBeUndefined();

    await storage.saveQueryItem('Red Dress', pin('1'));

    expect(storage.findArchivedPin('1')).toBe('red-dress');
  });

  it('records re-sightings in also_seen_in.yaml idempotently', async () => {
    const storage = new Storage({ outputDir: dir, requestDelayMs: 0 });
    await storage.saveQueryItem('red dress', pin('1'));

    await storage.noteAlsoSeen('red-dress', '1', 'summer "look"');
    await storage.noteAlsoSeen('red-dress', '1', 'summer "look"');
    await storage.noteAlsoSeen('red-dress', '1', 'party');

    const file = join(dir, 'pinterest', 'red-dress', '1', 'also_seen_in.yaml');
    expect(await readFile(file, 'utf8')).toBe(
      'also_seen_in:\n  - "summer \\"look\\""\n  - "party"\n',
    );
    expect(existsSync(join(dir, 'pinterest', 'party'))).toBe(false);
  });
});
