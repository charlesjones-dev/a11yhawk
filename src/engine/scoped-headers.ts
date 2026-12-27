/**
 * Custom scan headers, scoped to the scan target's origin.
 *
 * Hosts pass headers, bearer tokens, and cookies so a scan can reach pages
 * behind auth. Set as context-wide `extraHTTPHeaders`, they would go out with
 * every request the scanned page makes, including third-party scripts, CDNs,
 * and analytics. This module sends them only to the scan target:
 *
 * - Header and authorization entries go only to requests whose origin (scheme,
 *   host, and port) equals the scan target's, redirect hops included.
 *   Subdomains, the bare/www variant, and http vs https are different origins
 *   and get nothing. "Same site" was ruled out on purpose: it would include
 *   hosts the caller never named (user-content subdomains, CNAMEs to third-party
 *   platforms) and would need the Public Suffix List as a dependency.
 * - Cookie entries become browser cookies set for the target URL. They are
 *   HttpOnly, so scripts on the scanned page can't read them. A `Cookie`
 *   header entry is converted the same way, because Playwright drops `cookie`
 *   from route header overrides.
 *
 * Header entries are applied in two steps, because Playwright applies a request's
 * route header overrides to every redirect hop of that request and calls no route
 * handler for those hops:
 *
 * 1. A context route sets each header on requests to the target origin, with a
 *    random placeholder for the scan in place of the value.
 * 2. The browser-wide request guard pauses every request before it is sent,
 *    redirect hops included, and calls ScopedHeaders.resolve(). That puts the real
 *    values in when the request goes to the target origin, and removes the
 *    placeholder headers when it goes anywhere else.
 *
 * So resolve() is the only place that writes a value into a request, and it checks
 * the origin of the URL about to be fetched. The placeholder ties a request to its
 * scan, which keeps concurrent scans in one browser apart. It is random, never
 * leaves the browser while its scan runs, and works only for that scan's target
 * origin.
 *
 * Headers a page sets itself are left alone, with one exception: on a request to
 * the target, a custom header replaces the page's header of the same name, and a
 * redirect to another origin does not bring the page's header back.
 *
 * Install the route AFTER the SSRF request guard. Playwright runs the most recently
 * registered matching route first, so this handler only adds headers and falls
 * back; the guard still validates every request and continues or aborts it
 * exactly as before.
 *
 * WebSocket handshakes are not routed, so they never receive the headers.
 */
import { randomUUID } from 'node:crypto';
import type { BrowserContext } from 'playwright';

import type { ScanHeader } from '../types.js';

/** True when `url` has exactly the given origin (scheme, host, and port). */
export function isTargetOrigin(url: string, targetOrigin: string): boolean {
  try {
    return new URL(url).origin === targetOrigin;
  } catch {
    return false;
  }
}

/** Parse a `Cookie` header value (`a=1; b=2`) into name/value pairs. */
function parseCookieHeader(value: string): Array<{ name: string; value: string }> {
  const cookies: Array<{ name: string; value: string }> = [];
  for (const part of value.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== '') cookies.push({ name, value: part.slice(separator + 1).trim() });
  }
  return cookies;
}

/**
 * Split scan header entries into request headers (lowercased names, so they
 * replace rather than duplicate the browser's own) and cookies.
 */
export function partitionScanHeaders(customHeaders: ScanHeader[]): {
  headers: Record<string, string>;
  cookies: Array<{ name: string; value: string }>;
} {
  const headers: Record<string, string> = {};
  const cookies: Array<{ name: string; value: string }> = [];
  for (const header of customHeaders) {
    if (header.type === 'cookie') {
      cookies.push({ name: header.key, value: header.value });
    } else if (header.type === 'authorization') {
      headers['authorization'] = `Bearer ${header.value}`;
    } else if (header.key.toLowerCase() === 'cookie') {
      cookies.push(...parseCookieHeader(header.value));
    } else {
      headers[header.key.toLowerCase()] = header.value;
    }
  }
  return { headers, cookies };
}

/**
 * Reduce the Referer header, if there is one, to its origin. Playwright's header
 * override includes Referer, and Chromium then no longer trims it on a redirect to
 * another origin. A change on the redirect hop comes too late, because Chromium has
 * already taken the referrer from the first request, so this applies to the request
 * to the scan target as well.
 */
function trimReferrer(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() !== 'referer') continue;
    const referrer = URL.parse(headers[name] ?? '');
    if (referrer?.protocol === 'http:' || referrer?.protocol === 'https:') headers[name] = `${referrer.origin}/`;
    else delete headers[name];
  }
}

/** The headers one scan adds, and the only origin that may receive them. */
interface HeaderScope {
  origin: string;
  /** Lowercased names, as partitionScanHeaders returns them. */
  headers: Record<string, string>;
}

/** The custom headers of every open scan context in one browser; see the module comment. */
export class ScopedHeaders {
  /** Scopes keyed by the placeholder their headers carry until resolve() runs. */
  private readonly scopes = new Map<string, HeaderScope>();

  /** Register a scan's headers. Returns their placeholder. */
  add(scope: HeaderScope): string {
    const placeholder = `a11yhawk-${randomUUID()}`;
    this.scopes.set(placeholder, scope);
    return placeholder;
  }

  remove(placeholder: string): void {
    this.scopes.delete(placeholder);
  }

  /**
   * The headers to send with a request to `url`: placeholders become the real
   * values on the scan target's origin and are left out on any other, and the
   * referrer is trimmed. Returns undefined when the request carries no placeholder.
   */
  resolve(url: string, headers: Record<string, string>): Record<string, string> | undefined {
    let changed = false;
    const resolved: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      const scope = this.scopes.get(value);
      if (!scope) {
        resolved[name] = value;
        continue;
      }
      changed = true;
      const realValue = scope.headers[name.toLowerCase()];
      if (realValue !== undefined && isTargetOrigin(url, scope.origin)) resolved[name] = realValue;
    }
    if (!changed) return undefined;
    trimReferrer(resolved);
    return resolved;
  }
}

/**
 * Apply custom scan headers to a browser context, scoped to the origin of
 * `targetUrl`. Must be called after installRequestGuard and before the first
 * navigation. `scopedHeaders` must be the instance the browser's
 * installBrowserRequestGuard resolves with; see the module comment.
 */
export async function installScopedHeaders(
  context: BrowserContext,
  targetUrl: string,
  customHeaders: ScanHeader[] | undefined,
  scopedHeaders: ScopedHeaders,
): Promise<void> {
  if (!customHeaders || customHeaders.length === 0) return;
  const { headers, cookies } = partitionScanHeaders(customHeaders);

  if (cookies.length > 0) {
    await context.addCookies(cookies.map((cookie) => ({ ...cookie, url: targetUrl, httpOnly: true })));
  }

  if (Object.keys(headers).length === 0) return;
  const targetOrigin = new URL(targetUrl).origin;
  const placeholder = scopedHeaders.add({ origin: targetOrigin, headers });
  context.once('close', () => scopedHeaders.remove(placeholder));
  const placeholders = Object.fromEntries(Object.keys(headers).map((name) => [name, placeholder]));
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (!isTargetOrigin(request.url(), targetOrigin)) {
      await route.fallback();
      return;
    }
    await route.fallback({ headers: { ...request.headers(), ...placeholders } });
  });
}
