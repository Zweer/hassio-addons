/** The only extensions the ingest service accepts (same list as Darkroom's PiStorage). */
export const EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);

const PREFIX = '/files/darkroom/';
const MAX_PATH_BYTES = 1024;
const MAX_SEGMENT_BYTES = 200; // leaves room for the ".<random>.partial" suffix (NAME_MAX 255)

export type ParsedPath =
  | { kind: 'ok'; segments: string[] }
  | { kind: 'outside' } // not under /files/darkroom/: 404
  | { kind: 'bad'; reason: string }; // 400

/**
 * Turns the request target of a PUT into the path segments under `darkroom/`.
 * Rejects everything that is not a plain image file name: query strings, empty, `.` or `..`
 * segments, dot-files, `.partial` components, slashes or control characters hidden in
 * escapes, and any extension outside EXTENSIONS. The check runs on the decoded segments,
 * so `%2e%2e` and `%2f` tricks end up as a 400 too.
 */
export function parseTarget(target: string): ParsedPath {
  if (!target.startsWith(PREFIX)) return { kind: 'outside' };
  if (target.includes('?') || target.includes('#')) return { kind: 'bad', reason: 'query string' };
  if (Buffer.byteLength(target) > MAX_PATH_BYTES) return { kind: 'bad', reason: 'path too long' };

  const segments: string[] = [];
  for (const raw of target.slice(PREFIX.length).split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return { kind: 'bad', reason: 'invalid escape' };
    }
    if (segment === '' || segment === '.' || segment === '..') {
      return { kind: 'bad', reason: 'empty or dot segment' };
    }
    if (segment.startsWith('.')) return { kind: 'bad', reason: 'dot-file' };
    if (segment.toLowerCase().endsWith('.partial')) return { kind: 'bad', reason: '.partial component' };
    if (/[\\/\u0000-\u001f\u007f]/.test(segment)) return { kind: 'bad', reason: 'forbidden character' };
    if (Buffer.byteLength(segment) > MAX_SEGMENT_BYTES) return { kind: 'bad', reason: 'name too long' };
    segments.push(segment);
  }

  const extension = segments.at(-1)?.split('.').pop()?.toLowerCase() ?? '';
  if (!segments.at(-1)?.includes('.') || !EXTENSIONS.has(extension)) {
    return { kind: 'bad', reason: 'extension not allowed' };
  }
  return { kind: 'ok', segments };
}
