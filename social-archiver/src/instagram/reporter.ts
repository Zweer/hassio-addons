import type { Logger } from '../log.js';
import {
  INSTAGRAM_LABELS,
  type ProgressLabels,
  type ProgressSnapshot,
  type ProgressTracker,
  formatProgress,
} from './progress.js';

/** Where a snapshot goes besides the log (Home Assistant). */
export interface SnapshotSink {
  publish(snapshot: ProgressSnapshot): Promise<void>;
}

/**
 * Logs the progress (under the source tag, per-account lines under
 * `[<source>/<account>]`) and pushes it to the sink, on a fixed interval and
 * on demand. A failing sink never stops the run.
 */
export class ProgressReporter {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly tracker: ProgressTracker,
    private readonly log: Logger,
    private readonly intervalMs: number,
    private readonly sink?: SnapshotSink,
    private readonly now: () => Date = () => new Date(),
    private readonly labels: ProgressLabels = INSTAGRAM_LABELS,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.report(), this.intervalMs);
  }

  /** Log the progress lines and publish the snapshot. */
  async report(): Promise<void> {
    for (const line of formatProgress(this.tracker.snapshot(), this.now(), undefined, this.labels)) {
      (line.account ? this.log.child(line.account) : this.log).info(line.text);
    }
    await this.publish();
  }

  /** Publish the snapshot without logging (phase changes). */
  async publish(): Promise<void> {
    try {
      await this.sink?.publish(this.tracker.snapshot());
    } catch (err) {
      this.log.warn(`publishing the progress to Home Assistant failed: ${(err as Error).message}`);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.publish();
  }
}
