import { ConfigError, type Config, loadConfig } from './config.js';
import { configureLogging, formatClock, getLogger } from './log.js';
import { DiscordNotifier, type RunNotes } from './notify.js';
import { join } from 'node:path';
import { type BacklogOutcome, DEFAULT_BACKLOG_OPTIONS, runBacklog } from './instagram/backlog.js';
import { HaPublisher, resolveMqtt } from './instagram/ha.js';
import { migrateAccounts } from './instagram/migrate.js';
import { ProgressTracker, formatDuration } from './instagram/progress.js';
import { PixnoyProvider } from './instagram/provider.js';
import { ProgressReporter } from './instagram/reporter.js';
import { StateStore } from './instagram/state.js';
import { PinterestProvider } from './providers/pinterest.js';
import { runShopifySource } from './shopify/entry.js';
import { applyArchiveUmask } from './permissions.js';
import { Storage } from './storage.js';
import { LockHeldError, acquireLock } from './thumbs/lock.js';
import { runBackfillAfterArchive, runThumbsMode } from './thumbs/mode.js';
import { Thumbnailer } from './thumbs/thumbnailer.js';
import type { SourceResult } from './types.js';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Shared provider wiring (download cap + Byparr) built from the config. */
function providerOptions(config: Config): {
  maxDownloadBytes?: number;
  byparrUrl?: string;
  byparrTimeoutMs?: number;
} {
  const opts: { maxDownloadBytes?: number; byparrUrl?: string; byparrTimeoutMs?: number } = {};
  if (config.maxDownloadBytes !== undefined) opts.maxDownloadBytes = config.maxDownloadBytes;
  if (config.byparrUrl !== undefined) opts.byparrUrl = config.byparrUrl;
  if (config.byparrTimeoutMs !== undefined) opts.byparrTimeoutMs = config.byparrTimeoutMs;
  return opts;
}

// ─── Instagram ───────────────────────────────────────────────────────────────

const igLog = getLogger('instagram');
const haLog = getLogger('ha');
const runLog = getLogger('run');

/** Rough wall time per post before this run measured one (a Byparr load plus the pause). */
const FIRST_GUESS_MS_PER_POST = 16_000;

async function runInstagram(
  config: Config,
  storage: Storage,
  results: SourceResult[],
  signal: AbortSignal,
  notifier: DiscordNotifier | undefined,
): Promise<RunNotes> {
  const accounts = config.instagram.accounts;
  if (accounts.length === 0) {
    igLog.info('no accounts configured, skipping');
    return {};
  }
  if (config.byparrUrl === undefined) throw new Error('SA_BYPARR_URL is required for Instagram');
  igLog.info(
    `start: ${accounts.length} account(s) through Pixnoy, ` +
      `${config.instagram.fullHistory ? 'full history' : 'latest posts only'}, ` +
      `${config.instagram.concurrency} worker(s), ` +
      `Byparr ${config.byparrUrl}${config.instagram.blockMedia ? ' (block media)' : ''}`,
  );

  const state = new StateStore(join(config.outputDir, '.social-archiver', 'instagram'));
  await state.load();
  const progress = new ProgressTracker({ now: Date.now });

  let publisher: HaPublisher | undefined;
  const mqtt = await resolveMqtt(config.mqtt);
  if (mqtt.credentials) {
    try {
      publisher = await HaPublisher.connect(mqtt.credentials, accounts, state.haAccounts, haLog);
      state.haAccounts = accounts;
      await state.save();
    } catch (err) {
      haLog.warn(`could not connect to MQTT, continuing without sensors: ${(err as Error).message}`);
    }
  } else {
    haLog.info(`no Home Assistant sensors: ${mqtt.reason}`);
  }
  const reporter = new ProgressReporter(
    progress,
    igLog,
    config.progressIntervalSeconds * 1000,
    publisher,
  );
  reporter.start();

  const notes: RunNotes = {};
  try {
    const provider = new PixnoyProvider({
      byparrUrl: config.byparrUrl,
      ...(config.byparrTimeoutMs !== undefined ? { byparrTimeoutMs: config.byparrTimeoutMs } : {}),
      ...(config.instagram.pageDelayMs !== undefined
        ? { pageDelayMs: config.instagram.pageDelayMs }
        : {}),
      ...(config.maxDownloadBytes !== undefined ? { maxDownloadBytes: config.maxDownloadBytes } : {}),
      blockMedia: config.instagram.blockMedia,
    });
    const msPerPost =
      state.lastMsPerPost ??
      (FIRST_GUESS_MS_PER_POST + config.instagram.postDelayMs) / config.instagram.concurrency;
    await reporter.publish();
    const outcome = await runBacklog(accounts, {
      source: provider,
      storage,
      state,
      progress,
      options: {
        ...DEFAULT_BACKLOG_OPTIONS,
        fullHistory: config.instagram.fullHistory,
        concurrency: config.instagram.concurrency,
        postDelayMs: config.instagram.postDelayMs,
      },
      sleep,
      now: Date.now,
      log: igLog,
      signal,
      onDiscoveryDone: async (summary) => {
        const etaMs = summary.toDownload * msPerPost;
        igLog.info(
          `discovery finished: ${summary.toDownload} post(s) to download, first estimate ` +
            `~${formatDuration(etaMs)} (${formatClock(new Date(Date.now() + etaMs), new Date())})` +
            `${summary.failedAccounts.length ? `, ${summary.failedAccounts.length} account(s) skipped` : ''}`,
        );
        await reporter.publish();
        if (!notifier) return;
        try {
          await notifier.sendDiscovery(
            {
              ...summary,
              accounts: accounts.length,
              etaMs,
              etaAt: formatClock(new Date(Date.now() + etaMs), new Date()),
            },
            config.notifyEmpty,
          );
        } catch (err) {
          getLogger('discord').warn(`discovery message failed: ${(err as Error).message}`);
        }
      },
    });
    results.push(...outcome.accounts);
    if (outcome.stopReason) notes.stopReason = outcome.stopReason;
    if (outcome.left > 0) notes.left = outcome.left;
    if (outcome.aborted) notes.stopped = true;

    if (config.instagram.migrate !== 'off' && !config.instagram.fullHistory) {
      getLogger('migrate').warn(
        `migrate_legacy=${config.instagram.migrate} ignored: it needs full_history (the whole history has to be archived first)`,
      );
    } else if (config.instagram.migrate !== 'off' && !outcome.aborted) {
      progress.setPhase('migrating');
      await reporter.publish();
      await migrateAccounts(accounts, {
        storage,
        state,
        mode: config.instagram.migrate,
        log: getLogger('migrate'),
      });
    }

    const phase = outcome.aborted
      ? 'stopped'
      : outcome.stopReason || outcome.failedAccounts.length > 0
        ? 'error'
        : 'done';
    progress.setPhase(phase);
    logSummary(outcome, accounts, state, config.instagram.fullHistory);
  } catch (err) {
    progress.setPhase('error');
    progress.setStopReason((err as Error).message);
    throw err;
  } finally {
    await reporter.stop();
    await publisher?.close();
  }
  return notes;
}

/** The end-of-run summary and what the next runs will do. */
function logSummary(
  outcome: BacklogOutcome,
  accounts: string[],
  state: StateStore,
  fullHistory: boolean,
): void {
  const saved = outcome.accounts.reduce((sum, r) => sum + r.newItems, 0);
  const files = outcome.accounts.reduce((sum, r) => sum + r.newMediaFiles, 0);
  const given = outcome.accounts.reduce((sum, r) => sum + (r.failedItems ?? 0), 0);
  const parts = [`${saved} post(s) saved (${files} file(s))`];
  if (given > 0) parts.push(`${given} not saved`);
  if (outcome.failedAccounts.length > 0) {
    parts.push(`${outcome.failedAccounts.length} account(s) skipped: ${outcome.failedAccounts.join(', ')}`);
  }
  const how = outcome.aborted ? 'stopped' : outcome.stopReason ? 'cut short' : 'done';
  const line = `── summary: run ${how}, ${parts.join(', ')} ──`;
  if (outcome.stopReason || outcome.failedAccounts.length > 0) igLog.warn(line);
  else igLog.info(line);

  if (!fullHistory) {
    igLog.info('latest posts only: set full_history to archive the whole history');
    return;
  }
  const monitoring = accounts.filter((u) => state.account(u).backlogComplete);
  const backlog = accounts.filter(
    (u) => !state.account(u).backlogComplete && !outcome.failedAccounts.includes(u),
  );
  if (monitoring.length > 0) {
    igLog.info(`monitoring: next runs read only the newest pages of ${monitoring.join(', ')}`);
  }
  if (backlog.length > 0) {
    igLog.info(`backlog: next run continues the history of ${backlog.join(', ')}`);
  }
}

// ─── Pinterest ─────────────────────────────────────────────────────────────

const pinLog = getLogger('pinterest');

/** One queued query in the BFS traversal. */
interface QueryNode {
  query: string;
  /** 1-based depth level (1 = seed). */
  level: number;
  /** 'seed' or the parent query text this was discovered from. */
  from: 'seed' | string;
}

async function archiveQuery(
  provider: PinterestProvider,
  storage: Storage,
  node: QueryNode,
  maxImages: number,
): Promise<{ result: SourceResult; related: string[] }> {
  const result: SourceResult = {
    source: provider.name,
    target: node.query,
    bootstrap: false,
    newItems: 0,
    newMediaFiles: 0,
    previews: [],
    failedItems: 0,
  };

  let collection;
  try {
    collection = await provider.fetch(node.query);
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    pinLog.child(node.query).error(`fetch failed: ${result.error}`);
    return { result, related: [] };
  }

  // Record provenance + related searches for EVERY visited query, any depth.
  const related = collection.related ?? [];
  await storage.writeQueryMeta({ query: node.query, level: node.level, from: node.from });
  await storage.writeRelatedSearches(node.query, related);

  let saved = 0;
  for (const item of collection.items) {
    if (saved >= maxImages) break;
    // In-memory per-run dedup: the first query to see a pin keeps it.
    if (!storage.claimPin(item.id)) continue;
    // Cross-run dedup: a pin already archived under ANY query is not downloaded
    // again; a pin owned by a different query is only noted there (also_seen_in).
    const owner = storage.findArchivedPin(item.id);
    if (owner !== undefined) {
      if (owner !== storage.queryKey(node.query)) {
        await storage.noteAlsoSeen(owner, item.id, node.query);
      }
      saved++;
      continue;
    }
    try {
      const out = await storage.saveQueryItem(node.query, item);
      result.newItems++;
      result.newMediaFiles += out.mediaCount;
      if (out.preview) result.previews.push(out.preview);
      saved++;
      pinLog.child(node.query).debug(`saved ${item.id} (${out.mediaCount} files)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pinLog.child(node.query).warn(`failed to save ${item.id}: ${msg}`);
      result.failedItems = (result.failedItems ?? 0) + 1;
    }
  }

  pinLog
    .child(node.query)
    .info(`${result.newItems} new pin(s), ${related.length} related search(es)`);
  return { result, related };
}

async function runPinterest(
  config: Config,
  storage: Storage,
  results: SourceResult[],
): Promise<void> {
  const { queries, depth, maxImages, maxQueries } = config.pinterest;
  if (queries.length === 0) {
    pinLog.info('no queries configured, skipping');
    return;
  }
  pinLog.info(
    `start: ${queries.length} seed query(ies), depth=${depth}, max_queries=${maxQueries}, max_images=${maxImages}`,
  );

  const provider = new PinterestProvider({ ...providerOptions(config), maxImages });

  // Seed-first BFS: seeds (in config order) first, then related breadth-first.
  const queue: QueryNode[] = queries.map((q) => ({ query: q, level: 1, from: 'seed' as const }));
  const enqueued = new Set<string>(queries);
  let visited = 0;

  while (queue.length > 0) {
    if (visited >= maxQueries) {
      pinLog.info(`max_queries (${maxQueries}) reached, stopping`);
      break;
    }
    const node = queue.shift() as QueryNode;
    visited++;

    const { result, related } = await archiveQuery(provider, storage, node, maxImages);
    results.push(result);

    // Enqueue related searches only if a deeper level is still within `depth`.
    if (node.level < depth) {
      for (const rel of related) {
        if (!enqueued.has(rel)) {
          enqueued.add(rel);
          queue.push({ query: rel, level: node.level + 1, from: node.query });
        }
      }
    }

    if (config.requestDelayMs > 0) await sleep(config.requestDelayMs);
  }

  pinLog.info(`done: visited ${visited} query(ies)`);
}

// ─── Entry point ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      getLogger('config').error(err.message);
      process.exit(1);
    }
    throw err;
  }
  configureLogging({ level: config.logLevel });
  applyArchiveUmask();

  const controller = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      runLog.warn(`${sig} received: stopping after the posts in flight`);
      controller.abort();
    });
  }

  if (config.mode === 'thumbs') {
    runLog.info(`mode thumbs: build the missing thumbnails in ${config.outputDir}`);
    process.exitCode = (await runThumbsMode(config, controller.signal)).code;
    return;
  }

  const useInstagram = config.sources.includes('instagram');
  const usePinterest = config.sources.includes('pinterest');
  const useShopify = config.sources.includes('shopify');
  const hasInstagram = useInstagram && config.instagram.accounts.length > 0;
  const hasPinterest = usePinterest && config.pinterest.queries.length > 0;
  const hasShopify = useShopify && config.shopify.shops.length > 0;
  if (!hasInstagram && !hasPinterest && !hasShopify) {
    runLog.warn(
      `nothing configured for sources=${config.sources.join(',')} (no accounts, no queries, no shops): nothing to do`,
    );
    return;
  }

  runLog.info(`archive in ${config.outputDir}, log level ${config.logLevel}`);

  // One archiver process at a time per archive (also keeps `mode: thumbs` out).
  let lock;
  try {
    lock = await acquireLock(config.outputDir, { owner: 'archive' });
  } catch (err) {
    if (err instanceof LockHeldError) {
      runLog.error(err.message);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  try {
    await archive(config, controller.signal);
    // Phase 2, after the summary is out: never changes the result of the run.
    await runBackfillAfterArchive(config, controller.signal);
  } finally {
    await lock.release();
  }
}

async function archive(config: Config, signal: AbortSignal): Promise<void> {
  const useInstagram = config.sources.includes('instagram');
  const usePinterest = config.sources.includes('pinterest');
  const useShopify = config.sources.includes('shopify');
  const thumbnailer = config.thumbnails.enabled ? new Thumbnailer() : undefined;
  const storage = new Storage({
    outputDir: config.outputDir,
    requestDelayMs: config.requestDelayMs,
    ...(thumbnailer ? { thumbnailer } : {}),
  });
  const notifier = config.discordWebhookUrl
    ? new DiscordNotifier(config.discordWebhookUrl)
    : undefined;

  const results: SourceResult[] = [];
  const notes: RunNotes[] = [];
  if (useInstagram) notes.push(await runInstagram(config, storage, results, signal, notifier));
  if (usePinterest && !signal.aborted) await runPinterest(config, storage, results);
  if (useShopify && !signal.aborted) {
    notes.push(await runShopifySource(config, results, signal, notifier, { ...(thumbnailer ? { thumbnailer } : {}) }));
  }

  const totalNew = results.reduce((s, r) => s + r.newItems, 0);
  const totalFiles = results.reduce((s, r) => s + r.newMediaFiles, 0);
  runLog.info(`finished: ${totalNew} new item(s), ${totalFiles} file(s)`);
  if (thumbnailer) {
    const { created, failed } = thumbnailer.stats;
    const line = `thumbnails: ${created} created, ${failed} failed`;
    if (failed > 0) getLogger('thumbs').warn(`${line} (see the warnings above)`);
    else getLogger('thumbs').info(line);
  }

  if (notifier) {
    try {
      const sent = await notifier.sendSummary(results, config.notifyEmpty, notes);
      getLogger('discord').info(sent ? 'run summary sent' : 'nothing new: no run summary');
    } catch (err) {
      getLogger('discord').error(
        `run summary failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

main().catch((err) => {
  runLog.error(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
