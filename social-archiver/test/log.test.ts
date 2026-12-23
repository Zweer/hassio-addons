import { describe, expect, it } from 'vitest';
import {
  configureLogging,
  createLogger,
  formatClock,
  formatTimestamp,
  getLogger,
  parseLogLevel,
} from '../src/log.js';

const NOW = new Date('2026-12-23T13:02:11Z');

function capture(options: Parameters<typeof createLogger>[0] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const log = createLogger({
    color: false,
    now: () => NOW,
    timeZone: 'Europe/Rome',
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    ...options,
  });
  return { log, out, err };
}

describe('log format', () => {
  it('writes "YYYY-MM-DD HH:MM:SS TZ LEVEL [tag] msg" in local time', () => {
    const { log, out } = capture();

    log.child('instagram').info('discovery: start');

    expect(out).toEqual(['2026-12-23 14:02:11 CET INFO  [instagram] discovery: start']);
  });

  it('nests tags for children', () => {
    const { log, out } = capture();

    log.child('instagram').child('nasa').warn('rate limited');

    expect(out).toEqual(['2026-12-23 14:02:11 CET WARN  [instagram/nasa] rate limited']);
  });

  it('pads every level to the same width and sends errors to stderr', () => {
    const { log, out, err } = capture({ level: 'debug' });
    const ig = log.child('ig');

    ig.debug('d');
    ig.info('i');
    ig.warn('w');
    ig.error('e');

    expect(out.map((l) => l.slice(24, 30))).toEqual(['DEBUG ', 'INFO  ', 'WARN  ']);
    expect(err).toEqual(['2026-12-23 14:02:11 CET ERROR [ig] e']);
  });

  it('drops lines under the threshold', () => {
    const { log, out, err } = capture({ level: 'warn' });
    const ig = log.child('ig');

    ig.debug('d');
    ig.info('i');
    ig.warn('w');
    ig.error('e');

    expect(out).toHaveLength(1);
    expect(err).toHaveLength(1);
  });

  it('colours the level with ANSI codes, and not when colours are off', () => {
    const colored = capture({ color: true });
    colored.log.child('ig').info('x');
    colored.log.child('ig').error('y');

    expect(colored.out[0]).toContain('\u001b[32mINFO \u001b[39m');
    expect(colored.err[0]).toContain('\u001b[31m');
    expect(colored.out[0]).toMatch(/\[ig\] x$/);

    const plain = capture({ color: false });
    plain.log.child('ig').info('x');
    expect(plain.out[0]).not.toContain('\u001b[');
  });

  it('turns colours off with NO_COLOR by default', () => {
    const previous = process.env.NO_COLOR;
    process.env.NO_COLOR = '1';
    try {
      const out: string[] = [];
      createLogger({ now: () => NOW, stdout: (l) => out.push(l) }).child('ig').info('x');
      expect(out[0]).not.toContain('\u001b[');
    } finally {
      if (previous === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previous;
    }
  });
});

describe('parseLogLevel', () => {
  it.each([
    ['debug', 'debug'],
    ['INFO', 'info'],
    ['warning', 'warn'],
    ['warn', 'warn'],
    [' error ', 'error'],
  ])('reads %s', (raw, level) => {
    expect(parseLogLevel(raw)).toBe(level);
  });

  it('returns undefined for unknown or empty values', () => {
    expect(parseLogLevel('verbose')).toBeUndefined();
    expect(parseLogLevel('')).toBeUndefined();
    expect(parseLogLevel(undefined)).toBeUndefined();
  });
});

describe('time helpers', () => {
  it('formats timestamps in a given zone, summer time included', () => {
    expect(formatTimestamp(NOW, 'UTC')).toBe('2026-12-23 13:02:11 UTC');
    expect(formatTimestamp(new Date('2026-07-01T10:00:00Z'), 'Europe/Rome')).toBe(
      '2026-07-01 12:00:00 CEST',
    );
  });

  it('formats an ETA clock with the date only when it is not today', () => {
    expect(formatClock(new Date('2026-12-23T15:30:00Z'), NOW, 'Europe/Rome')).toBe('16:30');
    expect(formatClock(new Date('2026-12-24T08:00:00Z'), NOW, 'Europe/Rome')).toBe(
      '2026-12-24 09:00',
    );
  });
});

describe('getLogger', () => {
  it('follows a later configureLogging (level and sink)', () => {
    const log = getLogger('pinterest').child('red dress');
    const out: string[] = [];
    configureLogging({ color: false, level: 'debug', stdout: (l) => out.push(l), now: () => NOW });
    try {
      log.debug('page 1');
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/DEBUG \[pinterest\/red dress\] page 1$/);
    } finally {
      configureLogging({});
    }
  });
});
