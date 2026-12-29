import { readFileSync } from 'node:fs';

import { type LogLevel, parseLogLevel } from './log.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export const MIN_TOKEN_LENGTH = 16;

export interface IngestConfig {
  /** Shared secret for `Authorization: Bearer`. */
  token: string;
  /** Folder of the archive on the share (the reader serves it read-only). */
  dataDir: string;
  /** Where the writes go: `<dataDir>/darkroom`. Nothing outside it is ever touched. */
  root: string;
  /** Largest single upload, in bytes (413 above). */
  maxUploadBytes: number;
  /** Cap for the whole `darkroom/` folder, in bytes (507 above). */
  maxTotalBytes: number;
  /** Free space that must stay on the share after an upload, in bytes (507 below). */
  minFreeBytes: number;
  /** Uploads handled at once (429 above). */
  maxConcurrent: number;
  /** `.partial` files older than this are removed. */
  partialMaxAgeMs: number;
  /** Interval of the `.partial` cleanup. */
  cleanupIntervalMs: number;
  port: number;
  logLevel: LogLevel;
}

type Env = Record<string, string | undefined>;
type Options = Record<string, unknown>;

function number(
  raw: unknown,
  fallback: number,
  { min, max }: { min: number; max: number },
  name: string,
): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number between ${min} and ${max} (got ${String(raw)})`);
  }
  return value;
}

/**
 * Reads the Home Assistant options (`/data/options.json`), with environment overrides for
 * local runs and tests (`DARKROOM_INGEST_*`, `DATA_DIR`, `PORT`). Throws on a missing or
 * weak token: the service never starts open.
 */
export function loadConfig(env: Env = process.env, optionsFile = '/data/options.json'): IngestConfig {
  let options: Options = {};
  try {
    options = JSON.parse(readFileSync(optionsFile, 'utf8')) as Options;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const token = env.DARKROOM_INGEST_TOKEN ?? (options.token as string | undefined) ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `the "token" option is required and must be at least ${MIN_TOKEN_LENGTH} characters (use a long random string)`,
    );
  }

  const dataDir = (env.DATA_DIR ?? '/share/social-archiver').replace(/\/+$/, '');
  const pick = (name: string): unknown => env[`DARKROOM_INGEST_${name.toUpperCase()}`] ?? options[name];

  return {
    token,
    dataDir,
    root: `${dataDir}/darkroom`,
    maxUploadBytes: Math.round(
      number(pick('max_upload_mb'), 200, { min: 1, max: 4096 }, 'max_upload_mb') * MIB,
    ),
    maxTotalBytes: Math.round(
      number(pick('max_total_gb'), 10, { min: 1, max: 100_000 }, 'max_total_gb') * GIB,
    ),
    minFreeBytes: Math.round(
      number(pick('min_free_gb'), 2, { min: 0, max: 100_000 }, 'min_free_gb') * GIB,
    ),
    maxConcurrent: number(env.DARKROOM_INGEST_MAX_CONCURRENT, 2, { min: 1, max: 8 }, 'max_concurrent'),
    partialMaxAgeMs: number(env.DARKROOM_INGEST_PARTIAL_MAX_AGE_MS, 3_600_000, { min: 1, max: 86_400_000 }, 'partial max age'),
    cleanupIntervalMs: number(env.DARKROOM_INGEST_CLEANUP_INTERVAL_MS, 600_000, { min: 10, max: 86_400_000 }, 'cleanup interval'),
    port: number(env.PORT, 8080, { min: 0, max: 65_535 }, 'PORT'),
    logLevel: parseLogLevel(env.LOG_LEVEL ?? (options.log_level as string | undefined)) ?? 'info',
  };
}
