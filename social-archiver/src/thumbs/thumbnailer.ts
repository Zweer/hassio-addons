/**
 * Inline thumbnails: called right after an image is written, with the bytes in
 * memory. A thumbnail problem never fails the save: it is logged (the file
 * path only, never a URL), counted, and remembered in a `.fail` marker so the
 * backfill does not retry the same file forever.
 */

import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type Logger, getLogger } from '../log.js';
import { SharpUnavailableError, failMarkerFor, isImageFile, renderThumbnail, thumbPathFor } from './render.js';

export interface ThumbStats {
  created: number;
  failed: number;
}

/** Write `bytes` to `path` through a `.partial` file, so a reader never sees half a file. */
export async function writeFileAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${path}.partial`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

/** Create the thumbnail of one image, or leave a `.fail` marker. Never throws on a bad image. */
export async function writeThumbnail(
  dir: string,
  file: string,
  input: Uint8Array | string,
  log: Logger,
): Promise<'created' | 'failed'> {
  const thumb = thumbPathFor(dir, file);
  await mkdir(dirname(thumb), { recursive: true });
  let webp: Buffer;
  try {
    webp = await renderThumbnail(input);
  } catch (err) {
    if (err instanceof SharpUnavailableError) throw err;
    log.warn(`thumbnail failed for ${thumb.replace(/\.webp$/, '')}: ${(err as Error).message}`);
    await writeFile(failMarkerFor(thumb), `${new Date().toISOString()}\n${(err as Error).message}\n`).catch(() => {});
    return 'failed';
  }
  await writeFileAtomic(thumb, webp);
  return 'created';
}

export class Thumbnailer {
  readonly stats: ThumbStats = { created: 0, failed: 0 };
  private broken = false;

  constructor(private readonly log: Logger = getLogger('thumbs')) {}

  /** Thumbnail the image `file` of `dir`, whose content is `bytes`. Videos are skipped. */
  async create(dir: string, file: string, bytes: Uint8Array): Promise<void> {
    if (this.broken || !isImageFile(file)) return;
    try {
      const outcome = await writeThumbnail(dir, file, bytes, this.log);
      this.stats[outcome] += 1;
    } catch (err) {
      if (err instanceof SharpUnavailableError) {
        this.broken = true;
        this.log.error(`${err.message}: no thumbnails in this run`);
        return;
      }
      // disk error while writing the thumbnail itself: still not a reason to lose the image
      this.stats.failed += 1;
      this.log.warn(`thumbnail not written for ${dir}/${file}: ${(err as Error).message}`);
    }
  }
}
