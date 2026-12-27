/**
 * Connect-time egress check for the scan browser.
 *
 * The request guards (request-guard.ts) decide on a URL before the browser fetches it. They
 * don't see every connection: Chromium's `Fetch` interception doesn't pause WebSockets, and
 * a hostname the guards looked up could resolve to another address when the browser connects.
 * This module closes both gaps one layer down. Chromium sends every TCP connection through a
 * SOCKS5 proxy inside this process, and the proxy resolves the hostname, refuses a private,
 * loopback, or link-local answer, and connects to the addresses it checked. That holds for
 * http, https, ws and wss, for pages, workers and Lighthouse's page.
 *
 * SOCKS5 rather than an HTTP proxy, because every connection is then a plain TCP tunnel with
 * the hostname in front, whatever protocol runs over it. TLS stays between Chromium and the
 * site. Only CONNECT is implemented.
 *
 * UDP does not go through a SOCKS5 proxy, so chromiumArgs() also turns off the UDP that a
 * page can start: WebRTC may only use the proxy, and Chromium does not use QUIC
 * (HTTP/3, WebTransport) behind a proxy.
 *
 * The listener is on 127.0.0.1, on a port the OS picks, and has no authentication because
 * Chromium cannot send SOCKS5 credentials. Another local process can use it to reach public
 * addresses only, which it could do without the proxy.
 *
 * Not used with `allowPrivateNetworks`: it would accept every address.
 */
import { ADDRCONFIG } from 'node:dns';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Logger } from '../logger/index.js';
import { BlockedRequestError, lookupPublicAddress, privateLiteralReason } from './request-guard.js';

/** Close a client that has not sent its whole SOCKS5 request after this long. */
const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * How long to wait for one of a host's addresses before trying the next. Node gives up on the
 * earlier address when this runs out, and its default of 250 ms is shorter than the round trip
 * to a distant server. This also covers one retransmitted SYN.
 */
const ADDRESS_ATTEMPT_TIMEOUT_MS = 1_500;

/** Most targets whose last failure is remembered. */
const MAX_FAILURES = 1_000;

const SOCKS_VERSION = 5;
const NO_AUTH = 0;
const NO_ACCEPTABLE_AUTH = 0xff;
const CONNECT = 1;
const ADDRESS_IPV4 = 1;
const ADDRESS_HOSTNAME = 3;
const ADDRESS_IPV6 = 4;

const REPLY_SUCCEEDED = 0;
const REPLY_GENERAL_FAILURE = 1;
const REPLY_NOT_ALLOWED = 2;
const REPLY_COMMAND_NOT_SUPPORTED = 7;

/** Chromium's error for each socket error, which it reports itself when it connects directly. */
const NET_ERRORS: Record<string, string> = {
  ENOTFOUND: 'ERR_NAME_NOT_RESOLVED',
  ENODATA: 'ERR_NAME_NOT_RESOLVED',
  EAI_AGAIN: 'ERR_NAME_NOT_RESOLVED',
  ECONNREFUSED: 'ERR_CONNECTION_REFUSED',
  ECONNRESET: 'ERR_CONNECTION_RESET',
  ETIMEDOUT: 'ERR_CONNECTION_TIMED_OUT',
  EHOSTUNREACH: 'ERR_ADDRESS_UNREACHABLE',
  ENETUNREACH: 'ERR_ADDRESS_UNREACHABLE',
};

/** Why the proxy could not open a connection. */
export interface EgressFailure {
  /** True when the target's address is private; false when the connection itself failed. */
  blocked: boolean;
  /** Chromium error name for the failure, because Chromium reports only a proxy error. */
  netError: string;
}

interface Target {
  host: string;
  port: number;
}

/** A SOCKS5 request the proxy refuses to serve, with the reply to send. */
class SocksError extends Error {
  constructor(
    message: string,
    readonly reply: Buffer,
  ) {
    super(message);
  }
}

/** A reply with an empty bound address, which Chromium does not read. */
function socksReply(code: number): Buffer {
  return Buffer.from([SOCKS_VERSION, code, 0, ADDRESS_IPV4, 0, 0, 0, 0, 0, 0]);
}

/** Send a last reply and close, without waiting for the client to close its side. */
function endWith(client: Duplex, reply: Buffer): void {
  client.end(reply, () => client.destroy());
}

/** Read exactly `size` bytes and leave the rest in the stream. */
function readBytes(stream: Duplex, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (stream.destroyed) {
      reject(new Error('Connection closed during the SOCKS5 handshake'));
      return;
    }
    const stop = () => {
      stream.off('readable', read);
      stream.off('close', fail);
    };
    const fail = () => {
      stop();
      reject(new Error('Connection closed during the SOCKS5 handshake'));
    };
    const read = () => {
      const chunk = stream.read(size) as Buffer | null;
      if (chunk === null) return;
      // At the end of the stream, read() returns whatever is left.
      if (chunk.length < size) return fail();
      stop();
      resolve(chunk);
    };
    stream.on('readable', read);
    stream.on('close', fail);
    read();
  });
}

/** Run the SOCKS5 handshake up to the reply, and return the requested target. */
async function readTarget(client: Duplex): Promise<Target> {
  const [version, methodCount = 0] = await readBytes(client, 2);
  if (version !== SOCKS_VERSION || methodCount === 0) throw new Error('Not a SOCKS5 greeting');
  const methods = await readBytes(client, methodCount);
  if (!methods.includes(NO_AUTH)) {
    throw new SocksError('No supported SOCKS5 method', Buffer.from([SOCKS_VERSION, NO_ACCEPTABLE_AUTH]));
  }
  client.write(Buffer.from([SOCKS_VERSION, NO_AUTH]));

  const [requestVersion, command, , addressType] = await readBytes(client, 4);
  if (requestVersion !== SOCKS_VERSION) throw new Error('Not a SOCKS5 request');
  if (command !== CONNECT) {
    throw new SocksError('Unsupported SOCKS5 command', socksReply(REPLY_COMMAND_NOT_SUPPORTED));
  }
  const host = await readHost(client, addressType);
  const port = (await readBytes(client, 2)).readUInt16BE();
  return { host, port };
}

async function readHost(client: Duplex, addressType: number | undefined): Promise<string> {
  switch (addressType) {
    case ADDRESS_IPV4:
      return (await readBytes(client, 4)).join('.');
    case ADDRESS_IPV6: {
      const bytes = await readBytes(client, 16);
      return Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(':');
    }
    case ADDRESS_HOSTNAME: {
      const [length = 0] = await readBytes(client, 1);
      if (length === 0) throw new Error('Empty SOCKS5 hostname');
      return bareHost((await readBytes(client, length)).toString('latin1'));
    }
    default:
      throw new Error('Unknown SOCKS5 address type');
  }
}

/** Lowercase, without the brackets of an IPv6 literal. */
function bareHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '');
}

function targetKey({ host, port }: Target): string {
  return `${host} ${port}`;
}

/**
 * Open a TCP connection to a public address of `host`. Node calls the lookup while it opens
 * the socket and connects only to the addresses the lookup returned, so there is no second
 * resolution between the check and the connection.
 */
function connectPublic({ host, port }: Target): net.Socket {
  const reason = privateLiteralReason(host);
  if (reason) throw new BlockedRequestError(reason);
  return net.connect({
    host,
    port,
    lookup: lookupPublicAddress,
    // Without it, a host that has no IPv6 route would try a site's IPv6 addresses as well.
    hints: ADDRCONFIG,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: ADDRESS_ATTEMPT_TIMEOUT_MS,
    noDelay: true,
  });
}

/** The scan browser's outbound proxy. One per browser: start it first and close it last. */
export class EgressProxy {
  private readonly server = net.createServer({ noDelay: true }, (client) => this.serve(client));
  private readonly streams = new Set<Duplex>();
  /** Last failure per target, oldest first. Only read after Chromium reports a proxy failure. */
  private readonly failures = new Map<string, EgressFailure>();

  constructor(private readonly log: Logger) {}

  /** Listen on a free loopback port. */
  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        // A failed accept (out of file descriptors, for example) loses that connection only.
        this.server.on('error', (error) => this.log.warn('Egress proxy error', { errorMessage: error.message }));
        resolve();
      });
    });
  }

  /** Stop listening and drop every open connection. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const stream of this.streams) stream.destroy();
    await closed;
  }

  /** Chromium switches that leave the proxy as the browser's only way out. */
  chromiumArgs(): string[] {
    const { port } = this.server.address() as AddressInfo;
    return [
      `--proxy-server=socks5://127.0.0.1:${port}`,
      // Chromium connects to loopback targets directly unless this rule removes that default.
      '--proxy-bypass-list=<-loopback>',
      // The proxy resolves every name, so Chromium needs no DNS of its own. This also stops
      // DNS prefetches. The exception is for the proxy's own address.
      '--host-resolver-rules=MAP * ^NOTFOUND, EXCLUDE 127.0.0.1',
      // WebRTC sends UDP straight to any address a page names. This limits it to TCP through
      // the proxy.
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ];
  }

  /** Why the last connection to the host and port of `url` failed, if it did. */
  failureFor(url: string): EgressFailure | undefined {
    const { hostname, port, protocol } = new URL(url);
    const defaultPort = protocol === 'https:' ? 443 : 80;
    return this.failures.get(targetKey({ host: bareHost(hostname), port: Number(port) || defaultPort }));
  }

  /** Serve one SOCKS5 client. Public so tests can pass an in-memory stream. */
  serve(client: Duplex): void {
    this.track(client);
    const timer = setTimeout(() => client.destroy(), HANDSHAKE_TIMEOUT_MS);
    readTarget(client)
      .then((target) => this.tunnel(client, target))
      .catch((error: unknown) => {
        if (error instanceof SocksError) endWith(client, error.reply);
        else client.destroy();
      })
      .finally(() => clearTimeout(timer));
  }

  private tunnel(client: Duplex, target: Target): void {
    if (client.destroyed) return;
    let upstream: net.Socket;
    try {
      upstream = connectPublic(target);
    } catch (error) {
      this.refuse(client, target, error);
      return;
    }
    this.track(upstream);
    client.once('close', () => upstream.destroy());

    const onConnectError = (error: Error) => this.refuse(client, target, error);
    upstream.once('error', onConnectError);
    upstream.once('connect', () => {
      upstream.off('error', onConnectError);
      // After the site ends the connection, pipe() has ended the client too, and the client
      // may still have bytes to deliver. Any other close is a broken connection.
      upstream.once('close', () => {
        if (!client.writableEnded) client.destroy();
      });
      client.write(socksReply(REPLY_SUCCEEDED));
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }

  private refuse(client: Duplex, target: Target, error: unknown): void {
    const blocked = error instanceof BlockedRequestError;
    const code = (error as NodeJS.ErrnoException).code ?? '';
    const key = targetKey(target);
    this.failures.delete(key);
    this.failures.set(key, { blocked, netError: NET_ERRORS[code] ?? 'ERR_CONNECTION_FAILED' });
    if (this.failures.size > MAX_FAILURES) {
      this.failures.delete(this.failures.keys().next().value as string);
    }

    endWith(client, socksReply(blocked ? REPLY_NOT_ALLOWED : REPLY_GENERAL_FAILURE));

    try {
      if (blocked) {
        this.log.warn('Blocked browser connection to a private address', { ...target, reason: error.message });
      } else {
        this.log.debug('Browser connection failed', { ...target, code });
      }
    } catch {
      // This runs in a socket event, where an error from the host's logger would end the process.
    }
  }

  /** Close the stream with the proxy, and keep an 'error' event from ending the process. */
  private track(stream: Duplex): void {
    this.streams.add(stream);
    stream.on('error', () => {});
    stream.once('close', () => this.streams.delete(stream));
  }
}
