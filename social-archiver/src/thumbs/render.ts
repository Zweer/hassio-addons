/**
 * Thumbnail rendering with sharp: webp q75, 600 px wide (never enlarged),
 * rotated by the EXIF orientation. sharp is a native module that stays out of
 * the bundle (`deps.neverBundle` in tsdown.config.ts), so it is loaded on
 * first use and tuned for a small machine (one thread, no cache).
 */

import { basename, dirname, extname, join } from 'node:path';

export const THUMB_WIDTH = 600;
export const THUMB_QUALITY = 75;
/** Name of the sub-folder, inside a post/product folder, that holds the thumbnails. */
export const THUMBS_DIR = 'thumbs';

/** Source extensions that get a thumbnail (videos do not). */
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif']);

export function isImageFile(name: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(name).toLowerCase());
}

/** `<dir>/thumbs/<name without extension>.webp` for the image `<dir>/<file>`. */
export function thumbPathFor(dir: string, file: string): string {
  const base = basename(file, extname(file));
  return join(dir, THUMBS_DIR, `${base}.webp`);
}

/** Marker left next to the thumbnail when the source could not be decoded. */
export function failMarkerFor(thumbPath: string): string {
  return join(dirname(thumbPath), `${basename(thumbPath, '.webp')}.fail`);
}

import type SharpFactory from 'sharp';

type Sharp = typeof SharpFactory;
let sharpModule: Promise<Sharp> | undefined;

/** sharp itself could not be loaded (missing native binary): not the fault of one image. */
export class SharpUnavailableError extends Error {}

function loadSharp(): Promise<Sharp> {
  sharpModule ??= import('sharp').then(
    (m) => {
      const sharp = m.default;
      sharp.concurrency(1);
      sharp.cache(false);
      return sharp;
    },
    (err: unknown) => {
      throw new SharpUnavailableError(`sharp could not be loaded: ${(err as Error).message}`);
    },
  );
  return sharpModule;
}

/** Check that sharp loads (a missing native binary fails here, not once per image). */
export async function ensureSharp(): Promise<void> {
  await loadSharp();
}

/**
 * Render the thumbnail of an image given as bytes or as a file path. Throws if
 * the image cannot be decoded.
 */
export async function renderThumbnail(input: Uint8Array | string): Promise<Buffer> {
  const sharp = await loadSharp();
  return sharp(typeof input === 'string' ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength), {
    failOn: 'none',
  })
    .rotate()
    .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
    .webp({ quality: THUMB_QUALITY })
    .toBuffer();
}
