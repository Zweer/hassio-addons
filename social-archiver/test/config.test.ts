import { describe, expect, it } from 'vitest';
import { ConfigError, type SourceName, applySourceFlags, loadConfig } from '../src/config.js';

describe('loadConfig retry/timeout options', () => {
  it('uses resilient defaults', () => {
    const c = loadConfig({});
    expect(c.instagramTimeoutMs).toBe(60_000);
    expect(c.instagramRetries).toBe(3);
    expect(c.retryPasses).toBe(1);
    expect(c.retryPauseMs).toBe(60_000);
  });

  it('reads overrides and clamps negatives', () => {
    const c = loadConfig({
      SA_INSTAGRAM_TIMEOUT_MS: '90000',
      SA_INSTAGRAM_RETRIES: '5',
      SA_RETRY_PASSES: '0',
      SA_RETRY_PAUSE_MS: '-5',
    });
    expect(c.instagramTimeoutMs).toBe(90_000);
    expect(c.instagramRetries).toBe(5);
    expect(c.retryPasses).toBe(0);
    expect(c.retryPauseMs).toBe(0);
  });
});

describe('loadConfig SA_SOURCES', () => {
  it('defaults to all sources when unset or empty', () => {
    expect(loadConfig({}, []).sources).toEqual(['instagram', 'pinterest']);
    expect(loadConfig({ SA_SOURCES: ' , ' }, []).sources).toEqual(['instagram', 'pinterest']);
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
    expect(() => loadConfig({ SA_SOURCES: 'tiktok' }, [])).toThrow(/tiktok.*Valid values: instagram, pinterest/);
  });
});

describe('applySourceFlags', () => {
  const all: SourceName[] = ['instagram', 'pinterest'];

  it('keeps the env sources without flags', () => {
    expect(applySourceFlags(all, [])).toEqual(all);
    expect(applySourceFlags(['pinterest'], [])).toEqual(['pinterest']);
  });

  it('--no-X removes a source', () => {
    expect(applySourceFlags(all, ['--no-pinterest'])).toEqual(['instagram']);
    expect(applySourceFlags(all, ['--no-instagram'])).toEqual(['pinterest']);
  });

  it('--X selects only that source and wins over SA_SOURCES', () => {
    expect(applySourceFlags(['pinterest'], ['--instagram'])).toEqual(['instagram']);
    expect(applySourceFlags(all, ['--instagram', '--pinterest'])).toEqual(all);
  });

  it('flags win through loadConfig', () => {
    expect(loadConfig({ SA_SOURCES: 'pinterest' }, ['--instagram']).sources).toEqual(['instagram']);
    expect(loadConfig({}, ['--no-pinterest']).sources).toEqual(['instagram']);
  });

  it('fails when no source is left', () => {
    expect(() => applySourceFlags(all, ['--no-instagram', '--no-pinterest'])).toThrow(/No source enabled/);
    expect(() => applySourceFlags(all, ['--instagram', '--no-instagram'])).toThrow(/No source enabled/);
    expect(() => applySourceFlags(['instagram'], ['--no-instagram'])).toThrow(ConfigError);
  });

  it('rejects unknown flags', () => {
    expect(() => applySourceFlags(all, ['--tiktok'])).toThrow(/Unknown argument "--tiktok"/);
    expect(() => applySourceFlags(all, ['pinterest'])).toThrow(ConfigError);
  });
});
