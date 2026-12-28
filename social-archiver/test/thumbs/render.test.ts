import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { failMarkerFor, isImageFile, renderThumbnail, thumbPathFor } from '../../src/thumbs/render.js';
import { Thumbnailer, writeThumbnail } from '../../src/thumbs/thumbnailer.js';
import { silentLogger } from '../../src/log.js';
import { GARBAGE, dimensions, jpeg } from './images.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-thumb-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('paths', () => {
  it('puts the thumbnail in thumbs/ with the same name and a .webp extension', () => {
    expect(thumbPathFor('/a/b', '001.jpg')).toBe('/a/b/thumbs/001.webp');
    expect(thumbPathFor('/a/b', '123_456.png')).toBe('/a/b/thumbs/123_456.webp');
    expect(failMarkerFor('/a/b/thumbs/001.webp')).toBe('/a/b/thumbs/001.fail');
  });

  it('recognises images and not videos', () => {
    expect(isImageFile('001.jpg')).toBe(true);
    expect(isImageFile('9_1.WEBP')).toBe(true);
    expect(isImageFile('001.mp4')).toBe(false);
    expect(isImageFile('metadata.yaml')).toBe(false);
    expect(isImageFile('001.jpg.partial')).toBe(false);
  });
});

describe('renderThumbnail', () => {
  it('makes a 600 px wide webp', async () => {
    const out = await renderThumbnail(await jpeg(1800, 1200));
    await writeFile(join(dir, 't.webp'), out);
    expect(await dimensions(join(dir, 't.webp'))).toEqual({ width: 600, height: 400, format: 'webp' });
  });

  it('does not enlarge a small image', async () => {
    await writeFile(join(dir, 's.webp'), await renderThumbnail(await jpeg(320, 200)));
    expect(await dimensions(join(dir, 's.webp'))).toMatchObject({ width: 320, height: 200 });
  });

  it('applies the EXIF rotation', async () => {
    // 800x400 stored, orientation 6 (rotate 90): displayed 400x800
    await writeFile(join(dir, 'r.webp'), await renderThumbnail(await jpeg(800, 400, 6)));
    expect(await dimensions(join(dir, 'r.webp'))).toMatchObject({ width: 400, height: 800 });
  });

  it('reads a file path too', async () => {
    await writeFile(join(dir, 'a.jpg'), await jpeg(900, 900));
    await writeFile(join(dir, 'a.webp'), await renderThumbnail(join(dir, 'a.jpg')));
    expect(await dimensions(join(dir, 'a.webp'))).toMatchObject({ width: 600, height: 600 });
  });

  it('rejects a corrupt file', async () => {
    await expect(renderThumbnail(GARBAGE)).rejects.toThrow();
  });
});

describe('writeThumbnail / Thumbnailer', () => {
  it('writes thumbs/<name>.webp and no leftover .partial', async () => {
    expect(await writeThumbnail(dir, '001.jpg', await jpeg(1000, 700), silentLogger)).toBe('created');
    expect(await readdir(join(dir, 'thumbs'))).toEqual(['001.webp']);
  });

  it('leaves a .fail marker on a corrupt file and does not throw', async () => {
    expect(await writeThumbnail(dir, '002.jpg', GARBAGE, silentLogger)).toBe('failed');
    expect(await readdir(join(dir, 'thumbs'))).toEqual(['002.fail']);
    expect(await readFile(join(dir, 'thumbs', '002.fail'), 'utf8')).toMatch(/^\d{4}-/);
  });

  it('counts created and failed, skips videos, never throws', async () => {
    const t = new Thumbnailer(silentLogger);
    await t.create(dir, '001.jpg', await jpeg(800, 800));
    await t.create(dir, '002.jpg', GARBAGE);
    await t.create(dir, '003.mp4', new Uint8Array([0, 1, 2]));
    expect(t.stats).toEqual({ created: 1, failed: 1 });
    expect((await readdir(join(dir, 'thumbs'))).sort()).toEqual(['001.webp', '002.fail']);
  });

  it('logs the failed file without anything but the path and the reason', async () => {
    const lines: string[] = [];
    const log = { ...silentLogger, warn: (m: string) => lines.push(m) };
    await writeThumbnail(dir, '002.jpg', GARBAGE, log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(join(dir, 'thumbs', '002'));
    expect(lines[0]).not.toMatch(/https?:/);
  });
});
