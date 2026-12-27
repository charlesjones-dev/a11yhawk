/**
 * Custom scan headers on redirects, with real Chromium and two local servers. Each server is
 * its own origin, and each records the headers it receives.
 *
 *   A11YHAWK_BROWSER_TEST=1 npx vitest run src/engine/scoped-headers.integration.test.ts
 *
 * Node's DNS is mocked so the two .test names validate as public in the default posture, and
 * Chromium maps both to 127.0.0.1 with --host-resolver-rules.
 */
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

import type { ScanHeader } from '../types.js';
import { PlaywrightService } from './playwright.js';

const CUSTOM_HEADERS: ScanHeader[] = [
  { type: 'authorization', key: 'Authorization', value: 'scan-token' },
  { type: 'header', key: 'X-Api-Key', value: 'scan-key' },
];
const SENT = { authorization: 'Bearer scan-token', apiKey: 'scan-key' };
const NOT_SENT = { authorization: undefined, apiKey: undefined };

interface ReceivedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

class RecordingServer {
  private requests: ReceivedRequest[] = [];
  private readonly server: Server;

  constructor(
    private readonly host: string,
    respond: (path: string, res: ServerResponse) => void,
  ) {
    this.server = createServer((req, res) => {
      const request = { method: req.method ?? '', path: req.url ?? '/', headers: req.headers, body: '' };
      this.requests.push(request);
      req.on('data', (chunk: Buffer) => (request.body += chunk.toString()));
      req.on('end', () => respond(request.path, res));
    });
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  close(): Promise<unknown> {
    return new Promise((resolve) => this.server.close(resolve));
  }

  reset(): void {
    this.requests = [];
  }

  url(path: string): string {
    return `http://${this.host}:${(this.server.address() as AddressInfo).port}${path}`;
  }

  hasReceived(path: string): boolean {
    return this.requests.some((request) => request.path === path);
  }

  /** Every request the server received for `path`. Fails when none arrived. */
  received(path: string): ReceivedRequest[] {
    const requests = this.requests.filter((request) => request.path === path);
    if (requests.length === 0) throw new Error(`${this.host} got no request for ${path}`);
    return requests;
  }

  /** Check the two custom headers on every request received for `path`. */
  expectCustomHeaders(path: string, expected: { authorization: unknown; apiKey: unknown }): void {
    for (const { headers } of this.received(path)) {
      expect({ authorization: headers.authorization, apiKey: headers['x-api-key'] }, path).toEqual(expected);
    }
  }
}

function html(res: ServerResponse, body: string): void {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><html lang="en"><head><title>Page</title></head><body><main>${body}</main></body></html>`);
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string> = {}): void {
  res.writeHead(302, { location, ...headers }).end();
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };

describe.runIf(process.env.A11YHAWK_BROWSER_TEST === '1').each([
  { posture: 'default', allowPrivateNetworks: false },
  { posture: 'allowPrivateNetworks', allowPrivateNetworks: true },
])('custom scan headers on redirects ($posture)', ({ allowPrivateNetworks }) => {
  const service = new PlaywrightService({ allowPrivateNetworks });
  let scansOverlapped = false;

  const target = new RecordingServer('scan-target.test', (path, res) => {
    switch (path) {
      case '/to-other-origin':
        return redirect(res, other.url('/set-cookie'));
      case '/moved':
        return redirect(res, '/page');
      case '/round-trip':
        return redirect(res, other.url('/back'));
      case '/script.js':
        return redirect(res, other.url('/script.js'), CORS);
      case '/popup':
        return redirect(res, other.url('/popup'));
      case '/frame':
        return redirect(res, other.url('/frame'));
      case '/with-requests?id=7':
        return html(
          res,
          `<script src="/script.js"></script>
           <iframe title="Frame" src="/frame"></iframe>
           <script>
             fetch('${other.url('/api')}', { headers: { 'X-Api-Key': 'page-key' } }).catch(() => {});
             fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
             window.open('/popup');
           </script>`,
        );
      default:
        return html(res, '<h1>Target</h1>');
    }
  });

  const other = new RecordingServer('other-origin.test', (path, res) => {
    switch (path) {
      case '/set-cookie':
        return redirect(res, '/landing', { 'set-cookie': 'visit=1' });
      case '/back':
        return redirect(res, target.url('/returned'));
      case '/script.js':
        res.writeHead(200, { 'content-type': 'text/javascript', ...CORS });
        return res.end(`fetch('/script-ran');`);
      case '/api':
        return res.writeHead(204, CORS).end();
      case '/own-scan':
        // Keep this scan open until the other one has been redirected here.
        return void vi
          .waitUntil(() => other.hasReceived('/landing'), { timeout: 30_000 })
          .then(() => (scansOverlapped = true))
          .catch(() => {})
          .finally(() => html(res, ''));
      default:
        return html(res, '<h1>Other</h1>');
    }
  });

  const capture = (url: string) =>
    service.analyzePage(url, 'test/model', undefined, undefined, CUSTOM_HEADERS, undefined, {
      captureScreenshot: false,
    });

  beforeAll(async () => {
    await Promise.all([target.listen(), other.listen()]);
    const launchServer = chromium.launchServer.bind(chromium);
    vi.spyOn(chromium, 'launchServer').mockImplementation((options) =>
      launchServer({
        ...options,
        args: [...(options?.args ?? []), '--host-resolver-rules=MAP *.test 127.0.0.1'],
      }),
    );
    await service.initialize();
  }, 60_000);

  beforeEach(() => {
    target.reset();
    other.reset();
  });

  afterAll(async () => {
    await service.cleanup();
    vi.restoreAllMocks();
    await Promise.all([target.close(), other.close()]);
  });

  it('sends them to the target and not to another origin it redirects to', async () => {
    const result = await capture(target.url('/to-other-origin'));

    expect(result.finalUrl).toBe(other.url('/landing'));
    target.expectCustomHeaders('/to-other-origin', SENT);
    other.expectCustomHeaders('/set-cookie', NOT_SENT);
    other.expectCustomHeaders('/landing', NOT_SENT);
    // Other headers still arrive, and the browser still adds its own cookies.
    expect(other.received('/landing')[0]?.headers).toMatchObject({
      cookie: 'visit=1',
      'accept-language': 'en-US',
    });
  }, 60_000);

  it('keeps them on a redirect within the target origin', async () => {
    await capture(target.url('/moved'));

    target.expectCustomHeaders('/moved', SENT);
    target.expectCustomHeaders('/page', SENT);
  }, 60_000);

  it('sends them again when a redirect chain returns to the target origin', async () => {
    await capture(target.url('/round-trip'));

    other.expectCustomHeaders('/back', NOT_SENT);
    target.expectCustomHeaders('/returned', SENT);
  }, 60_000);

  it('applies the same rule to subresources, iframes and popups, and keeps a header the page set itself', async () => {
    await capture(target.url('/with-requests?id=7'));

    for (const path of ['/script.js', '/frame', '/popup']) {
      target.expectCustomHeaders(path, SENT);
      other.expectCustomHeaders(path, NOT_SENT);
    }
    // The page address has a query, and only its origin is sent as the referrer.
    expect(target.received('/script.js')[0]?.headers.referer).toBe(target.url('/'));
    expect(other.received('/script.js')[0]?.headers.referer).toBe(target.url('/'));
    // The redirected script still loads and runs, and a POST keeps its type and body.
    expect(target.hasReceived('/script-ran')).toBe(true);
    target.expectCustomHeaders('/submit', SENT);
    expect(target.received('/submit')[0]).toMatchObject({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    other.expectCustomHeaders('/api', { authorization: undefined, apiKey: 'page-key' });
  }, 60_000);

  it('keeps concurrent scans apart when they use the same headers', async () => {
    const otherScan = capture(other.url('/own-scan'));
    await vi.waitFor(() => expect(other.hasReceived('/own-scan')).toBe(true), { timeout: 30_000 });
    await Promise.all([otherScan, capture(target.url('/to-other-origin'))]);

    expect(scansOverlapped).toBe(true);
    other.expectCustomHeaders('/own-scan', SENT);
    target.expectCustomHeaders('/to-other-origin', SENT);
    other.expectCustomHeaders('/set-cookie', NOT_SENT);
    other.expectCustomHeaders('/landing', NOT_SENT);
  }, 60_000);

  it('applies the same rule in the annotation pass', async () => {
    await service.resolveElementBoundingBoxes(
      target.url('/to-other-origin'),
      ['h1'],
      CUSTOM_HEADERS,
      undefined,
      target.url('/'),
    );

    target.expectCustomHeaders('/to-other-origin', SENT);
    other.expectCustomHeaders('/set-cookie', NOT_SENT);
    other.expectCustomHeaders('/landing', NOT_SENT);
  }, 60_000);
});
