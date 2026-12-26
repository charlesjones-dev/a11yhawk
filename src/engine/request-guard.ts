/**
 * SSRF request guard for worker-side Playwright navigation (security audit H-1).
 *
 * Enqueue-time URL validation is not enough: the page can redirect the browser to an
 * internal host after validation passed (redirect bypass), or a low-TTL DNS record can
 * be re-pointed at a private address between validation and fetch (DNS rebinding).
 *
 * This module guards every network request made by the scan's browser CONTEXT:
 *
 * 1. `context.route('**\/*')` validates every request URL (structure + a fresh DNS check)
 *    before the browser sends it, and aborts requests to private/reserved targets. It is
 *    installed on the context, NOT a single page, because Playwright does not invoke a
 *    page-scoped route handler for a popup / `target=_blank` window's first navigation - a
 *    scanned page could otherwise open a window straight to an internal URL and issue an
 *    unguarded request (Codex PR #77 review).
 * 2. Playwright never invokes route handlers for redirect hops (the handler is only
 *    called for the first URL in a redirect chain), so redirected requests are caught
 *    via `context.on('request')` instead. A redirect hop has already been issued by the
 *    time we see it, so on a violation the offending page is closed immediately - the
 *    response never reaches the screenshot, HTML capture, accessibility tree, or LLM.
 *    Each redirect validation is tracked so `assertNoViolation()` can await it before the
 *    capture result is trusted (otherwise a fast internal redirect could be captured and
 *    returned before a slow DNS verdict closes the page).
 *
 * Pages the context guard never sees, above all the one Lighthouse opens over the CDP
 * port, are covered by installBrowserRequestGuard, which intercepts every request in the
 * browser (redirect hops included, before they are sent).
 *
 * Both guards also apply the host's optional request filter (RequestFilter) to every request
 * the SSRF checks allow, so a host can refuse block-listed sites in the same places.
 *
 * Neither guard sees WebSocket connections, and both resolve a hostname before the browser
 * connects, not while it does. The egress proxy (egress-proxy.ts) checks the address of every
 * connection the browser opens, which covers WebSockets and DNS rebinding. It is off with
 * `allowPrivateNetworks`. The request filter runs only here, so it never sees a WebSocket.
 *
 * The same module also holds the Node-side connection guard. The egress proxy uses its
 * address check, and createGuardedAgent gives the LLM client an HTTP(S) agent that refuses
 * private addresses on every connection, because a caller-chosen `llm.baseUrl` is just as
 * much an SSRF target. createGuardedFetch wraps that agent in a `fetch` for clients that take one instead.
 */
import * as dns from 'dns/promises';
import http from 'node:http';
import type { ClientRequestArgs } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import type { Duplex } from 'node:stream';
import type { BrowserContext, CDPSession, Page, Request } from 'playwright';
import { validateUrlSync, isPrivateIpAddress } from './url-validator.js';
import type { Logger } from '../logger/index.js';

/**
 * Thrown when a scan is aborted because the main page tried to reach a refused target: a
 * private/internal address, or (with `filtered` set) a target the host's request filter
 * refused.
 */
export class BlockedRequestError extends Error {
  /** True when the host's request filter, not the SSRF check, refused the target. */
  readonly filtered: boolean;

  constructor(message: string, options: { filtered?: boolean } = {}) {
    super(message);
    this.name = 'BlockedRequestError';
    this.filtered = options.filtered ?? false;
  }
}

export interface TargetVerdict {
  allowed: boolean;
  /** Why the target was refused. Can reach the scan's submitter, so it never names an address. */
  reason?: string;
  /** The private address a hostname resolved to, for logs only. */
  resolvedAddress?: string;
  /** True when the host's request filter, not the SSRF check, refused the target. */
  filtered?: boolean;
}

/** What a request filter decided about one request. */
export interface RequestFilterVerdict {
  allowed: boolean;
  /** Why the request was refused. Reaches logs and, for the scan URL, the scan's error message. */
  reason?: string;
}

/**
 * A host-supplied policy check for every request the scan browser makes: the scan URL,
 * navigations, redirect hops, subresources, iframes, popups and Lighthouse's own page. It
 * runs only after the SSRF checks have passed, so it can only refuse more, never less. Use it
 * to refuse hosts on a threat block list.
 *
 * The guard calls it once per request (twice for capture pages, which both the context and
 * the browser-wide guard see) and caches nothing, so cache expensive lookups inside the
 * filter. A thrown error or rejected promise counts as a refusal: a filter that should fail
 * open must catch its own errors.
 */
export type RequestFilter = (url: URL) => RequestFilterVerdict | Promise<RequestFilterVerdict>;

/** A host the request filter refused during capture, for the scan report. */
export interface FilteredRequest {
  /** Lowercased hostname of the refused request. */
  host: string;
  /** The filter's reason for the first refused request to this host. */
  reason: string;
}

/** Most distinct hosts a guard records in `filteredRequests`. */
const MAX_FILTERED_HOSTS = 100;

/**
 * Options shared by the request guard and its lower-level target check.
 */
export interface RequestGuardOptions {
  /**
   * Permit requests and redirect hops whose target is (or resolves to) a private, loopback,
   * or link-local address. Enables scanning internal/private infrastructure end to end.
   *
   * Every other protection stays in force: scheme validation (only http(s) is ever fetched),
   * per-request DNS resolution, fail-closed handling of unexpected resolver errors, and
   * redirect-hop detection. Defaults to false, which keeps SSRF blocking byte-for-byte
   * identical to a guard that never saw this option.
   */
  allowPrivateNetworks?: boolean;
  /**
   * Host policy applied after the SSRF checks pass; see RequestFilter. Without it, the guard's
   * decisions are exactly those of a guard that never saw this option.
   */
  requestFilter?: RequestFilter;
}

// In-flight lookup de-duplication. We deliberately do NOT cache a resolved verdict across
// time: caching an *allow* decision would re-open the exact DNS-rebinding hole this guard
// exists to close. A page that resolves `attacker.test` to a public IP once, then rebinds
// the same hostname to 127.0.0.1 and triggers another fetch, must NOT get a stale "allowed"
// verdict (Codex PR #77 review). We only coalesce lookups that overlap *at the same instant*:
// they share a single resolution and the entry is dropped the moment it settles, so every
// subsequent request re-resolves. Concurrent overlap is far shorter than the request/respond
// round-trip a rebinding attack needs to flip DNS, so sharing it cannot be exploited.
// Sequential-request performance relies on the OS resolver cache (the same cache Chromium
// reads when it actually connects).
const inflightLookups = new Map<string, Promise<TargetVerdict>>();

// Exposed for tests to reset transient in-flight state between cases.
export function clearDnsVerdictCache(): void {
  inflightLookups.clear();
}

async function lookupHostVerdict(hostname: string, allowPrivateNetworks: boolean): Promise<TargetVerdict> {
  try {
    // dns.lookup (getaddrinfo) matches OS-level resolution including /etc/hosts entries,
    // unlike dns.resolve4/6 which query nameservers directly and would miss a hosts-file
    // mapping that Chromium would honor.
    const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    const privateAddress = addresses.find((entry) => isPrivateIpAddress(entry.address));
    // A private resolution is fatal only in the default posture. When private-network
    // scanning is enabled the DNS lookup still runs (so rebinding is observed and the
    // resolver-error handling below stays active), but a private answer is the operator's
    // intent and is permitted.
    if (privateAddress && !allowPrivateNetworks) {
      return {
        allowed: false,
        reason: 'hostname resolves to a private or reserved address',
        resolvedAddress: privateAddress.address,
      };
    }
    return { allowed: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') {
      // Unresolvable host: allow it through so the browser fails with its own,
      // more descriptive name-resolution error.
      return { allowed: true };
    }
    // Fail closed on unexpected resolver errors.
    return { allowed: false, reason: `DNS resolution failed (${code ?? 'unknown error'})` };
  }
}

function resolveHostVerdict(hostname: string, allowPrivateNetworks: boolean): Promise<TargetVerdict> {
  // Re-resolve on every request; only share a lookup that is genuinely in flight right now.
  // The verdict depends on allowPrivateNetworks, so it is part of the coalescing key: two
  // guards with different postures resolving the same host must not share a verdict.
  const key = `${allowPrivateNetworks ? 'allow-private' : 'block-private'}:${hostname}`;
  const inflight = inflightLookups.get(key);
  if (inflight) {
    return inflight;
  }
  const lookup = lookupHostVerdict(hostname, allowPrivateNetworks).finally(() => {
    inflightLookups.delete(key);
  });
  inflightLookups.set(key, lookup);
  return lookup;
}

/**
 * Run a request filter on one URL. A throw or rejection counts as a refusal (see
 * RequestFilter). The refusal reason is the filter's, or a generic one when it gave none.
 */
export async function checkRequestFilter(rawUrl: string, requestFilter: RequestFilter): Promise<TargetVerdict> {
  let verdict: RequestFilterVerdict;
  try {
    verdict = await requestFilter(new URL(rawUrl));
  } catch (error) {
    return {
      allowed: false,
      filtered: true,
      reason: `request filter error (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (verdict.allowed) {
    return { allowed: true };
  }
  return { allowed: false, filtered: true, reason: verdict.reason || 'refused by the request filter' };
}

/**
 * Decide whether the browser may fetch the given URL.
 * Combines the structural SSRF checks from the shared validator with a fetch-time
 * DNS check so a rebound hostname is caught at the moment it matters, then applies the
 * host's request filter, if any, to a target the SSRF checks allowed.
 *
 * With `allowPrivateNetworks` set, the private-address blocking is intentionally lifted
 * (both the structural check and the DNS verdict), while scheme validation and per-request
 * DNS resolution stay active; see RequestGuardOptions.
 */
export async function checkRequestTarget(rawUrl: string, options: RequestGuardOptions = {}): Promise<TargetVerdict> {
  const verdict = await checkSsrfTarget(rawUrl, options.allowPrivateNetworks ?? false);
  if (!verdict.allowed || !options.requestFilter) {
    return verdict;
  }
  return checkRequestFilter(rawUrl, options.requestFilter);
}

/** The SSRF half of checkRequestTarget: scheme, structural and fetch-time DNS checks. */
async function checkSsrfTarget(rawUrl: string, allowPrivateNetworks: boolean): Promise<TargetVerdict> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: 'unparseable URL' };
  }

  // Scheme validation is enforced in every posture: only http(s) may ever be fetched.
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { allowed: false, reason: `disallowed protocol ${parsed.protocol}` };
  }

  // IP-literal hosts are decided without a DNS lookup; hostnames need a fresh DNS check at
  // request time to defeat rebinding.
  const hostname = parsed.hostname;
  const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');

  if (allowPrivateNetworks) {
    // Private-network scanning explicitly enabled: the structural SSRF block
    // (validateUrlSync's private/internal/loopback/link-local rules) is exactly what the
    // operator opted out of, so it is not applied. Scheme validation above and the
    // per-request DNS resolution below stay in force; a private IP literal here is simply
    // the internal host the operator asked to scan.
    if (isIpLiteral) {
      return { allowed: true };
    }
    return resolveHostVerdict(hostname, true);
  }

  // Default posture - unchanged SSRF blocking.
  const structural = validateUrlSync(rawUrl);
  if (!structural.valid) {
    return { allowed: false, reason: structural.error };
  }

  // IP-literal hosts are fully covered by the structural check; hostnames need a
  // fresh DNS check at request time to defeat rebinding.
  if (isIpLiteral) {
    return { allowed: true };
  }

  return resolveHostVerdict(hostname, false);
}

export interface RequestGuard {
  /** First request that triggered a scan-fatal block (main page only), if any. */
  readonly violation: { url: string; reason: string; filtered: boolean } | null;
  /**
   * Hosts the request filter refused without failing the scan (subresources, iframes,
   * popups), one entry per host, in the order first seen. At most 100 hosts.
   */
  readonly filteredRequests: readonly FilteredRequest[];
  /**
   * Drain any in-flight redirect-hop validations, then throw BlockedRequestError if a
   * scan-fatal violation was recorded. Async because redirect checks run a DNS lookup off
   * the request event; awaiting them closes the race where a fast internal redirect's
   * capture returns before its (slower) verdict lands.
   */
  assertNoViolation(): Promise<void>;
}

/**
 * Attach the SSRF guard to a browser CONTEXT (not a single page) so popups / `target=_blank`
 * windows are guarded too - Playwright does not invoke a page-scoped route handler for a
 * popup's first navigation. Must be called before the first navigation.
 *
 * Scan-fatal violations (recorded in `violation`, surfaced by assertNoViolation):
 * - the MAIN page's main-frame navigation targets a private/internal host (aborted pre-request)
 * - a redirect hop on the MAIN page targets a private/internal host (page killed, results discarded)
 *
 * Subresource, iframe, and popup requests to private targets are aborted (or the popup page
 * is closed) without failing the scan, like an ad-blocker would.
 *
 * With `options.allowPrivateNetworks` set, private/internal targets are permitted (see
 * RequestGuardOptions); all other guarding - scheme checks, redirect-hop detection, and
 * per-request DNS resolution - is unchanged.
 */
export async function installRequestGuard(
  context: BrowserContext,
  mainPage: Page,
  log: Logger,
  options: RequestGuardOptions = {},
): Promise<RequestGuard> {
  const { allowPrivateNetworks = false, requestFilter } = options;
  let violation: { url: string; reason: string; filtered: boolean } | null = null;
  const pendingRedirectChecks: Promise<void>[] = [];
  const filteredRequests: FilteredRequest[] = [];

  const recordViolation = (url: string, verdict: TargetVerdict) => {
    if (!violation) {
      violation = { url, reason: verdict.reason ?? 'blocked by request guard', filtered: verdict.filtered ?? false };
    }
  };

  // Non-fatal filter refusals, for the scan report. SSRF refusals are not recorded here.
  const recordFiltered = (url: string, verdict: TargetVerdict) => {
    if (!verdict.filtered || filteredRequests.length >= MAX_FILTERED_HOSTS) {
      return;
    }
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!filteredRequests.some((entry) => entry.host === host)) {
      filteredRequests.push({ host, reason: verdict.reason ?? 'refused by the request filter' });
    }
  };

  // True only for the main page's top-level navigation. Popups have their own main frame,
  // so their navigations are not scan-fatal (the request is still aborted).
  const isMainFrameRequest = (request: Request): boolean => {
    try {
      return request.frame() === mainPage.mainFrame();
    } catch {
      return false;
    }
  };

  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = request.url();

    let verdict: TargetVerdict;
    try {
      verdict = await checkRequestTarget(url, { allowPrivateNetworks, requestFilter });
    } catch (error) {
      verdict = {
        allowed: false,
        reason: `request guard error (${error instanceof Error ? error.message : String(error)})`,
      };
    }

    try {
      if (verdict.allowed) {
        await route.continue();
        return;
      }

      const reason = verdict.reason ?? 'blocked by request guard';
      const { resolvedAddress, filtered = false } = verdict;
      if (request.isNavigationRequest() && isMainFrameRequest(request)) {
        recordViolation(url, verdict);
        log.warn('Blocked main-frame navigation to disallowed target', {
          blockedUrl: url,
          reason,
          resolvedAddress,
          filtered,
        });
      } else {
        // Subresource, iframe, or popup navigation - abort the request, keep scanning.
        recordFiltered(url, verdict);
        log.warn('Blocked non-main request to disallowed target', {
          blockedUrl: url,
          reason,
          resolvedAddress,
          filtered,
        });
      }
      await route.abort('blockedbyclient');
    } catch {
      // Page or context already closed - nothing to do.
    }
  });

  // Redirect hops bypass route handlers (Playwright only calls the handler for the first
  // URL in a redirect chain), so validate them here for every page in the context. The
  // request is already in flight; closing the offending page guarantees its response is
  // never captured or sent to the LLM. Each check is tracked so assertNoViolation can await
  // it - validating fire-and-forget would let a fast internal redirect's capture return
  // before a slow DNS verdict closes the page.
  context.on('request', (request) => {
    if (!request.redirectedFrom()) {
      return; // First request in a chain - already validated by the route handler.
    }

    const url = request.url();
    const check = checkRequestTarget(url, { allowPrivateNetworks, requestFilter })
      .then(async (verdict) => {
        if (verdict.allowed) {
          return;
        }
        const reason = verdict.reason ?? 'blocked by request guard';
        if (isMainFrameRequest(request)) {
          recordViolation(url, verdict);
        } else {
          recordFiltered(url, verdict);
        }
        log.warn('Redirect to disallowed target - closing page', {
          blockedUrl: url,
          reason,
          resolvedAddress: verdict.resolvedAddress,
          filtered: verdict.filtered ?? false,
        });

        let offendingPage: Page | null;
        try {
          offendingPage = request.frame().page();
        } catch {
          offendingPage = null;
        }
        await offendingPage?.close().catch(() => {});
      })
      .catch(() => {});
    pendingRedirectChecks.push(check);
  });

  return {
    get violation() {
      return violation;
    },
    get filteredRequests() {
      return filteredRequests;
    },
    async assertNoViolation() {
      // Drain redirect-hop validations before trusting that no violation occurred.
      await Promise.allSettled(pendingRedirectChecks);
      if (violation?.filtered) {
        throw new BlockedRequestError(
          `Request to ${violation.url} was blocked by the request filter: ${violation.reason}`,
          { filtered: true },
        );
      }
      if (violation) {
        throw new BlockedRequestError(
          `Request to ${violation.url} was blocked for security reasons: ${violation.reason}`,
        );
      }
    },
  };
}

export interface BrowserRequestGuardOptions extends RequestGuardOptions {
  /** Headers to send to `url` in place of `headers`, or undefined to change nothing. */
  resolveHeaders?: (url: string, headers: Record<string, string>) => Record<string, string> | undefined;
}

/**
 * Guard every request the BROWSER makes, whichever client opened the page. Lighthouse
 * connects over the CDP port and audits in a page of its own, outside every context
 * installRequestGuard covers, so without this the scanned page's JavaScript could reach
 * any address during the audit. `session` must be a browser-level CDP session: Fetch
 * interception on the browser target pauses requests from every context, frame, worker,
 * and service worker, redirect hops included, before they are sent.
 *
 * Context routes see each request first, so for capture and annotation pages this repeats
 * the context guard's check and leaves its violation handling unchanged. Only http(s) is
 * checked; other schemes never reach the network from a page. Chromium does not pause
 * WebSocket connections here; the egress proxy checks those. `options.requestFilter`, when
 * set, applies to every request here too, so it also covers Lighthouse's page.
 * `options.allowPrivateNetworks` permits private targets, as in installRequestGuard; install
 * the guard in that posture too, because custom scan headers need it.
 *
 * `options.resolveHeaders` decides the final headers of an allowed request, on every redirect
 * hop (ScopedHeaders.resolve in scoped-headers.ts).
 */
export async function installBrowserRequestGuard(
  session: CDPSession,
  log: Logger,
  options: BrowserRequestGuardOptions = {},
): Promise<void> {
  const { allowPrivateNetworks, requestFilter, resolveHeaders } = options;
  session.on('Fetch.requestPaused', ({ requestId, request }) => {
    const url = request.url;
    const isHttp = url.startsWith('http:') || url.startsWith('https:');
    const check: Promise<TargetVerdict> = isHttp
      ? checkRequestTarget(url, { allowPrivateNetworks, requestFilter }).catch((error: unknown) => ({
          allowed: false,
          reason: `request guard error (${error instanceof Error ? error.message : String(error)})`,
        }))
      : Promise.resolve({ allowed: true });

    void check
      .then(async (verdict) => {
        if (verdict.allowed) {
          const resolved = resolveHeaders?.(url, request.headers);
          // `headers` replaces the whole list. Cookie stays out of it, because Chromium
          // adds the cookies for this URL from its own store.
          const headers =
            resolved &&
            Object.entries(resolved)
              .filter(([name]) => name.toLowerCase() !== 'cookie')
              .map(([name, value]) => ({ name, value }));
          await session.send('Fetch.continueRequest', headers ? { requestId, headers } : { requestId });
          return;
        }
        log.warn('Blocked browser request to disallowed target', {
          blockedUrl: url,
          reason: verdict.reason,
          resolvedAddress: verdict.resolvedAddress,
          filtered: verdict.filtered ?? false,
        });
        await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      })
      .catch(async () => {
        // Fail the request rather than leave it paused, for example when Chromium refuses a
        // header value. The error can quote that value, so it is not logged.
        log.debug('Could not continue a paused browser request', { url });
        await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
      })
      .catch(() => {
        // The request finished or the browser closed while the check ran.
      });
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
}

// --- Node-side connection guard ----------------------------------------------

/**
 * `lookup` for guarded agents and the egress proxy: resolves every address for the host and fails if any is
 * private. Node calls it while opening the socket, so the address checked is the address
 * connected to and there is no rebinding window. Exported for tests.
 */
export const lookupPublicAddress: LookupFunction = (hostname, options, callback) => {
  dns
    .lookup(hostname, { ...options, all: true })
    .then((addresses) => {
      const privateAddress = addresses.find((entry) => isPrivateIpAddress(entry.address));
      if (privateAddress) {
        callback(new BlockedRequestError(`${hostname} resolves to private address ${privateAddress.address}`), []);
        return;
      }
      const first = addresses[0];
      if (options.all) {
        callback(null, addresses);
      } else if (first) {
        callback(null, first.address, first.family);
      } else {
        callback(Object.assign(new Error(`No address found for ${hostname}`), { code: 'ENOTFOUND' }), []);
      }
    })
    .catch((error: NodeJS.ErrnoException) => callback(error, []));
};

/** Reason to refuse a connection whose host is already an IP literal (Node skips `lookup` for those). */
export function privateLiteralReason(host: string | null | undefined): string | null {
  const address = (host ?? '').replace(/^\[|\]$/g, '');
  if (isIP(address) === 0 || !isPrivateIpAddress(address)) return null;
  return `${address} is a private address`;
}

type ConnectionCallback = (err: Error | null, stream: Duplex) => void;

class GuardedHttpAgent extends http.Agent {
  override createConnection(options: ClientRequestArgs, callback?: ConnectionCallback): Duplex | null | undefined {
    const reason = privateLiteralReason(options.host ?? options.hostname);
    if (reason) {
      callback?.(new BlockedRequestError(reason), undefined as unknown as Duplex);
      return undefined;
    }
    return super.createConnection({ ...options, lookup: lookupPublicAddress }, callback);
  }
}

class GuardedHttpsAgent extends https.Agent {
  override createConnection(options: ClientRequestArgs, callback?: ConnectionCallback): Duplex | null | undefined {
    const reason = privateLiteralReason(options.host ?? options.hostname);
    if (reason) {
      callback?.(new BlockedRequestError(reason), undefined as unknown as Duplex);
      return undefined;
    }
    return super.createConnection({ ...options, lookup: lookupPublicAddress }, callback);
  }
}

/**
 * HTTP(S) agent that refuses to connect to private, loopback, or link-local addresses. For
 * Node-side requests whose destination a caller can choose (the LLM client). The check
 * runs per connection, so redirect hops and a re-resolved hostname are covered too; a
 * redirect to the other scheme fails because the agent only speaks `protocol`.
 */
export function createGuardedAgent(protocol: string): http.Agent {
  return protocol === 'https:' ? new GuardedHttpsAgent() : new GuardedHttpAgent();
}

/** Close a guarded fetch whose socket sees no traffic this long, as the built-in fetch does by default. */
const GUARDED_FETCH_IDLE_TIMEOUT_MS = 300_000;

/** Statuses whose responses carry no body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * `fetch` that sends every request through createGuardedAgent, for clients that take a
 * fetch function rather than an HTTP agent (the Anthropic SDK). The built-in fetch has no
 * agent hook, so this is a small fetch over node:http(s) that keeps the agent's
 * per-connection check.
 *
 * It does not follow redirects: a 3xx comes back as-is, and the caller treats it as a
 * failed request. It asks for an uncompressed body, because node:http does not decode one,
 * and buffers the request body, which is a single JSON document for an LLM call.
 */
export function createGuardedFetch(protocol: string): typeof fetch {
  const agent = createGuardedAgent(protocol);
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol !== protocol) {
      throw new BlockedRequestError(`${url.protocol} request refused by a ${protocol} connection guard`);
    }
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const headers: Record<string, string> = Object.fromEntries(request.headers);
    headers['accept-encoding'] = 'identity';
    if (body) headers['content-length'] = String(body.length);

    const transport = url.protocol === 'https:' ? https : http;
    return new Promise<Response>((resolve, reject) => {
      const req = transport.request(url, { method: request.method, headers, agent, signal: request.signal }, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          res.destroy();
          reject(new Error(`Unexpected HTTP status ${status}`));
          return;
        }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
            responseHeaders.append(name, item);
          }
        }
        const hasBody = !NULL_BODY_STATUSES.has(status) && request.method !== 'HEAD';
        const responseBody = hasBody ? (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>) : null;
        if (!hasBody) res.resume();
        resolve(new Response(responseBody, { status, statusText: res.statusMessage, headers: responseHeaders }));
      });
      req.setTimeout(GUARDED_FETCH_IDLE_TIMEOUT_MS, () => {
        req.destroy(new Error(`No data from the endpoint for ${GUARDED_FETCH_IDLE_TIMEOUT_MS / 1000} seconds`));
      });
      req.on('error', reject);
      req.end(body);
    });
  };
}
