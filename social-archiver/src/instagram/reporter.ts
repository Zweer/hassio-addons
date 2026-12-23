import { type ProgressSnapshot, type ProgressTracker, formatProgress } from './progress.js';

/** Where a snapshot goes besides the log (Home Assistant). */
export interface SnapshotSink {
  publish(snapshot: ProgressSnapshot): Promise<void>;
}

/**
 * Logs the progress, and pushes it to the sink, on a fixed interval and once
 * more when stopped. A failing sink never stops the run.
 */
export class ProgressReporter {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly tracker: ProgressTracker,
    private readonly log: (message: string) => void,
    private readonly intervalMs: number,
    private readonly sink?: SnapshotSink,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.report(), this.intervalMs);
    void this.report();
  }

  /** Report now (also called on phase changes). */
  async report(): Promise<void> {
    const snapshot = this.tracker.snapshot();
    for (const line of formatProgress(snapshot)) this.log(line);
    try {
      await this.sink?.publish(snapshot);
    } catch (err) {
      this.log(`[ha] publishing the progress failed: ${(err as Error).message}`);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.report();
  }
}
