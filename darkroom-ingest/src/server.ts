import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, createWriteStream, type Dirent } from 'node:fs';
import { link, lstat, mkdir, open, readdir, stat, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { IngestConfig } from './config.js';
import { type Logger, silentLogger } from './log.js';
import { parseTarget } from './path.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const USAGE_MAX_AGE_MS = 5 * 60_000;

export interface IngestOptions {
  config: IngestConfig;
  log?: Logger;
  /** Free bytes on the share. Test seam; defaults to `statfs` on the data directory. */
  freeBytes?: () => Promise<number>;
}

export interface Ingest {
  server: Server;
  /** Starts listening, removes stale `.partial` files and schedules the periodic cleanup. */
  start(): Promise<number>;
  stop(): Promise<void>;
  /** Removes `.partial` files older than `partialMaxAgeMs` that no upload is writing. */
  cleanup(): Promise<number>;
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Sum of the sizes of the regular files under `dir` (symlinks are not followed). */
async function directorySize(dir: string): Promise<number> {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(path);
    else if (entry.isFile()) total += (await lstat(path)).size;
  }
  return total;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createIngest({ config, log = silentLogger, freeBytes }: IngestOptions): Ingest {
  const tokenDigest = sha256(config.token);
  const inFlight = new Set<string>();
  let active = 0;
  let reserved = 0;
  let usage: { bytes: number; at: number } | null = null;
  let timer: NodeJS.Timeout | null = null;

  const free =
    freeBytes ??
    (async () => {
      const fs = await statfs(config.dataDir);
      return Number(fs.bavail) * Number(fs.bsize);
    });

  const shareReady = async (): Promise<boolean> => {
    try {
      return (await stat(config.dataDir)).isDirectory();
    } catch {
      return false;
    }
  };

  async function usedBytes(fresh: boolean): Promise<number> {
    if (fresh || !usage || Date.now() - usage.at > USAGE_MAX_AGE_MS) {
      usage = { bytes: await directorySize(config.root), at: Date.now() };
    }
    return usage.bytes;
  }

  /** True when `bytes` more fit under the cap and above the free-space floor. */
  async function hasRoom(bytes: number): Promise<boolean> {
    const fits = async (fresh: boolean): Promise<boolean> =>
      (await usedBytes(fresh)) + reserved + bytes <= config.maxTotalBytes;
    // The cached total can be stale (files removed by hand): recount before refusing.
    if (!(await fits(false)) && !(await fits(true))) return false;
    return (await free()) - reserved - bytes >= config.minFreeBytes;
  }

  function authorized(req: IncomingMessage): boolean {
    const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    return timingSafeEqual(sha256(given), tokenDigest);
  }

  /** Creates the folders of the path one by one, refusing anything that is not a real folder. */
  async function ensureDirectory(segments: string[]): Promise<string> {
    let current = config.root;
    for (const segment of [null, ...segments]) {
      if (segment !== null) current = join(current, segment);
      let info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!info) {
        await mkdir(current, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        info = await lstat(current);
      }
      if (!info.isDirectory()) throw new HttpError(400, 'a path component is not a folder');
    }
    return current;
  }

  async function removeQuietly(path: string): Promise<void> {
    await unlink(path).catch(() => {});
  }

  /** Reads the body to the end (a client that sent it all gets a clean answer), hashing it. */
  async function drain(req: IncomingMessage): Promise<void> {
    await pipeline(
      req,
      new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    );
  }

  async function handlePut(
    req: IncomingMessage,
    res: ServerResponse,
    segments: string[],
    state: { bodyRead: boolean },
  ): Promise<void> {
    const claimed = String(req.headers['x-content-sha256'] ?? '').toLowerCase();
    if (!SHA256_HEX.test(claimed)) throw new HttpError(400, 'X-Content-SHA256 (64 hex) required');

    const lengthHeader = req.headers['content-length'];
    if (lengthHeader === undefined || req.headers['transfer-encoding'] !== undefined) {
      throw new HttpError(411, 'Content-Length required');
    }
    if (!/^\d+$/.test(lengthHeader)) throw new HttpError(400, 'invalid Content-Length');
    const length = Number(lengthHeader);
    if (length === 0) throw new HttpError(400, 'empty body');
    if (length > config.maxUploadBytes) throw new HttpError(413, 'file too large');

    if (!(await shareReady())) throw new HttpError(503, 'share not available');
    if (active >= config.maxConcurrent) {
      res.setHeader('Retry-After', '5');
      throw new HttpError(429, 'too many uploads at once');
    }

    active++;
    let reservation = 0;
    let temp: string | null = null;
    try {
      const dir = await ensureDirectory(segments.slice(0, -1));
      const name = segments.at(-1) as string;
      const destination = join(dir, name);

      const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (existing) {
        if (!existing.isFile()) throw new HttpError(400, 'the path is not a regular file');
        await drain(req);
        state.bodyRead = true;
        res.setHeader('X-Content-SHA256', await hashFile(destination));
        throw new HttpError(412, 'already exists');
      }

      if (!(await hasRoom(length))) {
        log.warn(`no room for ${length} bytes in darkroom/ (cap or free-space floor)`);
        throw new HttpError(507, 'no room left for darkroom/');
      }
      reservation = length;
      reserved += reservation;

      temp = join(dir, `${name}.${randomBytes(6).toString('hex')}.partial`);
      inFlight.add(temp);
      const hash = createHash('sha256');
      let received = 0;
      await pipeline(
        req,
        new Transform({
          transform(chunk: Buffer, _enc, cb) {
            hash.update(chunk);
            received += chunk.length;
            cb(null, chunk);
          },
        }),
        createWriteStream(temp, { flags: 'wx', mode: 0o644 }),
      );
      state.bodyRead = true;
      const written = await open(temp, 'r');
      try {
        await written.sync();
      } finally {
        await written.close();
      }

      if (received !== length || hash.digest('hex') !== claimed) {
        throw new HttpError(400, 'the hash of the received bytes differs from X-Content-SHA256');
      }

      // link() fails with EEXIST when the file is there: nothing is ever overwritten.
      try {
        await link(temp, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        res.setHeader('X-Content-SHA256', await hashFile(destination));
        throw new HttpError(412, 'already exists');
      }
      if (usage) usage.bytes += received;
      res.setHeader('X-Content-SHA256', claimed);
      res.statusCode = 201;
      res.end('created\n');
      log.info(`PUT darkroom/${segments.join('/')} 201 ${received} bytes`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
        throw new HttpError(507, 'the disk is full');
      }
      throw error;
    } finally {
      if (temp) {
        await removeQuietly(temp);
        inFlight.delete(temp);
      }
      reserved -= reservation;
      active--;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const state = { bodyRead: false };
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const target = req.url ?? '';
    const send = (status: number, body: string): void => {
      if (res.writableEnded || res.headersSent) return;
      if (!state.bodyRead && req.method === 'PUT') res.setHeader('Connection', 'close');
      res.statusCode = status;
      res.end(`${body}\n`);
    };

    try {
      if (target === '/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
        res.setHeader('Allow', 'GET, HEAD');
        if (!(await shareReady())) throw new HttpError(503, 'unavailable');
        res.statusCode = 200;
        res.end(req.method === 'HEAD' ? undefined : 'ok\n');
        return;
      }
      if (!target.startsWith('/files/')) throw new HttpError(404, 'not found');
      if (req.method !== 'PUT') {
        res.setHeader('Allow', 'PUT');
        throw new HttpError(405, 'only PUT is allowed');
      }
      if (!authorized(req)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new HttpError(401, 'unauthorized');
      }
      const parsed = parseTarget(target);
      if (parsed.kind === 'outside') throw new HttpError(404, 'only /files/darkroom/ is writable');
      if (parsed.kind === 'bad') throw new HttpError(400, `bad path: ${parsed.reason}`);
      await handlePut(req, res, parsed.segments, state);
    } catch (error) {
      if (error instanceof HttpError) {
        if (req.method === 'PUT' && error.status !== 400 && error.status !== 401 && error.status !== 404) {
          log.info(`PUT ${error.status} ${error.message}`);
        }
        send(error.status, error.message);
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'ABORT_ERR') {
        log.warn(`upload of darkroom/${target.slice('/files/darkroom/'.length)} aborted by the client`);
        return;
      }
      log.error(`unexpected error: ${error instanceof Error ? error.message : String(error)}`);
      send(500, 'internal error');
    }
  }

  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    void handle(req, res);
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 15 * 60_000;
  server.keepAliveTimeout = 5_000;

  async function cleanup(): Promise<number> {
    let removed = 0;
    const cutoff = Date.now() - config.partialMaxAgeMs;
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && entry.name.endsWith('.partial') && !inFlight.has(path)) {
          const info = await lstat(path).catch(() => null);
          if (info && info.mtimeMs < cutoff) {
            await removeQuietly(path);
            removed++;
          }
        }
      }
    };
    await walk(config.root);
    if (removed > 0) log.info(`removed ${removed} stale .partial file(s)`);
    return removed;
  }

  return {
    server,
    start: () =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, '0.0.0.0', () => {
          server.off('error', reject);
          void cleanup().catch((error: unknown) => log.warn(`cleanup failed: ${String(error)}`));
          timer = setInterval(() => {
            void cleanup().catch((error: unknown) => log.warn(`cleanup failed: ${String(error)}`));
          }, config.cleanupIntervalMs);
          timer.unref();
          const address = server.address();
          resolve(typeof address === 'object' && address ? address.port : config.port);
        });
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        if (timer) clearInterval(timer);
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
    cleanup,
  };
}
