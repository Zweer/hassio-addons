/**
 * Instagram source backed by `@zweer/pixnoy-client`. A thin adapter: it turns
 * the client's pages and posts into the shapes the backlog runner needs, and
 * the client's typed errors into the two the runner reacts to.
 */

import {
  ByparrSolver,
  ChallengeError,
  type Post,
  PixnoyClient,
  PostNotFoundError,
  RateLimitError,
} from '@zweer/pixnoy-client';
import type { IngestItem } from '../types.js';
import type { Cursor, PostRef } from './state.js';

/** One page of an account's feed. */
export interface FeedPage {
  items: PostRef[];
  /** Where to continue; `null` on the last page. */
  next: Cursor | null;
}

/** What the backlog runner needs from a source (a fake in tests). */
export interface InstagramSource {
  /** Page through an account's feed, pausing between pages. */
  feed(username: string, cursor?: Cursor): AsyncIterable<FeedPage>;
  /** Load one post and return it ready to save (media download is lazy). */
  fetchItem(id: string): Promise<IngestItem>;
}

/** The post no longer exists on the site: do not retry. */
export class ItemUnavailableError extends Error {}

/** The site is rate limiting or challenging us: back off before the next post. */
export class SourceBusyError extends Error {}

/** The Cloudflare solver (Byparr) cannot be reached or keeps failing: stop the run. */
export class SolverUnavailableError extends Error {}

/** `ChallengeError`s that come from the solver itself rather than from Pixnoy. */
const SOLVER_FAILURE = /^Byparr solver (is unreachable|returned HTTP|returned a non-JSON)/;

/** Map a Pixnoy post to the source-agnostic item the storage writes. */
export function toIngestItem(
  post: Post,
  download: (url: string) => Promise<Uint8Array>,
): IngestItem {
  const stats: Record<string, number> = {};
  if (post.likeCount !== undefined) stats.likes = post.likeCount;
  if (post.commentCount !== undefined) stats.comments = post.commentCount;
  return {
    id: post.id,
    type: post.kind === 'carousel' ? 'sidecar' : post.kind,
    createdTime: post.takenAt?.toISOString() ?? '',
    caption: post.caption,
    stats,
    url: post.url,
    media: post.media.map((m) => ({ kind: m.kind, download: () => download(m.url) })),
    source: 'pixnoy',
  };
}

export interface PixnoyProviderOptions {
  byparrUrl: string;
  byparrTimeoutMs?: number;
  /** Pause between feed pages; unset → the client default (2.5-4 s). */
  pageDelayMs?: number;
  maxDownloadBytes?: number;
  /** Let Byparr render post pages without images, media and fonts (about 15% faster). */
  blockMedia?: boolean;
  /** Replace the client (tests). */
  client?: Pick<PixnoyClient, 'pages' | 'getPost' | 'downloadMedia'>;
}

export class PixnoyProvider implements InstagramSource {
  private readonly client: Pick<PixnoyClient, 'pages' | 'getPost' | 'downloadMedia'>;

  constructor(options: PixnoyProviderOptions) {
    this.client = options.client ?? new PixnoyClient({
      solver: new ByparrSolver({
        baseUrl: options.byparrUrl,
        ...(options.byparrTimeoutMs !== undefined ? { maxTimeoutMs: options.byparrTimeoutMs } : {}),
        ...(options.blockMedia ? { blockMedia: true } : {}),
      }),
      ...(options.pageDelayMs !== undefined ? { pageDelayMs: options.pageDelayMs } : {}),
      ...(options.maxDownloadBytes !== undefined
        ? { maxDownloadBytes: options.maxDownloadBytes }
        : {}),
    });
  }

  async *feed(username: string, cursor?: Cursor): AsyncIterable<FeedPage> {
    for await (const page of this.client.pages(username, cursor ? { cursor } : {})) {
      yield {
        items: page.items.map((p) => ({ id: p.id, kind: p.kind })),
        next: page.nextCursor,
      };
    }
  }

  async fetchItem(id: string): Promise<IngestItem> {
    let post: Post;
    try {
      post = await this.client.getPost(id);
    } catch (err) {
      if (err instanceof PostNotFoundError) throw new ItemUnavailableError(err.message);
      if (err instanceof ChallengeError && SOLVER_FAILURE.test(err.message)) {
        throw new SolverUnavailableError(err.message);
      }
      if (err instanceof RateLimitError || err instanceof ChallengeError) {
        throw new SourceBusyError(err.message);
      }
      throw err;
    }
    return toIngestItem(post, (url) => this.client.downloadMedia(url));
  }
}
