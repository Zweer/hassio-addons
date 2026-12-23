import { basename } from 'node:path';
import { readFile } from 'node:fs/promises';
import { getLogger } from './log.js';
import type { SourceResult } from './types.js';

const log = getLogger('discord');

const MAX_MESSAGE = 1900; // stay under Discord's 2000-char limit
// Discord accepts at most 10 attachments per message. Attach a few sample
// previews to the summary message itself (option 4) rather than opening a
// thread per query — a webhook cannot create threads in a normal text channel,
// which made the old per-query thread posts fail with HTTP 400.
const MAX_SUMMARY_PREVIEWS = 10;

/** Human label for a source key. */
function sourceLabel(source: string): string {
  if (source === 'instagram') return 'Instagram';
  if (source === 'pinterest') return 'Pinterest';
  if (source === 'shopify') return 'Shopify';
  return source;
}

/** Extra facts about a backlog run (Instagram or Shopify) for the final summary. */
export interface RunNotes {
  /** Which source these notes are about. Defaults to `instagram`. */
  source?: 'instagram' | 'shopify';
  /** Why the download stopped early (safety switch, Byparr). */
  stopReason?: string;
  /** Stopped by SIGTERM. */
  stopped?: boolean;
  /** Posts (or products) left for a later run. */
  left?: number;
}

function runNoteLines(runs: RunNotes[]): string[] {
  const lines: string[] = [];
  for (const run of runs) {
    const label = sourceLabel(run.source ?? 'instagram');
    const noun = run.source === 'shopify' ? 'prodotti' : 'post';
    if (run.stopped) lines.push(`⏹ ${label}: giro interrotto (SIGTERM), riprende al prossimo avvio.`);
    if (run.stopReason) lines.push(`⛔ ${label}: download fermato in anticipo: ${run.stopReason}`);
    if ((run.left ?? 0) > 0) lines.push(`⏳ ${label}: ${run.left} ${noun} da scaricare al prossimo giro.`);
  }
  return lines;
}

/** What the discovery found, for the end-of-discovery message. */
export interface DiscoveryNotice {
  /** Defaults to `instagram`. */
  source?: 'instagram' | 'shopify';
  /** Posts (Instagram) or products (Shopify) to download. */
  toDownload: number;
  alreadyArchived: number;
  /** Accounts (Instagram) or shops (Shopify) walked. */
  accounts: number;
  failedAccounts: Array<{ username: string; error: string }>;
  /** Images to download (Shopify only): the real size of the job. */
  images?: number;
  /** Estimated time to download everything; `undefined` when unknown. */
  etaMs?: number;
  /** Expected finish, already formatted as local time. */
  etaAt?: string;
}

/** `3h 12m`, `45m`, `20s`. */
function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export class DiscordNotifier {
  constructor(private readonly webhookUrl: string) {}

  /**
   * Post the summary message, optionally with a few image previews attached to
   * the SAME message. Uses multipart when there are previews, plain JSON
   * otherwise. One request, no threads — so it works in any channel type.
   */
  private async postSummary(content: string, imagePaths: string[]): Promise<void> {
    const text = content.slice(0, MAX_MESSAGE);

    if (imagePaths.length === 0) {
      const res = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
      });
      if (!res.ok) log.warn(`summary post failed: HTTP ${res.status}`);
      return;
    }

    const form = new FormData();
    form.append('payload_json', JSON.stringify({ content: text }));
    let attached = 0;
    for (let i = 0; i < imagePaths.length; i++) {
      try {
        const bytes = await readFile(imagePaths[i]);
        form.append(
          `files[${attached}]`,
          new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }),
          basename(imagePaths[i]),
        );
        attached++;
      } catch {
        // preview file missing — skip it
      }
    }
    // If every preview file was unreadable, fall back to a plain text post.
    if (attached === 0) {
      const res = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
      });
      if (!res.ok) log.warn(`summary post failed: HTTP ${res.status}`);
      return;
    }

    const res = await fetch(this.webhookUrl, { method: 'POST', body: form });
    if (!res.ok) log.warn(`summary post failed: HTTP ${res.status}`);
  }

  /**
   * Pick up to `MAX_SUMMARY_PREVIEWS` preview images across all targets,
   * round-robin so no single target dominates the sample.
   */
  private pickPreviews(withNew: SourceResult[]): string[] {
    const picked: string[] = [];
    for (let round = 0; picked.length < MAX_SUMMARY_PREVIEWS; round++) {
      let addedThisRound = false;
      for (const r of withNew) {
        if (r.previews.length > round) {
          picked.push(r.previews[round]);
          addedThisRound = true;
          if (picked.length >= MAX_SUMMARY_PREVIEWS) break;
        }
      }
      if (!addedThisRound) break; // no target has more previews at this depth
    }
    return picked;
  }

  /**
   * Join the summary into a single message that fits `MAX_MESSAGE`. `tail`
   * (errors, recoveries) is what the user most needs to see, so on overflow the
   * `head` (new items) is shortened first; the tail only gets cut when it alone
   * exceeds its own share. Whole lines are kept, then a truncation marker.
   */
  private capSummary(head: string[], tail: string[]): string {
    const lines = [...head, ...tail];
    const full = lines.join('\n');
    if (full.length <= MAX_MESSAGE) return full;

    const marker = '… (troncato)';
    const fit = (list: string[], budget: number): string[] => {
      const kept: string[] = [];
      let used = 0;
      for (const line of list) {
        const addition = kept.length === 0 ? line.length : line.length + 1; // +1 for "\n"
        if (used + addition > budget) break;
        kept.push(line);
        used += addition;
      }
      return kept;
    };

    const tailBudget = Math.max(800, MAX_MESSAGE - head.join('\n').length - 20);
    const keptTail = fit(tail, Math.min(tailBudget, MAX_MESSAGE - marker.length - 1));
    const tailLen = keptTail.join('\n').length;
    const headBudget = MAX_MESSAGE - marker.length - 2 - tailLen;
    const keptHead = fit(head, headBudget);
    const cut = keptHead.length < head.length || keptTail.length < tail.length;
    const out = [...keptHead, ...(cut ? [marker] : []), ...keptTail];
    // Guarantee progress even if the very first line is pathologically long.
    if (keptHead.length + keptTail.length === 0) return full.slice(0, MAX_MESSAGE);
    return out.join('\n');
  }

  /**
   * Instagram discovery is over: say how much there is to download and how
   * long it should take. Silent when there is nothing to download and no
   * account failed (the usual daily run), unless `notifyEmpty`.
   */
  async sendDiscovery(notice: DiscoveryNotice, notifyEmpty: boolean): Promise<void> {
    if (notice.toDownload === 0 && notice.failedAccounts.length === 0 && !notifyEmpty) return;
    const shopify = notice.source === 'shopify';
    const images = shopify && notice.images !== undefined ? ` (${notice.images} immagini)` : '';
    const lines = [
      shopify
        ? `🔎 Shopify: scoperta finita su ${notice.accounts} negozi. ` +
          `${notice.toDownload} prodotti da scaricare${images} (${notice.alreadyArchived} già in archivio).`
        : `🔎 Instagram: scoperta finita su ${notice.accounts} account. ` +
          `${notice.toDownload} post da scaricare (${notice.alreadyArchived} già in archivio).`,
    ];
    if (notice.toDownload > 0 && notice.etaMs !== undefined) {
      lines.push(`⏱ Tempo stimato: ~${duration(notice.etaMs)}${notice.etaAt ? ` (fine verso ${notice.etaAt})` : ''}.`);
    }
    if (notice.failedAccounts.length > 0) {
      lines.push(shopify ? '⚠ Negozi saltati in questo giro:' : '⚠ Account saltati in questo giro:');
      for (const f of notice.failedAccounts) lines.push(`• ${f.username} (${f.error})`);
    }
    await this.postSummary(this.capSummary(lines, []), []);
  }

  /**
   * Send the run summary across all sources.
   * - Nothing new and no errors → silent (unless `notifyEmpty`).
   * - Otherwise → ONE summary message grouped by source, with a few sample
   *   preview images attached to that same message (no threads).
   */
  async sendSummary(
    results: SourceResult[],
    notifyEmpty: boolean,
    run: RunNotes | RunNotes[] = {},
  ): Promise<boolean> {
    const withNew = results.filter((r) => r.newItems > 0);
    const errored = results.filter((r) => r.error);
    const partial = results.filter((r) => !r.error && (r.failedItems ?? 0) > 0);
    const recovered = results.filter((r) => r.recovered);
    const totalNew = withNew.reduce((sum, r) => sum + r.newItems, 0);

    const notes = runNoteLines(Array.isArray(run) ? run : [run]);
    if (
      totalNew === 0 &&
      errored.length === 0 &&
      partial.length === 0 &&
      notes.length === 0 &&
      !notifyEmpty
    ) {
      return false; // silent
    }

    // ─── Summary message, grouped by source ───
    // Each query and each error is its own bullet line (not comma-joined) so
    // the summary reads as a list rather than a wall of text.
    const lines: string[] = [];
    if (totalNew === 0) {
      lines.push('📭 Social Archiver: nessuna novità.');
    } else {
      const bySource = new Map<string, SourceResult[]>();
      for (const r of withNew) {
        const list = bySource.get(r.source) ?? [];
        list.push(r);
        bySource.set(r.source, list);
      }
      lines.push(`📥 Social Archiver — ${totalNew} nuovi elementi`);
      for (const [source, list] of bySource) {
        const count = list.reduce((s, r) => s + r.newItems, 0);
        lines.push(`${sourceLabel(source)} — ${count}:`);
        for (const r of list) {
          lines.push(`• ${r.target} (${r.newItems})`);
        }
      }
    }
    // Tail: what went wrong (and what recovered) — protected from truncation.
    const tail: string[] = [];
    const failedLine = (r: SourceResult): string => {
      const n = r.failedItems ?? 0;
      const noun = r.source === 'pinterest' ? 'pin' : r.source === 'shopify' ? 'prodotto' : 'post';
      const plural = r.source === 'shopify' ? (n === 1 ? 'prodotto' : 'prodotti') : noun;
      return `${sourceLabel(r.source)}/${r.target}: ${n} ${plural} non ${n === 1 ? 'salvato' : 'salvati'}`;
    };
    const failing = results.filter((r) => r.error || (r.failedItems ?? 0) > 0);
    if (failing.length > 0) {
      tail.push('⚠️ Errori:');
      for (const r of failing) {
        if (r.error) tail.push(`• ${sourceLabel(r.source)}/${r.target} (${r.error})`);
        if ((r.failedItems ?? 0) > 0) tail.push(`• ${failedLine(r)}`);
      }
    }
    tail.push(...notes);
    if (recovered.length > 0) {
      tail.push('🔁 Recuperati al nuovo tentativo:');
      for (const r of recovered) tail.push(`• ${sourceLabel(r.source)}/${r.target}`);
    }

    // A few sample previews attached to the summary message itself.
    const previews = this.pickPreviews(withNew);
    await this.postSummary(this.capSummary(lines, tail), previews);
    return true;
  }
}
