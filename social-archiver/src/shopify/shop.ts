/**
 * Shop addresses. A shop is configured by its URL; on disk, in state and in
 * the logs it is identified by its host name without a leading `www.`.
 */

/**
 * Reduce a configured shop address to its origin (`https://www.zuiki.it`).
 * Accepts a bare host name (`www.zuiki.it`); only `http` and `https` are valid.
 *
 * @throws {Error} When the value is not a usable shop address.
 */
export function normalizeShopUrl(raw: string): string {
  const value = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`"${raw}" is not a valid shop URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`"${raw}" is not a valid shop URL (only http and https)`);
  }
  if (!url.hostname.includes('.')) {
    throw new Error(`"${raw}" is not a valid shop URL (no domain name)`);
  }
  return url.origin;
}

/** Folder, state and log name of a shop: `https://www.zuiki.it` → `zuiki.it`. */
export function shopKey(shopUrl: string): string {
  return new URL(shopUrl).hostname.replace(/^www\./, '').toLowerCase();
}
