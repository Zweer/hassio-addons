import { describe, expect, it } from 'vitest';

import { parseTarget } from '../src/path.js';

describe('parseTarget', () => {
  it('returns the decoded segments', () => {
    expect(parseTarget('/files/darkroom/a/b%20c/d.PNG')).toEqual({ kind: 'ok', segments: ['a', 'b c', 'd.PNG'] });
  });

  it('is outside when not under /files/darkroom/', () => {
    expect(parseTarget('/files/x/a.png').kind).toBe('outside');
    expect(parseTarget('/files/darkroom').kind).toBe('outside');
  });

  it('is bad for traversal and odd names', () => {
    for (const target of [
      '/files/darkroom/../a.png',
      '/files/darkroom/%2E%2E/a.png',
      '/files/darkroom/./a.png',
      '/files/darkroom/a.png.partial',
      '/files/darkroom/.a.png',
      '/files/darkroom/a.exe',
    ]) {
      expect(parseTarget(target).kind, target).toBe('bad');
    }
  });
});
