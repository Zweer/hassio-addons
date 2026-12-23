import { ChallengeError, type Post, PostNotFoundError, RateLimitError } from '@zweer/pixnoy-client';
import { describe, expect, it, vi } from 'vitest';
import {
  ItemUnavailableError,
  PixnoyProvider,
  SolverUnavailableError,
  SourceBusyError,
  toIngestItem,
} from '../../src/instagram/provider.js';

const post = (overrides: Partial<Post> = {}): Post => ({
  id: '6713595533501513216159',
  kind: 'carousel',
  url: 'https://www.pixnoy.com/it/post/6713595533501513216159/',
  username: 'nasa',
  caption: 'Hello\n#tag',
  captionHtml: 'Hello<br>#tag',
  media: [
    { kind: 'image', url: 'https://cdn.test/1.jpg', pk: '1' },
    { kind: 'video', url: 'https://cdn.test/2.mp4' },
  ],
  mediaPks: ['1'],
  takenAt: new Date('2026-12-22T17:55:20.804Z'),
  takenAtSource: 'mediaPk',
  likeCount: 420,
  commentCount: 7,
  ...overrides,
});

describe('toIngestItem', () => {
  it('maps a Pixnoy post to a pixnoy-sourced item keyed by the Pixnoy id', async () => {
    const downloaded: string[] = [];

    const item = toIngestItem(post(), async (url) => {
      downloaded.push(url);
      return new Uint8Array([1]);
    });

    expect(item).toMatchObject({
      id: '6713595533501513216159',
      type: 'sidecar',
      createdTime: '2026-12-22T17:55:20.804Z',
      caption: 'Hello\n#tag',
      stats: { likes: 420, comments: 7 },
      url: 'https://www.pixnoy.com/it/post/6713595533501513216159/',
      source: 'pixnoy',
    });
    expect(item.media.map((m) => m.kind)).toEqual(['image', 'video']);
    expect(downloaded).toEqual([]); // lazy: nothing fetched until the storage asks
    await item.media[1].download();
    expect(downloaded).toEqual(['https://cdn.test/2.mp4']);
  });

  it('keeps photo and video types, omits missing stats, tolerates a missing date', () => {
    const photo = toIngestItem(
      post({ kind: 'image', likeCount: undefined, commentCount: undefined, takenAt: undefined }),
      async () => new Uint8Array(),
    );

    expect(photo.type).toBe('image');
    expect(photo.stats).toEqual({});
    expect(photo.createdTime).toBe('');
    expect(toIngestItem(post({ kind: 'video' }), async () => new Uint8Array()).type).toBe('video');
  });
});

function provider(client: Partial<ConstructorParameters<typeof PixnoyProvider>[0]['client'] & object>): PixnoyProvider {
  return new PixnoyProvider({ byparrUrl: 'http://byparr', client: client as never });
}

describe('PixnoyProvider', () => {
  it('pages the feed, resuming from a cursor', async () => {
    const calls: unknown[] = [];
    const p = provider({
      async *pages(username: string, options?: unknown) {
        calls.push([username, options]);
        yield {
          profile: { username, userId: '1', id2: '2' },
          items: [{ id: 'a', kind: 'image', caption: '', thumbnailUrl: '', url: '' }],
          nextCursor: { next: 'n', userId: '1', id2: '2' },
        };
      },
    } as never);
    const cursor = { next: 'x', userId: '1', id2: '2' };

    const pages = [];
    for await (const page of p.feed('nasa', cursor)) pages.push(page);

    expect(calls).toEqual([['nasa', { cursor }]]);
    expect(pages).toEqual([
      { items: [{ id: 'a', kind: 'image' }], next: { next: 'n', userId: '1', id2: '2' } },
    ]);
  });

  it('maps client errors to the two the runner understands', async () => {
    const failing = (error: Error): PixnoyProvider =>
      provider({ getPost: async () => Promise.reject(error) } as never);

    await expect(failing(new PostNotFoundError('1')).fetchItem('1')).rejects.toThrow(
      ItemUnavailableError,
    );
    await expect(failing(new RateLimitError('u')).fetchItem('1')).rejects.toThrow(SourceBusyError);
    await expect(failing(new ChallengeError()).fetchItem('1')).rejects.toThrow(SourceBusyError);
    await expect(failing(new Error('disk')).fetchItem('1')).rejects.toThrow('disk');
  });

  it('tells a dead Byparr apart from a Pixnoy challenge', async () => {
    const failing = (error: Error): PixnoyProvider =>
      provider({ getPost: async () => Promise.reject(error) } as never);

    for (const message of [
      'Byparr solver is unreachable',
      'Byparr solver returned HTTP 502',
      'Byparr solver returned a non-JSON body',
    ]) {
      await expect(failing(new ChallengeError(message, 'u')).fetchItem('1')).rejects.toThrow(
        SolverUnavailableError,
      );
    }
    await expect(
      failing(new ChallengeError('Byparr solver failed: timeout', 'u')).fetchItem('1'),
    ).rejects.toThrow(SourceBusyError);
  });

  it('downloads media through the client', async () => {
    const p = provider({
      getPost: async () => post(),
      downloadMedia: async (url: string) => new TextEncoder().encode(url),
    } as never);

    const item = await p.fetchItem('1');

    expect(new TextDecoder().decode(await item.media[0].download())).toBe('https://cdn.test/1.jpg');
  });
});

describe('PixnoyProvider with the real client', () => {
  const page = [
    '<div class="post w"><div class="username"><h2><a href="/it/profile/nasa/">@nasa</a></h2></div>',
    '<div class="view"><a class="downbtn" href="https://scontent.cdninstagram.com/v/1.jpg?ig_cache_key=NDA1NzkyMjg0MjMwNTI0NDIwMw%3D%3D.3&amp;dl=1"></a></div>',
    '<div class="meta"><div class="sum_full">hi</div></div></div>',
  ].join('');

  async function byparrBody(blockMedia: boolean | undefined): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    const fake = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return Response.json({
        status: 'ok',
        solution: { status: 200, userAgent: 'UA', cookies: [], response: page },
      });
    });
    vi.stubGlobal('fetch', fake);
    try {
      const p = new PixnoyProvider({
        byparrUrl: 'http://byparr.test:8191',
        ...(blockMedia === undefined ? {} : { blockMedia }),
      });
      const item = await p.fetchItem('1');
      expect(item.media).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
    return body;
  }

  it('asks Byparr to block media when enabled, and not otherwise', async () => {
    expect(await byparrBody(true)).toMatchObject({ cmd: 'request.get', blockMedia: true });
    expect(await byparrBody(false)).not.toHaveProperty('blockMedia');
    expect(await byparrBody(undefined)).not.toHaveProperty('blockMedia');
  });
});
