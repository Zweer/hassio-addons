import { existsSync, utimesSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/log.js';
import { runBackfill } from '../../src/thumbs/backfill.js';
import { GARBAGE, dimensions, jpeg } from './images.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-backfill-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const post = join('instagram', 'nasa', '2026-01-01_p1');
const pin = join('pinterest', 'red-dress', '111');
const product = join('shopify', 'zuiki.it', '2026-05-05_10466659402075');

async function put(rel: string, bytes: Uint8Array | string): Promise<string> {
  const path = join(dir, rel);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, bytes);
  return path;
}

async function seed(): Promise<void> {
  const img = await jpeg(1200, 800);
  await put(join(post, '001.jpg'), img);
  await put(join(post, '002.mp4'), new Uint8Array([0, 0, 0, 1]));
  await put(join(post, 'metadata.yaml'), 'id: "p1"\n');
  await put(join(pin, '001.jpg'), img);
  await put(join(product, '99_1.jpg'), img);
  await put(join(product, '98_1.png'), img);
}

const run = (over: Partial<Parameters<typeof runBackfill>[0]> = {}) =>
  runBackfill({
    outputDir: dir,
    concurrency: 1,
    signal: new AbortController().signal,
    progressIntervalMs: 60_000,
    log: silentLogger,
    ...over,
  });

describe('backfill', () => {
  it('creates the missing thumbnails next to the images, not for videos', async () => {
    await seed();
    const r = await run();

    expect(r).toMatchObject({ total: 4, alreadyDone: 0, created: 4, failed: 0, left: 0, aborted: false });
    expect(await dimensions(join(dir, post, 'thumbs', '001.webp'))).toMatchObject({ width: 600, format: 'webp' });
    expect(existsSync(join(dir, pin, 'thumbs', '001.webp'))).toBe(true);
    expect(existsSync(join(dir, product, 'thumbs', '99_1.webp'))).toBe(true);
    expect(existsSync(join(dir, product, 'thumbs', '98_1.webp'))).toBe(true);
    expect(await readdir(join(dir, post, 'thumbs'))).toEqual(['001.webp']);
  });

  it('is idempotent: a second run does nothing and leaves the files alone', async () => {
    await seed();
    await run();
    const before = (await stat(join(dir, post, 'thumbs', '001.webp'))).mtimeMs;

    const again = await run();

    expect(again).toMatchObject({ total: 4, alreadyDone: 4, created: 0, failed: 0 });
    expect((await stat(join(dir, post, 'thumbs', '001.webp'))).mtimeMs).toBe(before);
  });

  it('redoes a thumbnail older than its image', async () => {
    await seed();
    await run();
    const thumb = join(dir, pin, 'thumbs', '001.webp');
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(thumb, old, old);

    const r = await run();

    expect(r).toMatchObject({ created: 1, alreadyDone: 3 });
  });

  it('resumes after an interruption and ignores half-written .partial files', async () => {
    await seed();
    await run();
    // a crash left a half thumbnail behind and the real one never got renamed
    const thumb = join(dir, post, 'thumbs', '001.webp');
    await rm(thumb);
    await writeFile(`${thumb}.partial`, 'half');

    const r = await run();

    expect(r).toMatchObject({ created: 1, alreadyDone: 3, failed: 0 });
    expect(await dimensions(thumb)).toMatchObject({ format: 'webp' });
  });

  it('stops when the signal aborts before anything is done', async () => {
    await seed();
    const controller = new AbortController();
    controller.abort();

    const r = await run({ signal: controller.signal });

    expect(r).toMatchObject({ created: 0, aborted: true });
    expect(existsSync(join(dir, post, 'thumbs'))).toBe(false);
  });

  it('stops in the middle, then a new run does only the rest', async () => {
    await seed();
    const controller = new AbortController();
    let seen = 0;
    const log = {
      ...silentLogger,
      info: () => {},
      warn: () => {},
    };
    // abort once the first thumbnail is on disk
    const watcher = setInterval(() => {
      seen = [post, pin, product].filter((d) => existsSync(join(dir, d, 'thumbs'))).length;
      if (seen > 0) controller.abort();
    }, 1);
    const r = await run({ signal: controller.signal, log });
    clearInterval(watcher);

    expect(r.aborted || r.left === 0).toBe(true);
    const rest = await run();
    expect(rest.alreadyDone + rest.created).toBe(4);
    expect(rest.left).toBe(0);
  });

  it('marks a corrupt image once and does not retry it', async () => {
    await put(join(post, '001.jpg'), GARBAGE);
    await put(join(post, '002.jpg'), await jpeg(700, 700));

    const first = await run();
    expect(first).toMatchObject({ created: 1, failed: 1 });
    expect((await readdir(join(dir, post, 'thumbs'))).sort()).toEqual(['001.fail', '002.webp']);

    const second = await run();
    expect(second).toMatchObject({ created: 0, failed: 0, knownFailures: 1, alreadyDone: 1 });
  });

  it('retries a failure marker older than the image (the file was replaced)', async () => {
    const path = await put(join(post, '001.jpg'), GARBAGE);
    await run();
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(dir, post, 'thumbs', '001.fail'), old, old);
    await writeFile(path, await jpeg(800, 800));

    const r = await run();

    expect(r).toMatchObject({ created: 1, failed: 0 });
  });

  it('works with two jobs and does not walk thumbs/, .partial folders or other roots', async () => {
    await seed();
    await put(join('instagram', 'nasa', '2026-01-02_p2.partial', '001.jpg'), await jpeg(900, 900));
    await put(join('.social-archiver', 'x.jpg'), await jpeg(900, 900));

    const r = await run({ concurrency: 2 });
    const again = await run({ concurrency: 2 });

    expect(r.created).toBe(4);
    expect(again.total).toBe(4); // thumbs/*.webp are not images to thumbnail
    expect(existsSync(join(dir, post, 'thumbs', 'thumbs'))).toBe(false);
    expect(existsSync(join(dir, 'instagram', 'nasa', '2026-01-02_p2.partial', 'thumbs'))).toBe(false);
  });

  it('works on an empty or missing archive', async () => {
    expect(await run()).toMatchObject({ total: 0, created: 0, aborted: false });
  });

  it('logs the progress as done / to do / failed', async () => {
    await seed();
    const lines: string[] = [];
    await run({ log: { ...silentLogger, info: (m: string) => lines.push(m) }, progressIntervalMs: 1 });
    expect(lines[0]).toMatch(/scanning/);
    expect(lines.some((l) => /4 image\(s\): 0 done, 4 to do, 1 job/.test(l))).toBe(true);
  });
});
