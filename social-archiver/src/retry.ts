import type { SourceResult } from './types.js';

export interface RetryPassOptions {
  /** Extra passes over targets that failed or left posts unsaved in the previous pass (0 = none). */
  passes: number;
  /** Pause (ms) before each extra pass. */
  pauseMs: number;
  /** Delay (ms) between consecutive targets. */
  delayMs: number;
  sleep: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/** A result needs another pass when the read failed or any post was not saved. */
const needsRetry = (r: SourceResult | undefined): boolean =>
  r !== undefined && (r.error !== undefined || (r.failedItems ?? 0) > 0);

/**
 * Run `archive` over every target, then re-run it (after a pause) over the
 * targets that failed (`error`) or left posts unsaved (`failedItems`), up to
 * `passes` extra times. `archive` must skip already-archived posts, so a retry
 * only redoes the missing ones. Returns one result per target, in input order:
 * the latest attempt, with the counts of earlier attempts folded in.
 */
export async function runWithRetryPasses(
  targets: string[],
  archive: (target: string) => Promise<SourceResult>,
  options: RetryPassOptions,
): Promise<SourceResult[]> {
  const latest = new Map<string, SourceResult>();
  const failedOnce = new Set<string>();

  const runPass = async (pending: string[]): Promise<void> => {
    for (const target of pending) {
      const result = await archive(target);
      if (needsRetry(result)) failedOnce.add(target);
      const prev = latest.get(target);
      latest.set(
        target,
        prev
          ? {
              ...result,
              bootstrap: prev.bootstrap,
              newItems: prev.newItems + result.newItems,
              newMediaFiles: prev.newMediaFiles + result.newMediaFiles,
              previews: [...result.previews, ...prev.previews],
            }
          : result,
      );
      if (options.delayMs > 0) await options.sleep(options.delayMs);
    }
  };

  await runPass(targets);

  for (let pass = 1; pass <= options.passes; pass += 1) {
    const failed = targets.filter((t) => needsRetry(latest.get(t)));
    if (failed.length === 0) break;
    options.log?.(
      `${failed.length} target(s) failed — retry pass ${pass}/${options.passes} in ${options.pauseMs}ms`,
    );
    if (options.pauseMs > 0) await options.sleep(options.pauseMs);
    await runPass(failed);
  }

  return targets.flatMap((t) => {
    const r = latest.get(t);
    if (!r) return [];
    return [!needsRetry(r) && failedOnce.has(t) ? { ...r, recovered: true } : r];
  });
}
