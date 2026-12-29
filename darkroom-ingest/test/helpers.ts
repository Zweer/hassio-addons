import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { IngestConfig } from '../src/config.js';
import { createIngest, type Ingest } from '../src/server.js';

export const TOKEN = 'a-long-random-test-secret';
export const MIB = 1024 * 1024;
export const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

export interface Harness {
  base: string;
  dataDir: string;
  root: string;
  ingest: Ingest;
  config: IngestConfig;
  close(): Promise<void>;
}

export async function startHarness(
  overrides: Partial<IngestConfig> = {},
  freeBytes?: () => Promise<number>,
): Promise<Harness> {
  const tmp = await mkdtemp(join(tmpdir(), 'darkroom-ingest-'));
  const dataDir = join(tmp, 'social-archiver');
  await mkdir(dataDir, { recursive: true });
  const config: IngestConfig = {
    token: TOKEN,
    dataDir,
    root: join(dataDir, 'darkroom'),
    maxUploadBytes: 1 * MIB,
    maxTotalBytes: 100 * MIB,
    minFreeBytes: 0,
    maxConcurrent: 2,
    partialMaxAgeMs: 3_600_000,
    cleanupIntervalMs: 3_600_000,
    port: 0,
    logLevel: 'error',
    ...overrides,
  };
  const ingest = createIngest({ config, freeBytes });
  const port = await ingest.start();
  return {
    base: `http://127.0.0.1:${port}`,
    dataDir,
    root: config.root,
    ingest,
    config,
    close: async () => {
      await ingest.stop();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

export function put(
  h: Harness,
  path: string,
  body: Uint8Array | string,
  headers: Record<string, string | undefined> = {},
): Promise<Response> {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body;
  const all: Record<string, string> = {
    Authorization: `Bearer ${TOKEN}`,
    'If-None-Match': '*',
    'X-Content-SHA256': sha(bytes),
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) delete all[key];
    else all[key] = value;
  }
  return fetch(`${h.base}${path}`, { method: 'PUT', headers: all, body: bytes as Uint8Array<ArrayBuffer> });
}

/** A raw request, for what fetch refuses to send (no Content-Length, raw paths, other verbs). */
export function raw(
  h: Harness,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: Buffer; chunked?: boolean } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(h.base);
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        method,
        path,
        headers: { Authorization: `Bearer ${TOKEN}`, ...(options.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}
