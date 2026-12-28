/**
 * Runtime configuration for the multi-source archiver, read from environment
 * variables that `run.sh` populates from either the Hassio `options.json` or a
 * local `.env`. Uses the `SA_` (social-archiver) prefix throughout.
 */

import { readFileSync } from 'node:fs';
import { getLogger, type LogLevel, parseLogLevel } from './log.js';
import { normalizeShopUrl, shopKey } from './shopify/shop.js';
import { STOP_AT_PATTERN } from './thumbs/stop.js';

const log = getLogger('config');

/** What to do with the folders written by the old StoryNavigation source. */
export type MigrateMode = 'off' | 'dry-run' | 'delete';

/** Instagram source (Pixnoy): the accounts and how hard to push the site. */
export interface InstagramConfig {
  accounts: string[];
  /**
   * Archive the whole history (`true`) or only the latest posts, the first
   * feed page (`false`, the default).
   */
  fullHistory: boolean;
  /** Parallel Byparr browser loads for post pages (each takes 12-17 s and 1-1.5 GB). */
  concurrency: number;
  /** Pause (ms) a download worker takes after every post. */
  postDelayMs: number;
  /** Byparr renders post pages without images, media and fonts (`blockMedia`). */
  blockMedia: boolean;
  /** Pause (ms) between feed pages; unset → the client default (2.5-4 s). */
  pageDelayMs?: number;
  /** Delete (or list) legacy StoryNavigation folders once an account is complete. */
  migrate: MigrateMode;
}

/** Pinterest source: seed queries + traversal controls. */
export interface PinterestConfig {
  /** Seed search queries (the `depth=1` set). */
  queries: string[];
  /**
   * Number of levels to include (1-based). 1 → only the seed queries; 2 →
   * seeds + one level of related; etc. 0 is an ERROR (fail fast at startup).
   */
  depth: number;
  /** Max pins to archive per query. */
  maxImages: number;
  /** Hard cap on the total number of queries visited in a run (required). */
  maxQueries: number;
}

/** Shopify source: the shops whose product images are archived. */
export interface ShopifyConfig {
  /** Shop origins, e.g. `https://www.zuiki.it` (deduplicated by host name). */
  shops: string[];
  /** Parallel products downloaded from the CDN (images of one product are sequential). */
  concurrency: number;
  /** Pause (ms) between two pages of a shop's catalog. */
  pageDelayMs: number;
}

/** What the addon does when started: archive the sources, or build the missing thumbnails. */
export type RunMode = 'archive' | 'thumbs';

/** Thumbnails (webp, 600 px) of the archived images. */
export interface ThumbnailsConfig {
  /** Create a thumbnail for every image saved (and allow `mode: thumbs`). */
  enabled: boolean;
  /** Parallel jobs of the backfill (1 or 2). */
  concurrency: number;
  /** After the archiving pass, keep building missing thumbnails until `stopAt`. */
  backfillAfterArchive: boolean;
  /** `HH:MM` local time at which the backfill stops by itself. */
  stopAt?: string;
}

/** Every source the archiver knows, in run order. */
export const ALL_SOURCES = ['instagram', 'pinterest', 'shopify'] as const;
export type SourceName = (typeof ALL_SOURCES)[number];

export interface Config {
  /** Sources enabled for this run (default: all). */
  sources: SourceName[];
  instagram: InstagramConfig;
  pinterest: PinterestConfig;
  shopify: ShopifyConfig;
  mode: RunMode;
  thumbnails: ThumbnailsConfig;
  /** Optional Discord webhook for summaries. */
  discordWebhookUrl?: string;
  /** Delay between requests/downloads, to be gentle on the source (ms). */
  requestDelayMs: number;
  /** Send a Discord message even when nothing new was found. */
  notifyEmpty: boolean;
  /** Root output directory for the archive. */
  outputDir: string;
  /** Max bytes for a single media download (undefined → client default). */
  maxDownloadBytes?: number;
  /**
   * Byparr (FlareSolverr-compatible) base URL used to clear Cloudflare
   * challenges (Pixnoy post pages + Pinterest, and shops behind Cloudflare).
   * Required for Instagram; optional for Shopify (only a shop that challenges needs it).
   */
  byparrUrl?: string;
  /**
   * Max time (ms) Byparr may spend on a single solve, sent as `maxTimeout`.
   * Optional, no default — unset preserves client defaults. Raise it for a slow
   * cold-start solve (the stealth browser can take 2-3 min under load).
   */
  byparrTimeoutMs?: number;
  /** Minimum level written to the log (`SA_LOG_LEVEL`, default `info`). */
  logLevel: LogLevel;
  /** Seconds between progress log lines and Home Assistant updates. */
  progressIntervalSeconds: number;
  /**
   * Manual MQTT broker for the Home Assistant sensors (local runs). On Home
   * Assistant the Supervisor provides the broker and this stays unset.
   */
  mqtt?: { url: string; username?: string; password?: string };
}

/** Thrown when the config is invalid; the orchestrator fails fast on this. */
export class ConfigError extends Error {}

/**
 * Parse a list that may arrive as a JSON array string (Hassio) or CSV (local
 * .env). Trims and drops blanks.
 */
function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      // fall through to CSV parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse a list file (one entry per line). Strips from the first `#` comment
 * marker, trims, and drops blank lines — same discipline as `run.sh`'s local
 * `.env` reader and instagram-archiver's accounts file.
 */
function parseListFile(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.split('#')[0].trim())
    .filter(Boolean);
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function parseInt10(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Resolve a list from an optional file env var (wins when set, readable and
 * non-empty) falling back to an inline env var. Mirrors instagram-archiver's
 * IA_ACCOUNTS_FILE behaviour.
 */
function resolveList(
  env: NodeJS.ProcessEnv,
  fileVar: string,
  inlineVar: string,
): string[] {
  const filePath = env[fileVar]?.trim();
  if (filePath) {
    try {
      const fromFile = parseListFile(readFileSync(filePath, 'utf8'));
      if (fromFile.length > 0) return fromFile;
      log.warn(
        `${fileVar} (${filePath}) had no usable entries — falling back to ${inlineVar}.`,
      );
    } catch (err) {
      log.warn(
        `Could not read ${fileVar} (${filePath}): ${err instanceof Error ? err.message : String(err)} — falling back to ${inlineVar}.`,
      );
    }
  }
  return parseList(env[inlineVar]);
}

/**
 * Parse the configured shop addresses: normalized to their origin, one entry
 * per shop (the first spelling wins). An invalid address fails fast.
 */
function parseShops(entries: string[]): string[] {
  const shops = new Map<string, string>();
  for (const entry of entries) {
    let origin: string;
    try {
      origin = normalizeShopUrl(entry);
    } catch (err) {
      throw new ConfigError(`SA_SHOPIFY_SHOPS: ${(err as Error).message}.`);
    }
    const key = shopKey(origin);
    if (!shops.has(key)) shops.set(key, origin);
  }
  return [...shops.values()];
}

const VALID_SOURCES = ALL_SOURCES.join(', ');

/**
 * Parse `SA_SOURCES`: a comma-separated list of source names. Unset or empty
 * means all sources. Unknown names fail fast.
 */
function parseSources(raw: string | undefined): SourceName[] {
  const names = (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (names.length === 0) return [...ALL_SOURCES];
  const unknown = names.filter((n) => !(ALL_SOURCES as readonly string[]).includes(n));
  if (unknown.length > 0) {
    throw new ConfigError(
      `SA_SOURCES contains unknown source(s): ${unknown.join(', ')}. Valid values: ${VALID_SOURCES} (comma-separated; empty = all).`,
    );
  }
  return ALL_SOURCES.filter((s) => names.includes(s));
}

/**
 * Apply CLI flags on top of the env-derived sources (flags win).
 *
 * - `--instagram` / `--pinterest` select ONLY the named source(s), replacing
 *   the `SA_SOURCES` list.
 * - `--no-instagram` / `--no-pinterest` then remove a source from the result.
 *
 * Fails when a flag is unknown or no source is left enabled.
 */
export function applySourceFlags(sources: SourceName[], argv: string[]): SourceName[] {
  const only = new Set<SourceName>();
  const excluded = new Set<SourceName>();
  for (const arg of argv) {
    const m = /^--(no-)?(\w+)$/.exec(arg);
    const name = m?.[2] as SourceName | undefined;
    if (!m || !name || !ALL_SOURCES.includes(name)) {
      throw new ConfigError(
        `Unknown argument "${arg}". Valid flags: ${ALL_SOURCES.map((s) => `--${s}, --no-${s}`).join(', ')}.`,
      );
    }
    (m[1] ? excluded : only).add(name);
  }
  const base = only.size > 0 ? ALL_SOURCES.filter((s) => only.has(s)) : sources;
  const result = base.filter((s) => !excluded.has(s));
  if (result.length === 0) {
    throw new ConfigError(
      `No source enabled (SA_SOURCES and CLI flags leave nothing to run). Valid sources: ${VALID_SOURCES}.`,
    );
  }
  return result;
}

function parseLevel(raw: string | undefined): LogLevel {
  if (raw === undefined || raw.trim() === '') return 'info';
  const level = parseLogLevel(raw);
  if (!level) {
    throw new ConfigError(
      `SA_LOG_LEVEL must be one of debug, info, warning, error (got "${raw}").`,
    );
  }
  return level;
}

function parseMode(raw: string | undefined): RunMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return 'archive';
  if (value !== 'archive' && value !== 'thumbs') {
    throw new ConfigError(`SA_MODE must be archive or thumbs (got "${raw}").`);
  }
  return value;
}

function parseThumbnails(env: NodeJS.ProcessEnv): ThumbnailsConfig {
  const thumbnails: ThumbnailsConfig = {
    enabled: parseBool(env.SA_THUMBNAILS_ENABLED, true),
    concurrency: Math.min(2, Math.max(1, parseInt10(env.SA_THUMBNAILS_CONCURRENCY, 1))),
    backfillAfterArchive: parseBool(env.SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE, false),
  };
  const stopAt = env.SA_THUMBNAILS_STOP_AT?.trim();
  if (stopAt) {
    if (!STOP_AT_PATTERN.test(stopAt)) {
      throw new ConfigError(`SA_THUMBNAILS_STOP_AT must be HH:MM, 24 hours (got "${stopAt}").`);
    }
    thumbnails.stopAt = stopAt;
  }
  return thumbnails;
}

const MIGRATE_MODES: readonly MigrateMode[] = ['off', 'dry-run', 'delete'];

function parseMigrate(raw: string | undefined): MigrateMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return 'off';
  if (!(MIGRATE_MODES as readonly string[]).includes(value)) {
    throw new ConfigError(
      `SA_INSTAGRAM_MIGRATE must be one of ${MIGRATE_MODES.join(', ')} (got "${raw}").`,
    );
  }
  return value as MigrateMode;
}

/**
 * Pull the migration flags out of argv: `--migrate-legacy` (delete) and
 * `--dry-run` (list only; alone it implies `--migrate-legacy`). Returns the
 * mode they ask for (undefined → none given) and the remaining arguments.
 */
export function extractMigrateFlags(argv: string[]): {
  migrate: MigrateMode | undefined;
  rest: string[];
} {
  const rest = argv.filter((a) => a !== '--migrate-legacy' && a !== '--dry-run');
  const dryRun = argv.includes('--dry-run');
  const migrate = dryRun ? 'dry-run' : argv.includes('--migrate-legacy') ? 'delete' : undefined;
  return { migrate, rest };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): Config {
  const flags = extractMigrateFlags(argv);
  argv = flags.rest;
  const accounts = resolveList(env, 'SA_INSTAGRAM_ACCOUNTS_FILE', 'SA_INSTAGRAM_ACCOUNTS');
  const queries = resolveList(env, 'SA_PINTEREST_QUERIES_FILE', 'SA_PINTEREST_QUERIES');

  const shops = parseShops(resolveList(env, 'SA_SHOPIFY_SHOPS_FILE', 'SA_SHOPIFY_SHOPS'));

  const depth = parseInt10(env.SA_PINTEREST_DEPTH, 1);
  // depth=0 is NOT "unlimited" — it is a configuration error. Fail fast.
  if (depth === 0) {
    throw new ConfigError(
      'SA_PINTEREST_DEPTH=0 is invalid. Use 1 for seed queries only, 2 to follow related once, etc. (0 does NOT mean unlimited).',
    );
  }
  if (depth < 0) {
    throw new ConfigError(`SA_PINTEREST_DEPTH must be >= 1 (got ${depth}).`);
  }

  // max_queries is the required hard safety cap on total queries visited.
  const rawMaxQueries = env.SA_PINTEREST_MAX_QUERIES?.trim();
  if (queries.length > 0 && (rawMaxQueries === undefined || rawMaxQueries === '')) {
    throw new ConfigError(
      'SA_PINTEREST_MAX_QUERIES is required when Pinterest queries are configured (hard cap on total queries visited per run).',
    );
  }
  const maxQueries = parseInt10(rawMaxQueries, 0);
  if (queries.length > 0 && maxQueries < 1) {
    throw new ConfigError(`SA_PINTEREST_MAX_QUERIES must be >= 1 (got ${maxQueries}).`);
  }

  const config: Config = {
    sources: applySourceFlags(parseSources(env.SA_SOURCES), argv),
    instagram: {
      accounts,
      fullHistory: parseBool(env.SA_INSTAGRAM_FULL_HISTORY, false),
      concurrency: Math.max(1, parseInt10(env.SA_INSTAGRAM_CONCURRENCY, 4)),
      postDelayMs: Math.max(0, parseInt10(env.SA_INSTAGRAM_POST_DELAY_MS, 2000)),
      blockMedia: parseBool(env.SA_INSTAGRAM_BLOCK_MEDIA, true),
      migrate: flags.migrate ?? parseMigrate(env.SA_INSTAGRAM_MIGRATE),
    },
    pinterest: {
      queries,
      depth,
      maxImages: parseInt10(env.SA_PINTEREST_MAX_IMAGES, 50),
      maxQueries,
    },
    shopify: {
      shops,
      concurrency: Math.max(1, parseInt10(env.SA_SHOPIFY_CONCURRENCY, 4)),
      pageDelayMs: Math.max(0, parseInt10(env.SA_SHOPIFY_PAGE_DELAY_MS, 3000)),
    },
    mode: parseMode(env.SA_MODE),
    thumbnails: parseThumbnails(env),
    requestDelayMs: parseInt10(env.SA_REQUEST_DELAY_MS, 1500),
    notifyEmpty: parseBool(env.SA_NOTIFY_EMPTY, false),
    outputDir: (env.SA_OUTPUT_DIR ?? '/share/social-archiver').trim(),
    logLevel: parseLevel(env.SA_LOG_LEVEL),
    progressIntervalSeconds: Math.max(5, parseInt10(env.SA_PROGRESS_INTERVAL_SECONDS, 60)),
  };

  const webhook = env.SA_DISCORD_WEBHOOK_URL?.trim();
  if (webhook) config.discordWebhookUrl = webhook;

  const maxMb = env.SA_MAX_DOWNLOAD_MB?.trim();
  if (maxMb) {
    const n = Number.parseInt(maxMb, 10);
    if (Number.isFinite(n) && n > 0) config.maxDownloadBytes = n * 1024 * 1024;
  }

  const byparr = env.SA_BYPARR_URL?.trim();
  if (byparr) config.byparrUrl = byparr;

  const pageDelay = parseInt10(env.SA_INSTAGRAM_PAGE_DELAY_MS, 0);
  if (pageDelay > 0) config.instagram.pageDelayMs = pageDelay;

  const mqttUrl = env.SA_MQTT_URL?.trim();
  if (mqttUrl) {
    config.mqtt = { url: mqttUrl };
    if (env.SA_MQTT_USERNAME) config.mqtt.username = env.SA_MQTT_USERNAME;
    if (env.SA_MQTT_PASSWORD) config.mqtt.password = env.SA_MQTT_PASSWORD;
  }

  // Post pages are only reachable through a Byparr browser load.
  if (
    config.mode === 'archive' &&
    config.sources.includes('instagram') &&
    accounts.length > 0 &&
    config.byparrUrl === undefined
  ) {
    throw new ConfigError(
      'SA_BYPARR_URL is required for Instagram: Pixnoy post pages can only be loaded through Byparr.',
    );
  }

  const byparrTimeout = env.SA_BYPARR_TIMEOUT_MS?.trim();
  if (byparrTimeout) {
    const n = Number.parseInt(byparrTimeout, 10);
    if (Number.isFinite(n) && n > 0) config.byparrTimeoutMs = n;
  }

  return config;
}
