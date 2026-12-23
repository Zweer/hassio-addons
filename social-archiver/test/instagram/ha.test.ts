import type { MqttClient } from 'mqtt';
import { describe, expect, it, vi } from 'vitest';
import {
  HaPublisher,
  SHOPIFY_PROFILE,
  buildAccountState,
  buildDiscovery,
  buildState,
  resolveMqtt,
  slug,
} from '../../src/instagram/ha.js';
import { ProgressTracker } from '../../src/instagram/progress.js';
import { silentLogger } from '../../src/log.js';
import { memoryLogger } from '../logging.js';

function snapshot() {
  const t = new ProgressTracker({ now: () => 1_000_000 });
  t.setPhase('downloading');
  t.plan('nasa', 10, 4);
  t.complete('nasa');
  t.setCurrentAccount('nasa');
  return t.snapshot();
}

describe('buildDiscovery', () => {
  it('announces the global sensors and one progress sensor per account, in one device', () => {
    const messages = buildDiscovery(['nasa', 'my.account']);

    const keys = messages.map((m) => m.topic.split('/')[3]);
    expect(keys).toEqual([
      'instagram_status',
      'instagram_progress',
      'instagram_eta',
      'instagram_time_remaining',
      'instagram_done',
      'instagram_total',
      'instagram_failed',
      'instagram_accounts_failed',
      'instagram_current_account',
      'instagram_account_nasa',
      'instagram_account_my_account',
    ]);
    const ids = messages.map((m) => (m.payload as { unique_id: string }).unique_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of messages) {
      expect(m.topic).toMatch(/^homeassistant\/sensor\/social_archiver\/[a-z_]+\/config$/);
      expect(m.payload).toMatchObject({
        availability_topic: 'social-archiver/availability',
        device: { identifiers: ['social_archiver'], name: 'Social Archiver' },
        has_entity_name: true,
      });
    }
  });

  it('gives the account sensors their own state topic and attributes', () => {
    const account = buildDiscovery(['nasa']).find((m) => m.topic.endsWith('instagram_account_nasa/config'));

    expect(account?.payload).toMatchObject({
      name: 'Instagram nasa progress',
      state_topic: 'social-archiver/instagram/account/nasa',
      json_attributes_topic: 'social-archiver/instagram/account/nasa',
      unit_of_measurement: '%',
    });
  });

  it('types the ETA as a timestamp, the remaining time as minutes, the status as an enum', () => {
    const find = (key: string) =>
      buildDiscovery([]).find((m) => m.topic.includes(`/${key}/`))?.payload;

    expect(find('instagram_eta')).toMatchObject({ device_class: 'timestamp' });
    expect(find('instagram_time_remaining')).toMatchObject({ device_class: 'duration', unit_of_measurement: 'min' });
    expect(find('instagram_status')).toMatchObject({ device_class: 'enum' });
  });

  it('deletes the sensors of accounts that are no longer configured', () => {
    const messages = buildDiscovery(['nasa'], ['nasa', 'gone']);

    const removed = messages.find((m) => m.topic.endsWith('instagram_account_gone/config'));
    expect(removed?.payload).toBeNull();
    expect(messages.filter((m) => m.payload === null)).toHaveLength(1);
  });
});

describe('state messages', () => {
  it('builds the global state with the ETA as a timestamp and minutes', () => {
    let now = 0;
    const tracker = new ProgressTracker({ now: () => now });
    tracker.setPhase('downloading');
    tracker.plan('nasa', 100, 0);
    tracker.complete('nasa');
    now = 60_000;
    tracker.complete('nasa');
    tracker.setCurrentAccount('nasa');

    expect(buildState(tracker.snapshot())).toEqual({
      status: 'downloading',
      progress: 2,
      eta: new Date(60_000 + 98 * 60_000).toISOString(),
      time_remaining: 98,
      done: 2,
      total: 100,
      failed: 0,
      current_account: 'nasa',
      accounts_failed: 0,
      failed_accounts: [],
      reason: null,
    });
  });

  it('uses null for an unknown ETA and "none" without a current account', () => {
    const s = buildState(new ProgressTracker({ now: () => 0 }).snapshot());

    expect(s).toMatchObject({ eta: null, time_remaining: null, current_account: 'none' });
  });

  it('builds account messages with the percentage as value and counts as attributes', () => {
    expect(buildAccountState(snapshot().accounts[0])).toEqual({
      progress: 10,
      username: 'nasa',
      done: 1,
      total: 10,
      failed: 0,
      already_archived: 4,
      discovered: 0,
      discovery_done: false,
      error: null,
    });
  });
});

describe('slug', () => {
  it('makes usernames safe for topics and entity ids', () => {
    expect(slug('My.Account-1')).toBe('my_account-1');
  });
});

describe('resolveMqtt', () => {
  it('prefers the manual broker', async () => {
    const manual = { url: 'mqtt://broker:1883', username: 'u', password: 'p' };

    expect(await resolveMqtt(manual, {})).toEqual({ credentials: manual });
  });

  it('reads the broker from the Supervisor, with TLS when it says so', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ data: { host: 'core-mosquitto', port: 8883, username: 'ha', password: 's3', ssl: true } }),
    );

    const r = await resolveMqtt(undefined, { SUPERVISOR_TOKEN: 'tok' }, fetchImpl as never);

    expect(r.credentials).toEqual({ url: 'mqtts://core-mosquitto:8883', username: 'ha', password: 's3' });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://supervisor/services/mqtt',
      expect.objectContaining({ headers: { Authorization: 'Bearer tok' } }),
    );
  });

  it('explains why there is no broker', async () => {
    expect((await resolveMqtt(undefined, {})).reason).toMatch(/not running under the Supervisor/);

    const notFound = vi.fn(async () => new Response('no', { status: 400 }));
    expect((await resolveMqtt(undefined, { SUPERVISOR_TOKEN: 't' }, notFound as never)).reason).toMatch(/HTTP 400/);

    const down = vi.fn(async () => Promise.reject(new Error('refused')));
    expect((await resolveMqtt(undefined, { SUPERVISOR_TOKEN: 't' }, down as never)).reason).toMatch(/refused/);

    const empty = vi.fn(async () => Response.json({ data: {} }));
    expect((await resolveMqtt(undefined, { SUPERVISOR_TOKEN: 't' }, empty as never)).reason).toMatch(/no host/);
  });
});

describe('HaPublisher', () => {
  function fakeClient() {
    const published: Array<{ topic: string; payload: string; options: unknown }> = [];
    return {
      published,
      client: {
        publishAsync: vi.fn(async (topic: string, payload: string, options: unknown) => {
          published.push({ topic, payload, options });
        }),
        endAsync: vi.fn(async () => {}),
      } as unknown as MqttClient,
    };
  }

  it('connects with a last will, announces the entities, then marks the device online', async () => {
    const { client, published } = fakeClient();
    const connect = vi.fn(async () => client);

    await HaPublisher.connect(
      { url: 'mqtt://b:1883', username: 'u', password: 'secret' },
      ['nasa'],
      ['old'],
      silentLogger,
      connect,
    );

    expect(connect).toHaveBeenCalledWith(
      'mqtt://b:1883',
      expect.objectContaining({
        username: 'u',
        will: expect.objectContaining({ topic: 'social-archiver/availability', retain: true }),
      }),
    );
    expect(published.at(-1)).toMatchObject({ topic: 'social-archiver/availability', payload: 'online' });
    expect(published.filter((p) => p.topic.startsWith('homeassistant/'))).toHaveLength(11);
    expect(published.find((p) => p.topic.endsWith('instagram_account_old/config'))?.payload).toBe('');
    expect(published.every((p) => !p.payload.includes('secret'))).toBe(true);
    expect(published.every((p) => (p.options as { retain: boolean }).retain)).toBe(true);
  });

  it('publishes the global and per-account state, and keeps the sensors after a clean close', async () => {
    const { client, published } = fakeClient();
    const publisher = await HaPublisher.connect({ url: 'mqtt://b' }, ['nasa'], [], silentLogger, async () => client);
    published.length = 0;

    await publisher.publish(snapshot());
    await publisher.close();

    expect(published.map((p) => p.topic)).toEqual([
      'social-archiver/instagram/state',
      'social-archiver/instagram/account/nasa',
    ]);
    expect(JSON.parse(published[0].payload)).toMatchObject({ status: 'downloading', done: 1, total: 10 });
    expect(client.endAsync).toHaveBeenCalled();
    expect(published.some((p) => p.payload === 'offline')).toBe(false);
  });

  it('logs and survives a failing publish', async () => {
    const { log, lines: logs } = memoryLogger();
    const client = {
      publishAsync: vi.fn(async () => Promise.reject(new Error('broker gone'))),
      endAsync: vi.fn(),
    } as unknown as MqttClient;
    const publisher = await HaPublisher.connect({ url: 'mqtt://b' }, [], [], log, async () => client);

    await expect(publisher.publish(snapshot())).resolves.toBeUndefined();

    expect(logs.some((l) => l.includes('broker gone'))).toBe(true);
  });
});

describe('Shopify profile', () => {
  it('announces its own sensors in the same device, one per shop', () => {
    const messages = buildDiscovery(['zuiki.it', 'shop.example.com'], [], SHOPIFY_PROFILE);

    const keys = messages.map((m) => m.topic.split('/')[3]);
    expect(keys).toEqual([
      'shopify_status',
      'shopify_progress',
      'shopify_eta',
      'shopify_time_remaining',
      'shopify_done',
      'shopify_total',
      'shopify_failed',
      'shopify_shops_failed',
      'shopify_current_shop',
      'shopify_shop_zuiki_it',
      'shopify_shop_shop_example_com',
    ]);
    const names = messages.map((m) => (m.payload as { name: string }).name);
    expect(names).toContain('Shopify products done');
    expect(names).toContain('Shopify shops failed');
    expect(names).toContain('Shopify zuiki.it progress');
    for (const m of messages) {
      expect(m.payload).toMatchObject({
        availability_topic: 'social-archiver/availability',
        device: { identifiers: ['social_archiver'], name: 'Social Archiver' },
      });
    }
    const instagram = new Set(buildDiscovery(['nasa']).map((m) => (m.payload as { unique_id: string }).unique_id));
    for (const m of messages) expect(instagram.has((m.payload as { unique_id: string }).unique_id)).toBe(false);
  });

  it('reads the shop state from its own topics', () => {
    const messages = buildDiscovery(['zuiki.it'], [], SHOPIFY_PROFILE);

    expect(messages[0]?.payload).toMatchObject({ state_topic: 'social-archiver/shopify/state', icon: 'mdi:shopping' });
    expect(messages.at(-1)?.payload).toMatchObject({
      state_topic: 'social-archiver/shopify/account/zuiki_it',
      json_attributes_topic: 'social-archiver/shopify/account/zuiki_it',
    });
  });

  it('deletes the sensors of shops that are no longer configured', () => {
    const messages = buildDiscovery(['zuiki.it'], ['zuiki.it', 'gone.example.com'], SHOPIFY_PROFILE);

    expect(messages.find((m) => m.topic.endsWith('shopify_shop_gone_example_com/config'))?.payload).toBeNull();
  });

  it('publishes to the shopify topics under a client id of its own', async () => {
    const published: string[] = [];
    const client = {
      publishAsync: vi.fn(async (topic: string) => {
        published.push(topic);
      }),
      endAsync: vi.fn(async () => {}),
    } as unknown as MqttClient;
    const connect = vi.fn(async () => client);

    const publisher = await HaPublisher.connect(
      { url: 'mqtt://b' },
      ['zuiki.it'],
      [],
      silentLogger,
      connect,
      SHOPIFY_PROFILE,
    );
    published.length = 0;
    await publisher.publish(snapshot());

    expect(connect).toHaveBeenCalledWith('mqtt://b', expect.objectContaining({ clientId: expect.stringMatching(/^social-archiver-shopify-/) }));
    expect(published).toEqual(['social-archiver/shopify/state', 'social-archiver/shopify/account/nasa']);
  });
});
