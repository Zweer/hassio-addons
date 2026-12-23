/**
 * Home Assistant sensors for the backlog runners (Instagram, Shopify), over MQTT discovery.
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
const DISCOVERY_PREFIX = 'homeassistant';

const DEVICE = {
  identifiers: ['social_archiver'],
  name: 'Social Archiver',
  manufacturer: 'Zweer',
  model: 'Multi-source archiver',
};

/**
 * How a source names its sensors. The backlog runners (Instagram, Shopify)
 * share the progress tracker, so they share the sensors too: only the words
 * and the entity ids differ.
 */
export interface HaProfile {
  /** Topic and entity-id prefix: `instagram`, `shopify`. */
  key: string;
  /** Display name: `Instagram`. */
  label: string;
  /** What is downloaded: `posts`, `products`. */
  items: string;
  /** What is walked: `account`, `shop`. */
  unit: string;
  icon: string;
  unitIcon: string;
}

export const INSTAGRAM_PROFILE: HaProfile = {
  key: 'instagram',
  label: 'Instagram',
  items: 'posts',
  unit: 'account',
  icon: 'mdi:instagram',
  unitIcon: 'mdi:account-arrow-down',
};

export const SHOPIFY_PROFILE: HaProfile = {
  key: 'shopify',
  label: 'Shopify',
  items: 'products',
  unit: 'shop',
  icon: 'mdi:shopping',
  unitIcon: 'mdi:store-arrow-down',
};

const stateTopic = (profile: HaProfile): string => `${BASE}/${profile.key}/state`;

export interface MqttCredentials {
  url: string;
  username?: string;
  password?: string;
}

/** Topic-safe, entity-id-safe form of an Instagram username. */
export function slug(username: string): string {
  return username.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

const accountTopic = (username: string, profile: HaProfile = INSTAGRAM_PROFILE): string =>
  `${BASE}/${profile.key}/account/${slug(username)}`;
const configTopic = (key: string): string =>
  `${DISCOVERY_PREFIX}/sensor/social_archiver/${key}/config`;

interface DiscoveryMessage {
  topic: string;
  /** `null` → publish an empty retained payload, which deletes the entity. */
  payload: Record<string, unknown> | null;
}

const base = (profile: HaProfile, key: string, name: string): Record<string, unknown> => ({
  name,
  unique_id: `social_archiver_${key}`,
  has_entity_name: true,
  device: DEVICE,
  availability_topic: AVAILABILITY_TOPIC,
  state_topic: stateTopic(profile),
});

/** Discovery configs for the global sensors and one progress sensor per account. */
export function buildDiscovery(
  accounts: string[],
  previous: string[] = [],
  profile: HaProfile = INSTAGRAM_PROFILE,
): DiscoveryMessage[] {
  const { key: k, label } = profile;
  const state = stateTopic(profile);
  const messages: DiscoveryMessage[] = [
    {
      topic: configTopic(`${k}_status`),
      payload: {
        ...base(profile, `${k}_status`, `${label} status`),
        value_template: '{{ value_json.status }}',
        json_attributes_topic: state,
        json_attributes_template: '{{ {"reason": value_json.reason} | tojson }}',
        device_class: 'enum',
        options: [...RUN_PHASES],
        icon: profile.icon,
      },
    },
    {
      topic: configTopic(`${k}_progress`),
      payload: {
        ...base(profile, `${k}_progress`, `${label} progress`),
        value_template: '{{ value_json.progress }}',
        unit_of_measurement: '%',
        state_class: 'measurement',
        suggested_display_precision: 1,
        icon: 'mdi:progress-download',
      },
    },
    {
      topic: configTopic(`${k}_eta`),
      payload: {
        ...base(profile, `${k}_eta`, `${label} ETA`),
        value_template: '{{ value_json.eta }}',
        device_class: 'timestamp',
      },
    },
    {
      topic: configTopic(`${k}_time_remaining`),
      payload: {
        ...base(profile, `${k}_time_remaining`, `${label} time remaining`),
        value_template: '{{ value_json.time_remaining }}',
        device_class: 'duration',
        unit_of_measurement: 'min',
        state_class: 'measurement',
        suggested_display_precision: 0,
      },
    },
    {
      topic: configTopic(`${k}_done`),
      payload: {
        ...base(profile, `${k}_done`, `${label} ${profile.items} done`),
        value_template: '{{ value_json.done }}',
        state_class: 'measurement',
        icon: 'mdi:check-circle-outline',
      },
    },
    {
      topic: configTopic(`${k}_total`),
      payload: {
        ...base(profile, `${k}_total`, `${label} ${profile.items} total`),
        value_template: '{{ value_json.total }}',
        state_class: 'measurement',
        icon: 'mdi:counter',
      },
    },
    {
      topic: configTopic(`${k}_failed`),
      payload: {
        ...base(profile, `${k}_failed`, `${label} ${profile.items} failed`),
        value_template: '{{ value_json.failed }}',
        state_class: 'measurement',
        icon: 'mdi:alert-circle-outline',
      },
    },
    {
      topic: configTopic(`${k}_${profile.unit}s_failed`),
      payload: {
        ...base(profile, `${k}_${profile.unit}s_failed`, `${label} ${profile.unit}s failed`),
        value_template: '{{ value_json.accounts_failed }}',
        json_attributes_topic: state,
        json_attributes_template: '{{ {"failed_accounts": value_json.failed_accounts} | tojson }}',
        state_class: 'measurement',
        icon: 'mdi:account-alert',
      },
    },
    {
      topic: configTopic(`${k}_current_${profile.unit}`),
      payload: {
        ...base(profile, `${k}_current_${profile.unit}`, `${label} current ${profile.unit}`),
        value_template: '{{ value_json.current_account }}',
        icon: 'mdi:account',
      },
    },
  ];

  for (const username of accounts) {
    const key = `${k}_${profile.unit}_${slug(username)}`;
    messages.push({
      topic: configTopic(key),
      payload: {
        ...base(profile, key, `${label} ${username} progress`),
        state_topic: accountTopic(username, profile),
        value_template: '{{ value_json.progress }}',
        json_attributes_topic: accountTopic(username, profile),
        unit_of_measurement: '%',
        state_class: 'measurement',
        suggested_display_precision: 1,
        icon: profile.unitIcon,
      },
    });
  }
  // Accounts that were removed from the options: delete their entities.
  for (const username of previous) {
    if (accounts.includes(username)) continue;
    messages.push({ topic: configTopic(`${k}_${profile.unit}_${slug(username)}`), payload: null });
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
    private readonly profile: HaProfile,
  ) {}

  /**
   * Connect, announce the entities and mark the device online.
   *
   * @param accounts - Accounts (or shops) to create a progress sensor for.
   * @param previous - Accounts of the previous run; the ones no longer listed are deleted.
   */
  static async connect(
    credentials: MqttCredentials,
    accounts: string[],
    previous: string[],
    log: Logger,
    connect: Connect = connectAsync,
    profile: HaProfile = INSTAGRAM_PROFILE,
  ): Promise<HaPublisher> {
    const client = await connect(credentials.url, {
      username: credentials.username,
      password: credentials.password,
      clientId: `social-archiver-${profile.key}-${process.pid}`,
      will: { topic: AVAILABILITY_TOPIC, payload: Buffer.from('offline'), qos: 1, retain: true },
      connectTimeout: 15_000,
      reconnectPeriod: 5_000,
    });
    const publisher = new HaPublisher(client, log, profile);
    for (const message of buildDiscovery(accounts, previous, profile)) {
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
    await this.send(stateTopic(this.profile), JSON.stringify(buildState(snapshot)));
    for (const account of snapshot.accounts) {
      await this.send(accountTopic(account.username, this.profile), JSON.stringify(buildAccountState(account)));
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
