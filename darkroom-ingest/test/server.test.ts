import { lstat, mkdir, readdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Harness, MIB, put, raw, sha, startHarness, TOKEN } from './helpers.js';

const IMG = Buffer.from('not really a jpeg, but bytes are bytes');
let h: Harness;

beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
});

const stored = (rel: string): Promise<Buffer> => readFile(join(h.root, rel));

describe('PUT /files/darkroom/<path>', () => {
  it('creates the file (201), answers its hash, leaves no .partial, files 644 and folders 755', async () => {
    const res = await put(h, '/files/darkroom/mage/2026/a.jpg', IMG);
    expect(res.status).toBe(201);
    expect(res.headers.get('x-content-sha256')).toBe(sha(IMG));
    expect(await stored('mage/2026/a.jpg')).toEqual(IMG);
    expect(await readdir(join(h.root, 'mage/2026'))).toEqual(['a.jpg']);
    expect((await lstat(join(h.root, 'mage/2026/a.jpg'))).mode & 0o777).toBe(0o644);
    expect((await lstat(join(h.root, 'mage/2026'))).mode & 0o777).toBe(0o755);
  });

  it.each(['jpg', 'jpeg', 'png', 'webp', 'gif', 'JPG', 'WebP'])('accepts .%s', async (ext) => {
    expect((await put(h, `/files/darkroom/x/a.${ext}`, IMG)).status).toBe(201);
  });

  it('decodes escaped names (spaces, unicode)', async () => {
    expect((await put(h, '/files/darkroom/a%20b/%C3%A8.png', IMG)).status).toBe(201);
    expect(await stored('a b/è.png')).toEqual(IMG);
  });

  it('never overwrites: 412 with the hash of the existing file, whatever the new content', async () => {
    await put(h, '/files/darkroom/a.png', IMG);
    const same = await put(h, '/files/darkroom/a.png', IMG);
    expect(same.status).toBe(412);
    expect(same.headers.get('x-content-sha256')).toBe(sha(IMG));
    const other = await put(h, '/files/darkroom/a.png', 'different bytes');
    expect(other.status).toBe(412);
    expect(other.headers.get('x-content-sha256')).toBe(sha(IMG));
    expect(await stored('a.png')).toEqual(IMG);
  });

  it('400 when the hash does not match the bytes, and keeps nothing', async () => {
    const res = await put(h, '/files/darkroom/a.png', IMG, { 'X-Content-SHA256': sha('other') });
    expect(res.status).toBe(400);
    expect(await readdir(h.root)).toEqual([]);
  });

  it.each([undefined, 'zz', 'ABC', sha('x').slice(1)])('400 for a missing or malformed hash (%s)', async (value) => {
    expect((await put(h, '/files/darkroom/a.png', IMG, { 'X-Content-SHA256': value })).status).toBe(400);
  });

  it('accepts an uppercase hash', async () => {
    expect((await put(h, '/files/darkroom/a.png', IMG, { 'X-Content-SHA256': sha(IMG).toUpperCase() })).status).toBe(201);
  });

  it('411 without Content-Length (chunked)', async () => {
    const res = await raw(h, 'PUT', '/files/darkroom/a.png', {
      headers: { 'X-Content-SHA256': sha(IMG), 'Transfer-Encoding': 'chunked' },
      body: IMG,
    });
    expect(res.status).toBe(411);
  });

  it('413 above the size limit, before reading the body', async () => {
    const big = Buffer.alloc(MIB + 1, 1);
    const res = await raw(h, 'PUT', '/files/darkroom/a.png', {
      headers: { 'X-Content-SHA256': sha(big), 'Content-Length': String(big.length) },
    });
    expect(res.status).toBe(413);
    expect(await readdir(h.root).catch(() => [])).toEqual([]);
  });

  it('accepts exactly the size limit', async () => {
    expect((await put(h, '/files/darkroom/a.png', Buffer.alloc(MIB, 2))).status).toBe(201);
  });

  it('400 for an empty body', async () => {
    expect((await put(h, '/files/darkroom/a.png', '')).status).toBe(400);
  });
});

describe('auth', () => {
  it.each([undefined, 'Bearer wrong', 'Bearer', 'Basic abc', `bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`])(
    '401 for %s',
    async (header) => {
      const res = await put(h, '/files/darkroom/a.png', IMG, { Authorization: header });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      await expect(readdir(h.root)).rejects.toThrow();
    },
  );

  it('accepts the scheme in any case', async () => {
    expect((await put(h, '/files/darkroom/a.png', IMG, { Authorization: `bearer ${TOKEN}` })).status).toBe(201);
  });

  it('/health needs no token', async () => {
    const res = await raw(h, 'GET', '/health', { headers: { Authorization: '' } });
    expect(res.status).toBe(200);
    expect(res.text.trim()).toBe('ok');
  });
});

describe('paths', () => {
  it.each([
    ['dot-file', '/files/darkroom/.hidden.png'],
    ['dot folder', '/files/darkroom/.x/a.png'],
    ['..', '/files/darkroom/../a.png'],
    ['encoded ..', '/files/darkroom/%2e%2e/a.png'],
    ['encoded slash', '/files/darkroom/a%2fb.png'],
    ['encoded backslash', '/files/darkroom/a%5cb.png'],
    ['double slash', '/files/darkroom/a//b.png'],
    ['.partial file', '/files/darkroom/a.png.partial'],
    ['.partial folder', '/files/darkroom/x.partial/a.png'],
    ['.PARTIAL folder', '/files/darkroom/x.PARTIAL/a.png'],
    ['query', '/files/darkroom/a.png?x=1'],
    ['null byte', '/files/darkroom/a%00.png'],
    ['control char', '/files/darkroom/a%0a.png'],
    ['bad escape', '/files/darkroom/%zz.png'],
    ['video', '/files/darkroom/a.mp4'],
    ['avif', '/files/darkroom/a.avif'],
    ['no extension', '/files/darkroom/a'],
    ['yaml', '/files/darkroom/a.yaml'],
    ['trailing slash', '/files/darkroom/a.png/'],
    ['the folder itself', '/files/darkroom/'],
    ['long name', `/files/darkroom/${'a'.repeat(300)}.png`],
  ])('400 for %s', async (_name, path) => {
    const res = await raw(h, 'PUT', path, {
      headers: { 'X-Content-SHA256': sha(IMG), 'Content-Length': String(IMG.length) },
      body: IMG,
    });
    expect(res.status).toBe(400);
  });

  it.each([
    '/files/a.png',
    '/files/shopify/a.png',
    '/files/darkroomx/a.png',
    '/files/Darkroom/a.png',
    '/files/../darkroom/a.png',
    '/a.png',
    '/files/state.json',
  ])('404 outside darkroom/: %s', async (path) => {
    const res = await raw(h, 'PUT', path, {
      headers: { 'X-Content-SHA256': sha(IMG), 'Content-Length': String(IMG.length) },
      body: IMG,
    });
    expect(res.status).toBe(404);
    const entries = await readdir(h.dataDir);
    expect(entries.filter((e) => e !== 'darkroom')).toEqual([]);
  });

  it('refuses a symlinked folder (400) and writes nothing through it', async () => {
    const outside = join(h.dataDir, '..', 'outside');
    await mkdir(outside);
    await mkdir(h.root);
    await symlink(outside, join(h.root, 'link'));
    expect((await put(h, '/files/darkroom/link/a.png', IMG)).status).toBe(400);
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a symlinked darkroom/ folder', async () => {
    const outside = join(h.dataDir, '..', 'outside');
    await mkdir(outside);
    await symlink(outside, h.root);
    expect((await put(h, '/files/darkroom/a.png', IMG)).status).toBe(400);
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a symlink at the destination (400) and does not follow it', async () => {
    const target = join(h.dataDir, '..', 'target.png');
    await writeFile(target, 'secret');
    await mkdir(h.root);
    await symlink(target, join(h.root, 'a.png'));
    expect((await put(h, '/files/darkroom/a.png', IMG)).status).toBe(400);
    expect(await readFile(target, 'utf8')).toBe('secret');
  });

  it('400 when a file is where a folder is needed', async () => {
    await put(h, '/files/darkroom/a.png', IMG);
    expect((await put(h, '/files/darkroom/a.png/b.png', IMG)).status).toBe(400);
  });
});

describe('methods', () => {
  it.each(['DELETE', 'POST', 'PATCH', 'GET', 'HEAD', 'OPTIONS'])('405 for %s on a file', async (method) => {
    await put(h, '/files/darkroom/a.png', IMG);
    const res = await raw(h, method, '/files/darkroom/a.png');
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('PUT');
    expect(await stored('a.png')).toEqual(IMG);
  });

  it('405 for DELETE even without a token, 404 for unknown URLs', async () => {
    expect((await raw(h, 'DELETE', '/files/darkroom/a.png', { headers: { Authorization: '' } })).status).toBe(405);
    expect((await raw(h, 'GET', '/other')).status).toBe(404);
    expect((await raw(h, 'POST', '/health')).status).toBe(405);
  });
});

describe('/health', () => {
  it('200 ok, also for HEAD', async () => {
    expect((await raw(h, 'GET', '/health')).text).toBe('ok\n');
    expect((await raw(h, 'HEAD', '/health')).status).toBe(200);
  });

  it('503 when the archive folder is not there', async () => {
    const lone = await startHarness({ dataDir: '/nonexistent/social-archiver', root: '/nonexistent/social-archiver/darkroom' });
    try {
      expect((await raw(lone, 'GET', '/health')).status).toBe(503);
      expect((await put(lone, '/files/darkroom/a.png', IMG)).status).toBe(503);
    } finally {
      await lone.close();
    }
  });
});

describe('space', () => {
  it('507 above the cap for darkroom/, 201 again when the files are gone from the count', async () => {
    const small = await startHarness({ maxTotalBytes: 100, maxUploadBytes: 1000 });
    try {
      expect((await put(small, '/files/darkroom/a.png', Buffer.alloc(60, 1))).status).toBe(201);
      expect((await put(small, '/files/darkroom/b.png', Buffer.alloc(60, 2))).status).toBe(507);
      expect((await put(small, '/files/darkroom/c.png', Buffer.alloc(40, 3))).status).toBe(201);
      expect((await put(small, '/files/darkroom/d.png', Buffer.alloc(1, 4))).status).toBe(507);
    } finally {
      await small.close();
    }
  });

  it('507 when the share would drop below the free-space floor', async () => {
    let free = 10_000;
    const low = await startHarness({ minFreeBytes: 9_000 }, async () => free);
    try {
      expect((await put(low, '/files/darkroom/a.png', Buffer.alloc(500, 1))).status).toBe(201);
      expect((await put(low, '/files/darkroom/b.png', Buffer.alloc(2_000, 2))).status).toBe(507);
      free = 100_000;
      expect((await put(low, '/files/darkroom/b.png', Buffer.alloc(2_000, 2))).status).toBe(201);
    } finally {
      await low.close();
    }
  });

  it('counts files already in darkroom/ at the first upload', async () => {
    const small = await startHarness({ maxTotalBytes: 100 });
    try {
      await mkdir(small.root, { recursive: true });
      await writeFile(join(small.root, 'old.png'), Buffer.alloc(90));
      expect((await put(small, '/files/darkroom/a.png', Buffer.alloc(20, 1))).status).toBe(507);
    } finally {
      await small.close();
    }
  });
});

describe('concurrency', () => {
  it('429 for a third upload while two are running', async () => {
    const slow = await startHarness();
    try {
      const { request } = await import('node:http');
      const url = new URL(slow.base);
      const open = (name: string): Promise<{ finish: () => Promise<number> }> =>
        new Promise((resolve) => {
          const body = Buffer.from(`slow ${name}`);
          const req = request(
            {
              host: url.hostname,
              port: url.port,
              method: 'PUT',
              path: `/files/darkroom/${name}.png`,
              headers: { Authorization: `Bearer ${TOKEN}`, 'X-Content-SHA256': sha(body), 'Content-Length': String(body.length) },
            },
            () => {},
          );
          req.write(body.subarray(0, 3));
          // The server is now holding the upload open, waiting for the rest.
          setTimeout(
            () =>
              resolve({
                finish: () =>
                  new Promise<number>((done) => {
                    req.on('response', (r) => done(r.statusCode ?? 0));
                    req.end(body.subarray(3));
                  }),
              }),
            100,
          );
        });
      const first = await open('one');
      const second = await open('two');
      const third = await put(slow, '/files/darkroom/three.png', IMG);
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after')).toBe('5');
      expect(await first.finish()).toBe(201);
      expect(await second.finish()).toBe(201);
      expect((await put(slow, '/files/darkroom/three.png', IMG)).status).toBe(201);
    } finally {
      await slow.close();
    }
  });

  it('two uploads of the same path: one 201, the other 412', async () => {
    const results = await Promise.all([
      put(h, '/files/darkroom/same.png', IMG),
      put(h, '/files/darkroom/same.png', IMG),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 412]);
    expect(await readdir(h.root)).toEqual(['same.png']);
  });
});

describe('interrupted uploads and cleanup', () => {
  it('removes the .partial when the client goes away mid-upload', async () => {
    const { request } = await import('node:http');
    const url = new URL(h.base);
    await new Promise<void>((resolve) => {
      const req = request({
        host: url.hostname,
        port: url.port,
        method: 'PUT',
        path: '/files/darkroom/cut.png',
        headers: { Authorization: `Bearer ${TOKEN}`, 'X-Content-SHA256': sha('x'.repeat(100)), 'Content-Length': '100' },
      });
      req.on('error', () => {});
      req.write('x'.repeat(10));
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 200);
      }, 100);
    });
    expect(await readdir(h.root)).toEqual([]);
  });

  it('removes .partial files older than an hour and keeps the fresh ones and the images', async () => {
    await put(h, '/files/darkroom/keep/a.png', IMG);
    const dir = join(h.root, 'keep');
    const old = join(dir, 'old.png.abc.partial');
    const fresh = join(dir, 'fresh.png.abc.partial');
    await writeFile(old, 'x');
    await writeFile(fresh, 'x');
    const longAgo = new Date(Date.now() - 2 * 3_600_000);
    await utimes(old, longAgo, longAgo);
    expect(await h.ingest.cleanup()).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(['a.png', 'fresh.png.abc.partial']);
  });

  it('runs the cleanup at start', async () => {
    const old = join(h.root, 'x.png.1.partial');
    await mkdir(h.root, { recursive: true });
    await writeFile(old, 'x');
    const longAgo = new Date(Date.now() - 2 * 3_600_000);
    await utimes(old, longAgo, longAgo);
    const restarted = await startHarness({ dataDir: h.dataDir, root: h.root });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await readdir(h.root)).toEqual([]);
    } finally {
      await restarted.ingest.stop();
    }
  });
});
