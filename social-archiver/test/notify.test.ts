import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordNotifier } from '../src/notify.js';
import type { SourceResult } from '../src/types.js';

const WEBHOOK = 'https://discord.local/webhook/abc';

function result(partial: Partial<SourceResult> & Pick<SourceResult, 'source' | 'target'>): SourceResult {
  return {
    bootstrap: false,
    newItems: 0,
    newMediaFiles: 0,
    previews: [],
    ...partial,
  };
}

interface Captured {
  content: string;
  /** Number of `files[n]` parts when the POST was multipart, else 0. */
  attachments: number;
}

/**
 * Stub global fetch. Captures every POST to the webhook — both plain-JSON
 * summaries and multipart summaries (with preview attachments) — recording the
 * `content` text and how many files were attached.
 */
function stubFetch() {
  const posts: Captured[] = [];
  const stub = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body;
    if (body instanceof FormData) {
      const payload = JSON.parse(String(body.get('payload_json') ?? '{}')) as { content?: string };
      let attachments = 0;
      for (const key of (body as FormData).keys()) {
        if (key.startsWith('files[')) attachments++;
      }
      posts.push({ content: payload.content ?? '', attachments });
    } else {
      const parsed = JSON.parse(String(body ?? '{}')) as { content?: string };
      posts.push({ content: parsed.content ?? '', attachments: 0 });
    }
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', stub);
  return { posts, contents: () => posts.map((p) => p.content) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DiscordNotifier.sendSummary formatting', () => {
  it('renders each query as its own bullet line, grouped by source', async () => {
    const { contents } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    await notifier.sendSummary(
      [
        result({ source: 'pinterest', target: 'corporate chic outfit', newItems: 50 }),
        result({ source: 'pinterest', target: 'power dressing woman', newItems: 48 }),
      ],
      false,
    );

    const summaries = contents();
    expect(summaries).toHaveLength(1);
    const lines = summaries[0].split('\n');
    expect(lines[0]).toBe('📥 Social Archiver — 98 nuovi elementi');
    expect(lines).toContain('Pinterest — 98:');
    expect(lines).toContain('• corporate chic outfit (50)');
    expect(lines).toContain('• power dressing woman (48)');
    // No comma-joined wall-of-text line.
    expect(summaries[0]).not.toContain('(50), ');
  });

  it('renders each error as its own bullet line under ⚠️ Errori:', async () => {
    const { contents } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    await notifier.sendSummary(
      [
        result({ source: 'pinterest', target: 'office outfit', newItems: 12 }),
        result({
          source: 'pinterest',
          target: 'short skirt office outfit',
          error: '[pinterest] csrftoken cookie missing from the Byparr session.',
        }),
      ],
      false,
    );

    const lines = contents()[0].split('\n');
    expect(lines).toContain('⚠️ Errori:');
    expect(lines).toContain(
      '• Pinterest/short skirt office outfit ([pinterest] csrftoken cookie missing from the Byparr session.)',
    );
    // The error list is not comma-joined on one line.
    const errorLines = lines.filter((l) => l.startsWith('• Pinterest/'));
    expect(errorLines).toHaveLength(1);
  });

  it('keeps the summary within the Discord length cap, marking truncation', async () => {
    const { contents } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    const many: SourceResult[] = Array.from({ length: 200 }, (_, i) =>
      result({ source: 'pinterest', target: `query number ${i} with a fairly long name`, newItems: i + 1 }),
    );

    await notifier.sendSummary(many, false);

    const summary = contents()[0];
    expect(summary.length).toBeLessThanOrEqual(1900);
    expect(summary).toContain('… (troncato)');
    // Whole lines are kept (no line cut mid-way): last content line is a bullet.
    const lines = summary.split('\n');
    expect(lines[lines.length - 1]).toBe('… (troncato)');
    expect(lines[lines.length - 2].startsWith('• ')).toBe(true);
  });

  it('attaches at most 10 real previews to a SINGLE summary post (no threads)', async () => {
    const { posts } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    // Create real temp files so readFile succeeds and attachments are counted.
    const dir = await mkdtemp(join(tmpdir(), 'notify-prev-'));
    const mk = async (n: number, prefix: string) => {
      const paths: string[] = [];
      for (let i = 0; i < n; i++) {
        const p = join(dir, `${prefix}${i}.jpg`);
        await writeFile(p, new Uint8Array([0xff, 0xd8, 0xff]));
        paths.push(p);
      }
      return paths;
    };
    const a = await mk(8, 'a');
    const b = await mk(8, 'b');

    await notifier.sendSummary(
      [
        result({ source: 'pinterest', target: 'alpha', newItems: 8, previews: a }),
        result({ source: 'pinterest', target: 'beta', newItems: 8, previews: b }),
      ],
      false,
    );

    await rm(dir, { recursive: true, force: true });

    // Exactly ONE request (no per-query threads), capped at 10 attachments.
    expect(posts).toHaveLength(1);
    expect(posts[0].attachments).toBe(10);
    expect(posts[0].content).toContain('📥 Social Archiver — 16 nuovi elementi');
  });

  it('posts a single plain-JSON message when there are no previews', async () => {
    const { posts } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    await notifier.sendSummary(
      [result({ source: 'pinterest', target: 'alpha', newItems: 3 })],
      false,
    );

    expect(posts).toHaveLength(1);
    expect(posts[0].attachments).toBe(0);
  });
});

describe('DiscordNotifier.sendSummary failures', () => {
  it('notifies on an errors-only run with failed item saves', async () => {
    const { contents } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    await notifier.sendSummary(
      [
        result({ source: 'instagram', target: 'x', failedItems: 2 }),
        result({ source: 'pinterest', target: 'abito', failedItems: 1 }),
      ],
      false,
    );

    expect(contents()).toHaveLength(1);
    expect(contents()[0]).toContain('⚠️ Errori:');
    expect(contents()[0]).toContain('• Instagram/x: 2 post non salvati');
    expect(contents()[0]).toContain('• Pinterest/abito: 1 pin non salvato');
  });

  it('lists accounts that recovered on a retry pass', async () => {
    const { contents } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    await notifier.sendSummary(
      [result({ source: 'instagram', target: 'y', newItems: 1, recovered: true })],
      false,
    );

    expect(contents()[0]).toContain('🔁 Recuperati al nuovo tentativo:');
    expect(contents()[0]).toContain('• Instagram/y');
  });

  it('stays silent when the only signal is a recovery with nothing new', async () => {
    const { posts } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);

    await notifier.sendSummary([result({ source: 'instagram', target: 'y', recovered: true })], false);

    expect(posts).toHaveLength(0);
  });

  it('keeps the error section when a long new-items list overflows the cap', async () => {
    const { contents } = stubFetch();
    const notifier = new DiscordNotifier(WEBHOOK);
    const many = Array.from({ length: 200 }, (_, i) =>
      result({ source: 'pinterest', target: `query number ${i} with a long name`, newItems: 1 }),
    );

    await notifier.sendSummary(
      [...many, result({ source: 'instagram', target: 'x', failedItems: 3 })],
      false,
    );

    const text = contents()[0];
    expect(text.length).toBeLessThanOrEqual(1900);
    expect(text).toContain('… (troncato)');
    expect(text).toContain('• Instagram/x: 3 post non salvati');
  });
});

describe('DiscordNotifier.sendDiscovery', () => {
  it('sends the posts to download, the estimate and the skipped accounts', async () => {
    const { contents } = stubFetch();

    await new DiscordNotifier(WEBHOOK).sendDiscovery(
      {
        toDownload: 8309,
        alreadyArchived: 12,
        accounts: 3,
        failedAccounts: [{ username: 'gone', error: 'Profile unavailable (403)' }],
        etaMs: (19 * 60 + 40) * 60_000,
        etaAt: '2026-12-24 10:26',
      },
      false,
    );

    const [msg] = contents();
    expect(msg).toContain('scoperta finita su 3 account. 8309 post da scaricare (12 già in archivio)');
    expect(msg).toContain('~19h 40m (fine verso 2026-12-24 10:26)');
    expect(msg).toContain('• gone (Profile unavailable (403))');
  });

  it('stays silent on a quiet daily run unless notify_empty', async () => {
    const { contents } = stubFetch();
    const quiet = { toDownload: 0, alreadyArchived: 50, accounts: 1, failedAccounts: [] };

    await new DiscordNotifier(WEBHOOK).sendDiscovery(quiet, false);
    expect(contents()).toEqual([]);

    await new DiscordNotifier(WEBHOOK).sendDiscovery(quiet, true);
    expect(contents()).toHaveLength(1);
    expect(contents()[0]).not.toContain('Tempo stimato');
  });
});

describe('DiscordNotifier.sendSummary run notes', () => {
  it('reports an early stop, a SIGTERM and the posts left, even with nothing new', async () => {
    const { contents } = stubFetch();

    const sent = await new DiscordNotifier(WEBHOOK).sendSummary([], false, {
      stopReason: 'Byparr is not reachable',
      stopped: true,
      left: 120,
    });

    expect(sent).toBe(true);
    const [msg] = contents();
    expect(msg).toContain('download fermato in anticipo: Byparr is not reachable');
    expect(msg).toContain('giro interrotto (SIGTERM)');
    expect(msg).toContain('120 post da scaricare al prossimo giro');
  });

  it('returns false when it stays silent', async () => {
    stubFetch();

    expect(await new DiscordNotifier(WEBHOOK).sendSummary([], false)).toBe(false);
  });
});

describe('DiscordNotifier with the Shopify source', () => {
  it('sends the discovery with products, images and the estimate', async () => {
    const { contents } = stubFetch();

    await new DiscordNotifier(WEBHOOK).sendDiscovery(
      {
        source: 'shopify',
        toDownload: 1677,
        images: 21800,
        alreadyArchived: 0,
        accounts: 1,
        failedAccounts: [{ username: 'broken.example.com', error: 'Cloudflare challenge' }],
        etaMs: 2.5 * 3600_000,
        etaAt: '2026-12-24 13:10',
      },
      false,
    );

    const [msg] = contents();
    expect(msg).toContain('🔎 Shopify: scoperta finita su 1 negozi. 1677 prodotti da scaricare (21800 immagini) (0 già in archivio).');
    expect(msg).toContain('~2h 30m (fine verso 2026-12-24 13:10)');
    expect(msg).toContain('⚠ Negozi saltati in questo giro:');
    expect(msg).toContain('• broken.example.com (Cloudflare challenge)');
  });

  it('lists a shop in the run summary and names its failures in Italian', async () => {
    const { contents } = stubFetch();

    await new DiscordNotifier(WEBHOOK).sendSummary(
      [
        result({ source: 'shopify', target: 'zuiki.it', newItems: 12, newMediaFiles: 40, failedItems: 2 }),
        result({ source: 'shopify', target: 'one.example.com', failedItems: 1 }),
      ],
      false,
    );

    const [msg] = contents();
    expect(msg).toContain('Shopify — 12:');
    expect(msg).toContain('• zuiki.it (12)');
    expect(msg).toContain('Shopify/zuiki.it: 2 prodotti non salvati');
    expect(msg).toContain('Shopify/one.example.com: 1 prodotto non salvato');
  });

  it('reports the notes of Instagram and Shopify side by side', async () => {
    const { contents } = stubFetch();

    await new DiscordNotifier(WEBHOOK).sendSummary([], false, [
      { stopReason: 'Byparr is not reachable', left: 10 },
      { source: 'shopify', stopReason: 'the CDN refused 20 requests in a row', left: 300, stopped: true },
    ]);

    const [msg] = contents();
    expect(msg).toContain('⛔ Instagram: download fermato in anticipo: Byparr is not reachable');
    expect(msg).toContain('⏳ Instagram: 10 post da scaricare al prossimo giro.');
    expect(msg).toContain('⏹ Shopify: giro interrotto (SIGTERM)');
    expect(msg).toContain('⛔ Shopify: download fermato in anticipo: the CDN refused 20 requests in a row');
    expect(msg).toContain('⏳ Shopify: 300 prodotti da scaricare al prossimo giro.');
  });
});
