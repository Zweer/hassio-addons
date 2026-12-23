/**
 * Home Assistant sensors for the Instagram backlog, over MQTT discovery.
 *
 * Same mechanism as the restic-server addon: the broker credentials come from
 * the Supervisor (`services: mqtt:want` in config.yaml) and the entities are
 * announced through the `homeassistant` discovery prefix, grouped in one device
 * "Social Archiver". Without a broker the addon runs as before.
 *
 * Messages are retained. The addon is a one-shot job, so a clean exit keeps the
 * final values visible; availability goes `offline` only when it dies (MQTT
 * last will). No credential ever appears in a message or a log line.
 */

import { type IClientOptions, type MqttClient, connectAsync } from 'mqtt';
import type { Logger } from '../log.js';
import { type ProgressSnapshot, RUN_PHASES } from './progress.js';

const BASE = 'social-archiver';
const AVAILABILITY_TOPIC = `${BASE}/availability`;
const STATE_TOPIC = `${BASE}/instagram/state`;
const DISCOVERY_PREFIX = 'homeassistant';

const DEVICE = {
  identifiers: ['social_archiver'],
  name: 'Social Archiver',
  manufacturer: 'Zweer',
  model: 'Instagram backlog',
};

export interface MqttCredentials {
  url: string;
  username?: string;
  password?: string;
}

/** Topic-safe, entity-id-safe form of an Instagram username. */
export function slug(username: string): string {
  return username.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

const accountTopic = (username: string): string => `${BASE}/instagram/account/${slug(username)}`;
const configTopic = (key: string): string =>
  `${DISCOVERY_PREFIX}/sensor/social_archiver/${key}/config`;

interface DiscoveryMessage {
  topic: string;
  /** `null` → publish an empty retained payload, which deletes the entity. */
  payload: Record<string, unknown> | null;
}

const base = (key: string, name: string): Record<string, unknown> => ({
  name,
  unique_id: `social_archiver_${key}`,
  has_entity_name: true,
  device: DEVICE,
  availability_topic: AVAILABILITY_TOPIC,
  state_topic: STATE_TOPIC,
});

/** Discovery configs for the global sensors and one progress sensor per account. */
export function buildDiscovery(accounts: string[], previous: string[] = []): DiscoveryMessage[] {
  const messages: DiscoveryMessage[] = [
    {
      topic: configTopic('instagram_status'),
      payload: {
        ...base('instagram_status', 'Instagram status'),
        value_template: '{{ value_json.status }}',
        json_attributes_topic: STATE_TOPIC,
        json_attributes_template: '{{ {"reason": value_json.reason} | tojson }}',
        device_class: 'enum',
        options: [...RUN_PHASES],
        icon: 'mdi:instagram',
      },
    },
    {
      topic: configTopic('instagram_progress'),
      payload: {
        ...base('instagram_progress', 'Instagram progress'),
        value_template: '{{ value_json.progress }}',
        unit_of_measurement: '%',
        state_class: 'measurement',
        suggested_display_precision: 1,
        icon: 'mdi:progress-download',
      },
    },
    {
      topic: configTopic('instagram_eta'),
      payload: {
        ...base('instagram_eta', 'Instagram ETA'),
        value_template: '{{ value_json.eta }}',
        device_class: 'timestamp',
      },
    },
    {
      topic: configTopic('instagram_time_remaining'),
      payload: {
        ...base('instagram_time_remaining', 'Instagram time remaining'),
        value_template: '{{ value_json.time_remaining }}',
        device_class: 'duration',
        unit_of_measurement: 'min',
        state_class: 'measurement',
        suggested_display_precision: 0,
      },
    },
    {
      topic: configTopic('instagram_done'),
      payload: {
        ...base('instagram_done', 'Instagram posts done'),
        value_template: '{{ value_json.done }}',
        state_class: 'measurement',
        icon: 'mdi:check-circle-outline',
      },
    },
    {
      topic: configTopic('instagram_total'),
      payload: {
        ...base('instagram_total', 'Instagram posts total'),
        value_template: '{{ value_json.total }}',
        state_class: 'measurement',
        icon: 'mdi:counter',
      },
    },
    {
      topic: configTopic('instagram_failed'),
      payload: {
        ...base('instagram_failed', 'Instagram posts failed'),
        value_template: '{{ value_json.failed }}',
        state_class: 'measurement',
        icon: 'mdi:alert-circle-outline',
      },
    },
    {
      topic: configTopic('instagram_accounts_failed'),
      payload: {
        ...base('instagram_accounts_failed', 'Instagram accounts failed'),
        value_template: '{{ value_json.accounts_failed }}',
        json_attributes_topic: STATE_TOPIC,
        json_attributes_template: '{{ {"failed_accounts": value_json.failed_accounts} | tojson }}',
        state_class: 'measurement',
        icon: 'mdi:account-alert',
      },
    },
    {
      topic: configTopic('instagram_current_account'),
      payload: {
        ...base('instagram_current_account', 'Instagram current account'),
        value_template: '{{ value_json.current_account }}',
        icon: 'mdi:account',
      },
    },
  ];

  for (const username of accounts) {
    const key = `instagram_account_${slug(username)}`;
    messages.push({
      topic: configTopic(key),
      payload: {
        ...base(key, `Instagram ${username} progress`),
        state_topic: accountTopic(username),
        value_template: '{{ value_json.progress }}',
        json_attributes_topic: accountTopic(username),
        unit_of_measurement: '%',
        state_class: 'measurement',
        suggested_display_precision: 1,
        icon: 'mdi:account-arrow-down',
      },
    });
  }
  // Accounts that were removed from the options: delete their entities.
  for (const username of previous) {
    if (accounts.includes(username)) continue;
    messages.push({ topic: configTopic(`instagram_account_${slug(username)}`), payload: null });
  }
  return messages;
}

/** The global state message. `eta`/`time_remaining` are `null` while unknown. */
export function buildState(snapshot: ProgressSnapshot): Record<string, unknown> {
  return {
    status: snapshot.phase,
    progress: snapshot.percent,
    eta: snapshot.etaAt,
    time_remaining: snapshot.etaMs === null ? null : Math.round(snapshot.etaMs / 60_000),
    done: snapshot.done,
    total: snapshot.total,
    failed: snapshot.failed,
    current_account: snapshot.currentAccount ?? 'none',
    accounts_failed: snapshot.failedAccounts.length,
    failed_accounts: snapshot.failedAccounts,
    reason: snapshot.stopReason,
  };
}

/** One account's state message (its value is the percentage, the rest attributes). */
export function buildAccountState(
  account: ProgressSnapshot['accounts'][number],
): Record<string, unknown> {
  return {
    progress: account.percent,
    username: account.username,
    done: account.done,
    total: account.total,
    failed: account.failed,
    already_archived: account.alreadyArchived,
    discovered: account.discovered,
    discovery_done: account.discoveryDone,
    error: account.error ?? null,
  };
}

interface SupervisorMqtt {
  data?: {
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    ssl?: boolean;
  };
}

/**
 * Where to publish. A configured `SA_MQTT_URL` wins (local runs); otherwise the
 * Supervisor's MQTT service. Returns `undefined`, with a reason to log, when
 * there is no broker.
 */
export async function resolveMqtt(
  manual: MqttCredentials | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ credentials?: MqttCredentials; reason?: string }> {
  if (manual) return { credentials: manual };
  const token = env.SUPERVISOR_TOKEN;
  if (!token) return { reason: 'no SA_MQTT_URL and not running under the Supervisor' };
  try {
    const api = env.SUPERVISOR_API ?? 'http://supervisor';
    const res = await fetchImpl(`${api}/services/mqtt`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { reason: `the Supervisor MQTT service answered HTTP ${res.status}` };
    const { data } = (await res.json()) as SupervisorMqtt;
    if (!data?.host) return { reason: 'the Supervisor MQTT service returned no host' };
    const scheme = data.ssl ? 'mqtts' : 'mqtt';
    const credentials: MqttCredentials = { url: `${scheme}://${data.host}:${data.port ?? 1883}` };
    if (data.username) credentials.username = data.username;
    if (data.password) credentials.password = data.password;
    return { credentials };
  } catch (err) {
    return { reason: `the Supervisor MQTT service is not available (${(err as Error).message})` };
  }
}

type Connect = (url: string, options: IClientOptions) => Promise<MqttClient>;

/** Publishes discovery once, then the state on every `publish` call. */
export class HaPublisher {
  private constructor(
    private readonly client: MqttClient,
    private readonly log: Logger,
  ) {}

  /**
   * Connect, announce the entities and mark the device online.
   *
   * @param accounts - Accounts to create a progress sensor for.
   * @param previous - Accounts of the previous run; the ones no longer listed are deleted.
   */
  static async connect(
    credentials: MqttCredentials,
    accounts: string[],
    previous: string[],
    log: Logger,
    connect: Connect = connectAsync,
  ): Promise<HaPublisher> {
    const client = await connect(credentials.url, {
      username: credentials.username,
      password: credentials.password,
      clientId: `social-archiver-${process.pid}`,
      will: { topic: AVAILABILITY_TOPIC, payload: Buffer.from('offline'), qos: 1, retain: true },
      connectTimeout: 15_000,
      reconnectPeriod: 5_000,
    });
    const publisher = new HaPublisher(client, log);
    for (const message of buildDiscovery(accounts, previous)) {
      await publisher.send(message.topic, message.payload === null ? '' : JSON.stringify(message.payload));
    }
    await publisher.send(AVAILABILITY_TOPIC, 'online');
    log.info('MQTT connected, Home Assistant sensors announced');
    return publisher;
  }

  private async send(topic: string, payload: string): Promise<void> {
    try {
      await this.client.publishAsync(topic, payload, { retain: true, qos: 1 });
    } catch (err) {
      this.log.warn(`publish to ${topic} failed: ${(err as Error).message}`);
    }
  }

  /** Publish the global state and one message per account. */
  async publish(snapshot: ProgressSnapshot): Promise<void> {
    await this.send(STATE_TOPIC, JSON.stringify(buildState(snapshot)));
    for (const account of snapshot.accounts) {
      await this.send(accountTopic(account.username), JSON.stringify(buildAccountState(account)));
    }
  }

  /**
   * Disconnect cleanly. A clean disconnect does not fire the last will, so the
   * sensors keep their final values after the run ends; `offline` only appears
   * when the addon dies without closing.
   */
  async close(): Promise<void> {
    await this.client.endAsync();
  }
}
