import {
  ByparrSolver,
  type Post,
  StoryNavigationClient,
  type StoryNavigationClientOptions,
} from '@zweer/storynavigation-client';
import type { IngestCollection, IngestMedia, IngestProvider } from '../types.js';

const MONTHS: Record<string, string> = {
  january: '01',
  february: '02',
  march: '03',
  april: '04',
  may: '05',
  june: '06',
  july: '07',
  august: '08',
  september: '09',
  october: '10',
  november: '11',
  december: '12',
};

/**
 * Convert StoryNavigation's human date ("26 June 2026 18:57:05") to ISO-8601
 * ("2026-06-26T18:57:05"). Falls back to the raw string if it doesn't parse.
 */
export function toIso(human: string): string {
  const m = human.trim().match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+(\d{2}:\d{2}:\d{2})$/);
  if (!m) return human;
  const [, day, monthName, year, time] = m;
  const month = MONTHS[monthName.toLowerCase()];
  if (!month) return human;
  return `${year}-${month}-${day.padStart(2, '0')}T${time}`;
}

/** Build the ordered media list for a post, with lazy byte downloads. */
function mediaFor(client: StoryNavigationClient, post: Post): IngestMedia[] {
  switch (post.type) {
    case 'image':
      return [{ kind: 'image', download: () => client.downloadImage(post.thumbnailUrl) }];
    case 'video': {
      if (!post.videoUrl) {
        // Defensive: a video post without a videoUrl — fall back to the cover.
        return [{ kind: 'image', download: () => client.downloadImage(post.thumbnailUrl) }];
      }
      const videoUrl = post.videoUrl;
      return [{ kind: 'video', download: () => client.downloadVideo(videoUrl) }];
    }
    case 'sidecar':
      return post.sidecarItems.map((slide) => ({
        kind: 'image' as const,
        download: () => client.downloadImage(slide.display_url),
      }));
    default:
      return [];
  }
}

export interface InstagramProviderOptions {
  maxDownloadBytes?: number;
  byparrUrl?: string;
  byparrTimeoutMs?: number;
  /** Per-request timeout (ms) for the first attempt (client default: 30000). */
  timeoutMs?: number;
  /** Retries for transient failures, including HTTP 500 (client default: 2). */
  maxRetries?: number;
}

/** Per-retry timeout multiplier: attempt n waits `timeoutMs * 1.5 ** n`. */
const TIMEOUT_GROWTH = 1.5;

/**
 * Instagram source backed by `@zweer/storynavigation-client`. `kind: 'account'`
 * — its `fetch(target)` takes a public username and returns a collection of
 * that account's latest posts (StoryNavigation exposes the latest ~12).
 */
export class InstagramProvider implements IngestProvider {
  readonly name = 'instagram';
  readonly kind = 'account' as const;
  private readonly client: StoryNavigationClient;

  constructor(options: InstagramProviderOptions = {}) {
    // StoryNavigation is slow and flaky: get-user-medias sometimes answers 500
    // before succeeding on retry, and calls can take 20-90s.
    const clientOptions: StoryNavigationClientOptions = {
      retryServerErrors: true,
      timeoutGrowth: TIMEOUT_GROWTH,
    };
    if (options.timeoutMs !== undefined) clientOptions.timeoutMs = options.timeoutMs;
    if (options.maxRetries !== undefined) clientOptions.maxRetries = options.maxRetries;
    if (options.maxDownloadBytes !== undefined) {
      clientOptions.maxDownloadBytes = options.maxDownloadBytes;
    }
    if (options.byparrUrl !== undefined) {
      // `byparrUrl` builds a ByparrSolver with the client's default 60s solve
      // timeout. When a longer timeout is requested (slow cold-start solve),
      // construct the ByparrSolver explicitly so we can raise `maxTimeoutMs`.
      if (options.byparrTimeoutMs !== undefined) {
        clientOptions.solver = new ByparrSolver({
          baseUrl: options.byparrUrl,
          maxTimeoutMs: options.byparrTimeoutMs,
        });
      } else {
        clientOptions.byparrUrl = options.byparrUrl;
      }
    }
    this.client = new StoryNavigationClient(clientOptions);
  }

  async fetch(userName: string): Promise<IngestCollection> {
    const posts = await this.client.getUserMedias(userName);
    const items = posts.map((post) => ({
      id: post.id,
      type: post.type,
      createdTime: toIso(post.createdTime),
      caption: post.caption,
      stats: { likes: post.likesCount, comments: post.commentsCount },
      url: `https://www.instagram.com/p/${post.id}/`,
      media: mediaFor(this.client, post),
      source: this.name,
    }));
    // Instagram has no related searches: `related` stays undefined.
    return { items };
  }
}
