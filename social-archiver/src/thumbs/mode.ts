/** `mode: thumbs`: the backfill run, with its lock, stop time and summary. */

import type { Config } from '../config.js';
import { getLogger } from '../log.js';
import { formatDuration } from '../instagram/progress.js';
import { type BackfillResult, runBackfill } from './backfill.js';
import { LockHeldError, acquireLock } from './lock.js';
import { nextStopTime } from './stop.js';

const log = getLogger('thumbs');

export interface ThumbsModeDeps {
  now?: () => number;
}

/** Run the backfill. Resolves to the process exit code (0 = finished or stopped on time). */
export async function runThumbsMode(
  config: Config,
  signal: AbortSignal,
  deps: ThumbsModeDeps = {},
): Promise<{ code: number; result?: BackfillResult }> {
  if (!config.thumbnails.enabled) {
    log.error('mode is "thumbs" but thumbnails.enabled is off: turn it on or set mode to "archive"');
    return { code: 1 };
  }
  const now = deps.now ?? Date.now;

  let lock;
  try {
    lock = await acquireLock(config.outputDir, { owner: 'thumbs', now });
  } catch (err) {
    if (err instanceof LockHeldError) {
      log.error(err.message);
      return { code: 1 };
    }
    throw err;
  }

  const controller = new AbortController();
  const onParent = (): void => controller.abort();
  if (signal.aborted) controller.abort();
  signal.addEventListener('abort', onParent, { once: true });
  let stopTimer: NodeJS.Timeout | undefined;
  let stopReason = '';
  if (config.thumbnails.stopAt) {
    const at = nextStopTime(new Date(now()), config.thumbnails.stopAt);
    log.info(`stop time ${config.thumbnails.stopAt}: the run ends by itself at ${at.toISOString()} at the latest`);
    stopTimer = setTimeout(() => {
      stopReason = ` at the stop time ${config.thumbnails.stopAt}`;
      controller.abort();
    }, at.getTime() - now());
    stopTimer.unref();
  }

  const started = now();
  try {
    const result = await runBackfill({
      outputDir: config.outputDir,
      concurrency: config.thumbnails.concurrency,
      signal: controller.signal,
      progressIntervalMs: config.progressIntervalSeconds * 1000,
      now,
    });
    const line =
      `── summary: ${result.aborted ? `stopped${stopReason}` : 'done'} in ${formatDuration(now() - started)}: ` +
      `${result.created} thumbnail(s) created, ${result.failed} failed, ${result.left} left, ` +
      `${result.alreadyDone} already done${result.knownFailures ? `, ${result.knownFailures} skipped (earlier failure)` : ''} ──`;
    if (result.failed > 0) log.warn(line);
    else log.info(line);
    if (result.aborted) log.info('the next run continues where this one stopped');
    return { code: 0, result };
  } catch (err) {
    log.error(`backfill failed: ${(err as Error).message}`);
    return { code: 1 };
  } finally {
    if (stopTimer) clearTimeout(stopTimer);
    signal.removeEventListener('abort', onParent);
    await lock.release();
  }
}
