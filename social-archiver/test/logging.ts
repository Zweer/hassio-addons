import { vi } from 'vitest';
import { type Logger, configureLogging, createLogger } from '../src/log.js';

/** A root logger that records plain lines (no colours, fixed clock) for assertions. */
export function memoryLogger(): { log: Logger; lines: string[]; text: () => string } {
  const lines: string[] = [];
  const log = createLogger({
    level: 'debug',
    color: false,
    now: () => new Date('2026-12-23T13:02:11Z'),
    timeZone: 'Europe/Rome',
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
  });
  return { log, lines, text: () => lines.join('\n') };
}

/**
 * Route the process-wide logger into a mock that is called once per WARN line,
 * like the old `vi.spyOn(console, 'warn')`. `mockRestore()` puts the default back.
 */
export function captureWarnings(): ReturnType<typeof vi.fn> & { mockRestore: () => void } {
  const warn = vi.fn();
  configureLogging({
    color: false,
    stdout: (line) => {
      if (/ WARN  /.test(line)) warn(line);
    },
    stderr: () => {},
  });
  const restore = (): void => configureLogging({});
  return Object.assign(warn, { mockRestore: restore });
}
