import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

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
