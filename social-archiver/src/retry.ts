import type { SourceResult } from './types.js';

export interface RetryPassOptions {
  /** Extra passes over targets that failed in the previous pass (0 = none). */
  passes: number;
  /** Pause (ms) before each extra pass. */
  pauseMs: number;
  /** Delay (ms) between consecutive targets. */
  delayMs: number;
  sleep: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * Run `archive` over every target, then re-run it (after a pause) over the
 * targets whose result carries an `error`, up to `passes` extra times. Returns
 * one result per target, in input order, keeping the latest attempt.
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
      if (result.error !== undefined) failedOnce.add(target);
      latest.set(target, result);
      if (options.delayMs > 0) await options.sleep(options.delayMs);
    }
  };

  await runPass(targets);

  for (let pass = 1; pass <= options.passes; pass += 1) {
    const failed = targets.filter((t) => latest.get(t)?.error !== undefined);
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
    return [r.error === undefined && failedOnce.has(t) ? { ...r, recovered: true } : r];
  });
}
