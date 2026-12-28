/**
 * Backfill (`mode: thumbs`): walk the archive and create the thumbnails that
 * are missing, then return. There is no state file: the archive itself is the
 * state. An image is done when `thumbs/<name>.webp` exists and is not older
 * than the image, or when a `thumbs/<name>.fail` marker newer than the image
 * says it cannot be decoded. An interrupted run (stop time, SIGTERM, crash)
 * resumes by scanning again: thumbnails are written to `.partial` and renamed,
 * so a half-written one is never mistaken for a finished one.
 */

import { type Dirent, existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { type Logger, getLogger } from '../log.js';
import { THUMBS_DIR, ensureSharp, failMarkerFor, isImageFile, thumbPathFor } from './render.js';
import { writeThumbnail } from './thumbnailer.js';

/** Source folders of the archive that hold images. */
const SOURCE_ROOTS = ['instagram', 'pinterest', 'shopify'] as const;

export interface BackfillOptions {
  outputDir: string;
  /** Parallel jobs (1 or 2). */
  concurrency: number;
  signal: AbortSignal;
  progressIntervalMs: number;
  log?: Logger;
  now?: () => number;
}

export interface BackfillResult {
  /** Images seen (videos and non-images excluded). */
  total: number;
  /** Thumbnails that already existed when the run started. */
  alreadyDone: number;
  /** Images with a `.fail` marker from an earlier attempt: not retried. */
  knownFailures: number;
  created: number;
  failed: number;
  /** Images still without a thumbnail because the run was stopped. */
  left: number;
  aborted: boolean;
}

interface Job {
  dir: string;
  file: string;
}

interface ScanResult {
  jobs: Job[];
  total: number;
  alreadyDone: number;
  knownFailures: number;
}

const mtimeOf = async (path: string): Promise<number | undefined> =>
  stat(path).then(
    (s) => s.mtimeMs,
    () => undefined,
  );

async function scan(outputDir: string, signal: AbortSignal, log: Logger): Promise<ScanResult> {
  const result: ScanResult = { jobs: [], total: 0, alreadyDone: 0, knownFailures: 0 };

  const walk = async (dir: string): Promise<void> => {
    if (signal.aborted) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      log.warn(`cannot read ${dir}: ${(err as Error).message}`);
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== THUMBS_DIR && !entry.name.endsWith('.partial')) {
        await walk(join(dir, entry.name));
      }
    }
    const images = entries.filter((e) => e.isFile() && isImageFile(e.name));
    if (images.length === 0) return;
    const inThumbs = existsSync(join(dir, THUMBS_DIR))
      ? new Set(await readdir(join(dir, THUMBS_DIR)))
      : new Set<string>();
    for (const image of images) {
      result.total += 1;
      const source = await mtimeOf(join(dir, image.name));
      if (source === undefined) continue;
      const thumb = thumbPathFor(dir, image.name);
      const marker = failMarkerFor(thumb);
      const thumbName = basename(thumb);
      const markerName = basename(marker);
      if (inThumbs.has(thumbName) && ((await mtimeOf(thumb)) ?? -1) >= source) {
        result.alreadyDone += 1;
      } else if (inThumbs.has(markerName) && ((await mtimeOf(marker)) ?? -1) >= source) {
        result.knownFailures += 1;
      } else {
        result.jobs.push({ dir, file: image.name });
      }
    }
  };

  for (const root of SOURCE_ROOTS) {
    const path = join(outputDir, root);
    if (existsSync(path)) await walk(path);
  }
  return result;
}

export async function runBackfill(options: BackfillOptions): Promise<BackfillResult> {
  const log = options.log ?? getLogger('thumbs');
  const now = options.now ?? Date.now;
  const { signal } = options;

  await ensureSharp();
  log.info(`scanning ${options.outputDir} for images without a thumbnail…`);
  const scanned = await scan(options.outputDir, signal, log);
  const scanAborted = signal.aborted; // the scan was cut short: the list is partial
  const pending = scanned.jobs;
  log.info(
    `${scanned.total} image(s): ${scanned.alreadyDone} done, ${pending.length} to do` +
      (scanned.knownFailures > 0 ? `, ${scanned.knownFailures} skipped (earlier failure)` : '') +
      `, ${options.concurrency} job(s)`,
  );

  const result: BackfillResult = {
    total: scanned.total,
    alreadyDone: scanned.alreadyDone,
    knownFailures: scanned.knownFailures,
    created: 0,
    failed: 0,
    left: 0,
    aborted: false,
  };
  const startedAt = now();
  let next = 0;

  const report = (): void => {
    const done = result.created + result.failed;
    const seconds = Math.max(1, (now() - startedAt) / 1000);
    const rate = done / seconds;
    const left = pending.length - done;
    const eta = rate > 0 ? ` ~${Math.ceil(left / rate / 60)} min left` : '';
    log.info(
      `progress: ${result.alreadyDone + done}/${scanned.total} done (${result.created} new, ` +
        `${result.failed} failed), ${left} to do, ${rate.toFixed(1)} img/s${eta}`,
    );
  };

  const worker = async (): Promise<void> => {
    while (!signal.aborted && next < pending.length) {
      const job = pending[next++];
      try {
        const outcome = await writeThumbnail(job.dir, job.file, join(job.dir, job.file), log);
        result[outcome] += 1;
      } catch (err) {
        // writeThumbnail only throws for sharp itself or the disk: stop the whole run
        throw new Error(`thumbnail of ${join(job.dir, job.file)} not written: ${(err as Error).message}`);
      }
    }
  };

  const timer = setInterval(report, options.progressIntervalMs);
  try {
    await Promise.all(Array.from({ length: options.concurrency }, worker));
  } finally {
    clearInterval(timer);
  }

  result.aborted = signal.aborted && (scanAborted || next < pending.length);
  result.left = pending.length - result.created - result.failed;
  return result;
}
