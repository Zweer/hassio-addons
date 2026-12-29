import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';

const options = (value: unknown): string => {
  const file = join(mkdtempSync(join(tmpdir(), 'di-cfg-')), 'options.json');
  writeFileSync(file, JSON.stringify(value));
  return file;
};

describe('loadConfig', () => {
  const token = 'x'.repeat(24);

  it('reads the Home Assistant options and applies defaults', () => {
    const config = loadConfig({}, options({ token }));
    expect(config).toMatchObject({
      token,
      dataDir: '/share/social-archiver',
      root: '/share/social-archiver/darkroom',
      maxUploadBytes: 200 * 1024 * 1024,
      maxTotalBytes: 10 * 1024 ** 3,
      minFreeBytes: 2 * 1024 ** 3,
      maxConcurrent: 2,
      partialMaxAgeMs: 3_600_000,
      port: 8080,
    });
  });

  it('reads the limits', () => {
    const config = loadConfig({}, options({ token, max_upload_mb: 50, max_total_gb: 30, min_free_gb: 0, log_level: 'debug' }));
    expect(config.maxUploadBytes).toBe(50 * 1024 * 1024);
    expect(config.maxTotalBytes).toBe(30 * 1024 ** 3);
    expect(config.minFreeBytes).toBe(0);
    expect(config.logLevel).toBe('debug');
  });

  it('refuses to start without a token, or with a short one', () => {
    expect(() => loadConfig({}, options({}))).toThrow(/token/);
    expect(() => loadConfig({}, options({ token: '' }))).toThrow(/token/);
    expect(() => loadConfig({}, options({ token: 'short' }))).toThrow(/at least 16/);
    expect(() => loadConfig({}, '/nonexistent/options.json')).toThrow(/token/);
  });

  it('rejects out-of-range limits', () => {
    expect(() => loadConfig({}, options({ token, max_upload_mb: 0 }))).toThrow(/max_upload_mb/);
    expect(() => loadConfig({}, options({ token, max_total_gb: 'lots' }))).toThrow(/max_total_gb/);
  });

  it('lets the environment override, for local runs', () => {
    const config = loadConfig(
      { DARKROOM_INGEST_TOKEN: token, DATA_DIR: '/tmp/x/', PORT: '9000', DARKROOM_INGEST_MAX_TOTAL_GB: '3' },
      '/nonexistent/options.json',
    );
    expect(config).toMatchObject({ dataDir: '/tmp/x', root: '/tmp/x/darkroom', port: 9000, maxTotalBytes: 3 * 1024 ** 3 });
  });
});
