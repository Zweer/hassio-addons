/**
 * Minimal logger shared by every part of the addon. No dependencies.
 *
 * One line per message, the same layout as `shared/log.sh` in the other addons:
 *
 *   2026-12-23 14:02:11 CET INFO  [instagram/nasa] discovery: start
 *
 * Local time (the container `TZ`), a fixed-width level, then the tag of the
 * part that logs (`instagram`, `instagram/<account>`, `pinterest`, `ha`,
 * `discord`, `migrate`). Levels are coloured with ANSI codes, which the Home
 * Assistant log panel renders; `NO_COLOR` turns colours off. `error` goes to
 * stderr, everything else to stdout.
 */

import { styleText } from 'node:util';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

type Style = Parameters<typeof styleText>[0];

const LEVEL_STYLE: Record<LogLevel, Style> = {
  debug: 'gray',
  info: 'green',
  warn: 'yellow',
  error: ['red', 'bold'],
};

export interface Logger {
  readonly tag: string;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** A logger for a sub-part: `child('nasa')` of `instagram` logs as `[instagram/nasa]`. */
  child(tag: string): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** ANSI colours. Defaults to on unless `NO_COLOR` is set. */
  color?: boolean;
  now?: () => Date;
  /** IANA time zone for the timestamp; defaults to the process zone (`TZ`). */
  timeZone?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/**
 * Parse a level name. Accepts the Home Assistant spelling `warning` as well as
 * `warn`, any case. Unknown or empty values return `undefined`.
 */
export function parseLogLevel(raw: string | undefined): LogLevel | undefined {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'warning') return 'warn';
  return value in ORDER ? (value as LogLevel) : undefined;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `YYYY-MM-DD HH:MM:SS TZ` in the given (or process) time zone. */
export function formatTimestamp(date: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  const zone = get('timeZoneName');
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}${zone ? ` ${zone}` : ''}`;
}

/** `HH:MM` local, plus the date when it is not today: for ETAs in log lines. */
export function formatClock(date: Date, now: Date, timeZone?: string): string {
  const day = (d: Date): string => formatTimestamp(d, timeZone).slice(0, 10);
  const time = formatTimestamp(date, timeZone).slice(11, 16);
  return day(date) === day(now) ? time : `${day(date)} ${time}`;
}

interface Sink {
  level: LogLevel;
  color: boolean;
  now: () => Date;
  timeZone?: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

function makeLogger(sink: Sink, tag: string): Logger {
  const write = (level: LogLevel, message: string): void => {
    if (ORDER[level] < ORDER[sink.level]) return;
    const name = level.toUpperCase().padEnd(5);
    const label = sink.color ? styleText(LEVEL_STYLE[level], name, { validateStream: false }) : name;
    const line = `${formatTimestamp(sink.now(), sink.timeZone)} ${label} [${tag}] ${message}`;
    (level === 'error' ? sink.stderr : sink.stdout)(line);
  };
  return {
    tag,
    debug: (m) => write('debug', m),
    info: (m) => write('info', m),
    warn: (m) => write('warn', m),
    error: (m) => write('error', m),
    child: (sub) => makeLogger(sink, tag ? `${tag}/${sub}` : sub),
  };
}

/**
 * Create the root logger. It has no tag of its own: `root.child('instagram')`
 * logs `[instagram]`, and its `.child('nasa')` logs `[instagram/nasa]`.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  return makeLogger(
    {
      level: options.level ?? 'info',
      color: options.color ?? !process.env.NO_COLOR,
      now: options.now ?? (() => new Date()),
      timeZone: options.timeZone,
      stdout: options.stdout ?? ((line) => process.stdout.write(`${line}\n`)),
      stderr: options.stderr ?? ((line) => process.stderr.write(`${line}\n`)),
    },
    '',
  );
}

/** A logger that drops everything (tests, optional dependencies). */
export const silentLogger: Logger = {
  tag: 'silent',
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

let root: Logger = createLogger();

/** Replace the process-wide root logger (level, colours), once the config is known. */
export function configureLogging(options: LoggerOptions): void {
  root = createLogger(options);
}

/**
 * A logger for `tag` that always writes through the current root, so modules
 * can grab theirs at import time and still honour a later `configureLogging`.
 */
export function getLogger(tag: string): Logger {
  const current = (): Logger => root.child(tag);
  return {
    tag,
    debug: (m) => current().debug(m),
    info: (m) => current().info(m),
    warn: (m) => current().warn(m),
    error: (m) => current().error(m),
    child: (sub) => getLogger(`${tag}/${sub}`),
  };
}
