import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, type SourceName, applySourceFlags, loadConfig } from '../src/config.js';

describe('loadConfig Instagram (Pixnoy) options', () => {
  it('has conservative defaults', () => {
    const c = loadConfig({}, []);

    expect(c.instagram).toMatchObject({
      fullHistory: false,
      concurrency: 4,
      postDelayMs: 2000,
      migrate: 'off',
      blockMedia: true,
    });
    expect(c.instagram.pageDelayMs).toBeUndefined();
    expect(c.progressIntervalSeconds).toBe(60);
    expect(c.mqtt).toBeUndefined();
  });

  it('reads overrides and clamps nonsense', () => {
    const c = loadConfig(
      {
        SA_INSTAGRAM_CONCURRENCY: '4',
        SA_INSTAGRAM_POST_DELAY_MS: '-5',
        SA_INSTAGRAM_PAGE_DELAY_MS: '3000',
        SA_INSTAGRAM_MIGRATE: 'dry-run',
        SA_PROGRESS_INTERVAL_SECONDS: '1',
        SA_MQTT_URL: 'mqtt://broker:1883',
        SA_MQTT_USERNAME: 'u',
        SA_MQTT_PASSWORD: 'p',
      },
      [],
    );

    expect(c.instagram).toMatchObject({
      concurrency: 4,
      postDelayMs: 0,
      pageDelayMs: 3000,
      migrate: 'dry-run',
    });
    expect(c.progressIntervalSeconds).toBe(5);
    expect(c.mqtt).toEqual({ url: 'mqtt://broker:1883', username: 'u', password: 'p' });
    expect(loadConfig({ SA_INSTAGRAM_CONCURRENCY: '0' }, []).instagram.concurrency).toBe(1);
  });

  it('archives the whole history only when asked', () => {
    expect(loadConfig({ SA_INSTAGRAM_FULL_HISTORY: 'true' }, []).instagram.fullHistory).toBe(true);
    expect(loadConfig({ SA_INSTAGRAM_FULL_HISTORY: 'false' }, []).instagram.fullHistory).toBe(false);
    expect(loadConfig({}, []).instagram.fullHistory).toBe(false);
  });

  it('turns blockMedia off only when asked', () => {
    expect(loadConfig({ SA_INSTAGRAM_BLOCK_MEDIA: 'false' }, []).instagram.blockMedia).toBe(false);
    expect(loadConfig({ SA_INSTAGRAM_BLOCK_MEDIA: 'true' }, []).instagram.blockMedia).toBe(true);
    expect(loadConfig({ SA_INSTAGRAM_BLOCK_MEDIA: '' }, []).instagram.blockMedia).toBe(true);
  });

  it('rejects an unknown migration mode', () => {
    expect(() => loadConfig({ SA_INSTAGRAM_MIGRATE: 'purge' }, [])).toThrow(ConfigError);
  });

  it('needs Byparr as soon as an Instagram account is configured', () => {
    expect(() => loadConfig({ SA_INSTAGRAM_ACCOUNTS: '["nasa"]' }, [])).toThrow(/SA_BYPARR_URL/);
    expect(
      loadConfig({ SA_INSTAGRAM_ACCOUNTS: '["nasa"]', SA_BYPARR_URL: 'http://byparr:8191' }, [])
        .byparrUrl,
    ).toBe('http://byparr:8191');
    // Pinterest-only runs and empty account lists do not need it for Instagram.
    expect(() =>
      loadConfig({ SA_INSTAGRAM_ACCOUNTS: '["nasa"]' }, ['--pinterest']),
    ).not.toThrow();
    expect(() => loadConfig({}, [])).not.toThrow();
  });
});

describe('loadConfig log level', () => {
  it('defaults to info and reads the Home Assistant spelling', () => {
    expect(loadConfig({}, []).logLevel).toBe('info');
    expect(loadConfig({ SA_LOG_LEVEL: 'debug' }, []).logLevel).toBe('debug');
    expect(loadConfig({ SA_LOG_LEVEL: 'warning' }, []).logLevel).toBe('warn');
    expect(loadConfig({ SA_LOG_LEVEL: 'ERROR' }, []).logLevel).toBe('error');
  });

  it('rejects an unknown level', () => {
    expect(() => loadConfig({ SA_LOG_LEVEL: 'verbose' }, [])).toThrow(/SA_LOG_LEVEL/);
  });
});

describe('migration flags', () => {
  it('--migrate-legacy deletes, --dry-run only lists, and they beat the env var', () => {
    expect(loadConfig({}, ['--migrate-legacy']).instagram.migrate).toBe('delete');
    expect(loadConfig({}, ['--migrate-legacy', '--dry-run']).instagram.migrate).toBe('dry-run');
    expect(loadConfig({}, ['--dry-run']).instagram.migrate).toBe('dry-run');
    expect(
      loadConfig({ SA_INSTAGRAM_MIGRATE: 'delete' }, ['--dry-run']).instagram.migrate,
    ).toBe('dry-run');
  });

  it('keeps the source flags working next to them', () => {
    const c = loadConfig({}, ['--pinterest', '--migrate-legacy']);

    expect(c.sources).toEqual(['pinterest']);
    expect(c.instagram.migrate).toBe('delete');
  });

  it('still rejects unknown flags', () => {
    expect(() => loadConfig({}, ['--wat'])).toThrow(ConfigError);
  });
});

describe('loadConfig SA_SOURCES', () => {
  it('defaults to all sources when unset or empty', () => {
    expect(loadConfig({}, []).sources).toEqual(['instagram', 'pinterest', 'shopify']);
    expect(loadConfig({ SA_SOURCES: ' , ' }, []).sources).toEqual([
      'instagram',
      'pinterest',
      'shopify',
    ]);
  });

  it('parses a comma-separated list (trimmed, case-insensitive, deduped, ordered)', () => {
    expect(loadConfig({ SA_SOURCES: 'instagram' }, []).sources).toEqual(['instagram']);
    expect(loadConfig({ SA_SOURCES: ' Pinterest ' }, []).sources).toEqual(['pinterest']);
    expect(loadConfig({ SA_SOURCES: 'pinterest, instagram,pinterest' }, []).sources).toEqual([
      'instagram',
      'pinterest',
    ]);
  });

  it('rejects unknown names (including the removed "both") listing valid values', () => {
    for (const bad of ['tiktok', 'both', 'instagram,tiktok']) {
      expect(() => loadConfig({ SA_SOURCES: bad }, [])).toThrow(ConfigError);
    }
    expect(() => loadConfig({ SA_SOURCES: 'tiktok' }, [])).toThrow(/tiktok.*Valid values: instagram, pinterest, shopify/);
  });
});

describe('applySourceFlags', () => {
  const all: SourceName[] = ['instagram', 'pinterest', 'shopify'];

  it('keeps the env sources without flags', () => {
    expect(applySourceFlags(all, [])).toEqual(all);
    expect(applySourceFlags(['pinterest'], [])).toEqual(['pinterest']);
  });

  it('--no-X removes a source', () => {
    expect(applySourceFlags(all, ['--no-pinterest'])).toEqual(['instagram', 'shopify']);
    expect(applySourceFlags(all, ['--no-instagram'])).toEqual(['pinterest', 'shopify']);
  });

  it('--X selects only that source and wins over SA_SOURCES', () => {
    expect(applySourceFlags(['pinterest'], ['--instagram'])).toEqual(['instagram']);
    expect(applySourceFlags(all, ['--instagram', '--pinterest'])).toEqual(['instagram', 'pinterest']);
    expect(applySourceFlags(all, ['--shopify'])).toEqual(['shopify']);
  });

  it('flags win through loadConfig', () => {
    expect(loadConfig({ SA_SOURCES: 'pinterest' }, ['--instagram']).sources).toEqual(['instagram']);
    expect(loadConfig({}, ['--no-pinterest']).sources).toEqual(['instagram', 'shopify']);
  });

  it('fails when no source is left', () => {
    expect(() =>
      applySourceFlags(all, ['--no-instagram', '--no-pinterest', '--no-shopify']),
    ).toThrow(/No source enabled/);
    expect(() => applySourceFlags(all, ['--instagram', '--no-instagram'])).toThrow(/No source enabled/);
    expect(() => applySourceFlags(['instagram'], ['--no-instagram'])).toThrow(ConfigError);
  });

  it('rejects unknown flags', () => {
    expect(() => applySourceFlags(all, ['--tiktok'])).toThrow(/Unknown argument "--tiktok"/);
    expect(() => applySourceFlags(all, ['pinterest'])).toThrow(ConfigError);
  });
});

describe('loadConfig Shopify options', () => {
  it('has conservative defaults and no shops', () => {
    expect(loadConfig({}, []).shopify).toEqual({ shops: [], concurrency: 4, pageDelayMs: 3000 });
  });

  it('reads shops (JSON or CSV), normalizes them and drops duplicates by host', () => {
    const json = loadConfig(
      { SA_SHOPIFY_SHOPS: '["https://www.zuiki.it/collections/all","zuiki.it","https://shop.example.com"]' },
      [],
    );
    const csv = loadConfig({ SA_SHOPIFY_SHOPS: ' https://www.zuiki.it , https://www.zuiki.it ' }, []);

    expect(json.shopify.shops).toEqual(['https://www.zuiki.it', 'https://shop.example.com']);
    expect(csv.shopify.shops).toEqual(['https://www.zuiki.it']);
  });

  it('keeps the first spelling of a shop whose host differs only by www', () => {
    const c = loadConfig({ SA_SHOPIFY_SHOPS: 'https://www.zuiki.it,https://zuiki.it' }, []);

    expect(c.shopify.shops).toEqual(['https://www.zuiki.it']);
  });

  it('reads shops from a file, which wins over the inline list', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sa-shops-')), 'shops.txt');
    writeFileSync(file, '# shops\nhttps://www.zuiki.it  # the first\n\n');

    const c = loadConfig({ SA_SHOPIFY_SHOPS_FILE: file, SA_SHOPIFY_SHOPS: 'https://other.example.com' }, []);

    expect(c.shopify.shops).toEqual(['https://www.zuiki.it']);
  });

  it('reads overrides and clamps nonsense', () => {
    const c = loadConfig({ SA_SHOPIFY_CONCURRENCY: '0', SA_SHOPIFY_PAGE_DELAY_MS: '-1' }, []);

    expect(c.shopify).toMatchObject({ concurrency: 1, pageDelayMs: 0 });
  });

  it('fails fast on an invalid shop address', () => {
    expect(() => loadConfig({ SA_SHOPIFY_SHOPS: 'ftp://zuiki.it' }, [])).toThrow(ConfigError);
    expect(() => loadConfig({ SA_SHOPIFY_SHOPS: 'localhost' }, [])).toThrow(/SA_SHOPIFY_SHOPS/);
  });

  it('does not need Byparr', () => {
    expect(() => loadConfig({ SA_SHOPIFY_SHOPS: 'https://www.zuiki.it' }, [])).not.toThrow();
  });
});

describe('thumbnails and mode', () => {
  it('defaults: archive mode, thumbnails on, one job, no stop time', () => {
    const c = loadConfig({}, []);
    expect(c.mode).toBe('archive');
    expect(c.thumbnails).toEqual({ enabled: true, concurrency: 1, backfillAfterArchive: false });
  });

  it('reads the options, caps the jobs at 2', () => {
    const c = loadConfig(
      { SA_MODE: 'thumbs', SA_THUMBNAILS_ENABLED: 'false', SA_THUMBNAILS_CONCURRENCY: '9', SA_THUMBNAILS_STOP_AT: '07:30' },
      [],
    );
    expect(c.mode).toBe('thumbs');
    expect(c.thumbnails).toEqual({ enabled: false, concurrency: 2, backfillAfterArchive: false, stopAt: '07:30' });
    expect(loadConfig({ SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE: 'true' }, []).thumbnails.backfillAfterArchive).toBe(true);
  });

  it('rejects a bad mode or stop time', () => {
    expect(() => loadConfig({ SA_MODE: 'nope' }, [])).toThrow(/SA_MODE/);
    expect(() => loadConfig({ SA_THUMBNAILS_STOP_AT: '7:30' }, [])).toThrow(/HH:MM/);
    expect(() => loadConfig({ SA_THUMBNAILS_STOP_AT: '24:00' }, [])).toThrow(/HH:MM/);
  });

  it('thumbs mode does not need Byparr for the configured Instagram accounts', () => {
    expect(() => loadConfig({ SA_INSTAGRAM_ACCOUNTS: 'nasa' }, [])).toThrow(/BYPARR/);
    expect(loadConfig({ SA_INSTAGRAM_ACCOUNTS: 'nasa', SA_MODE: 'thumbs' }, []).mode).toBe('thumbs');
  });
});
