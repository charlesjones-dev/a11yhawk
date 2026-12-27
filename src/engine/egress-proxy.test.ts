import net from 'node:net';
import { duplexPair, type Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLookup } = vi.hoisted(() => ({ mockLookup: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: mockLookup }));

import type { Logger } from '../logger/index.js';
import { EgressProxy } from './egress-proxy.js';

/**
 * Clients are in-memory streams, so these tests open no port. `net.connect` is stubbed: the
 * stub runs the lookup it was given, as Node does, and records the addresses it would dial.
 */
const warn = vi.fn();
const log = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as unknown as Logger;

let dialed: string[] = [];
/** The site's end of the connection the proxy opened last. */
let site: Duplex;
let connectError: NodeJS.ErrnoException | undefined;

function stubConnect(): void {
  vi.spyOn(net, 'connect').mockImplementation(((options: net.TcpNetConnectOpts) => {
    const [socket, remote] = duplexPair();
    site = remote;
    site.on('error', () => {});
    const open = (addresses: string[]) => {
      dialed.push(...addresses.map((address) => `${address}:${options.port}`));
      if (connectError) socket.destroy(connectError);
      else socket.emit('connect');
    };
    const host = options.host ?? '';
    if (net.isIP(host)) {
      setImmediate(() => open([host]));
    } else {
      options.lookup?.(host, { all: true }, (error, addresses) => {
        if (error) socket.destroy(error);
        else open((addresses as { address: string }[]).map((entry) => entry.address));
      });
    }
    return socket;
  }) as unknown as typeof net.connect);
}

const GREETING = Buffer.from([5, 1, 0]);

function request(host: string, port: number, command = 1): Buffer {
  const name = Buffer.from(host, 'latin1');
  return Buffer.concat([Buffer.from([5, command, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])]);
}

function requestAddress(type: 1 | 4, bytes: number[], port: number): Buffer {
  return Buffer.from([5, 1, 0, type, ...bytes, port >> 8, port & 0xff]);
}

class Client {
  readonly stream: Duplex;
  readonly closed: Promise<void>;
  private received = Buffer.alloc(0);

  constructor(proxy: EgressProxy) {
    const [near, far] = duplexPair();
    this.stream = near;
    near.on('error', () => {});
    near.on('data', (chunk: Buffer) => (this.received = Buffer.concat([this.received, chunk])));
    this.closed = new Promise((resolve) => near.once('end', resolve).once('close', resolve));
    proxy.serve(far);
  }

  /** The next `size` bytes from the proxy. */
  async read(size: number): Promise<Buffer> {
    await vi.waitFor(() => expect(this.received.length).toBeGreaterThanOrEqual(size));
    const bytes = this.received.subarray(0, size);
    this.received = this.received.subarray(size);
    return bytes;
  }

  /** Send a whole handshake and return the reply code. */
  async connect(connectRequest: Buffer): Promise<number | undefined> {
    this.stream.write(GREETING);
    expect([...(await this.read(2))]).toEqual([5, 0]);
    this.stream.write(connectRequest);
    return (await this.read(10))[1];
  }
}

describe('EgressProxy', () => {
  let proxy: EgressProxy;

  beforeEach(() => {
    proxy = new EgressProxy(log);
    dialed = [];
    connectError = undefined;
    warn.mockClear();
    mockLookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    stubConnect();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('connects to the address it checked and passes bytes both ways', async () => {
    const client = new Client(proxy);
    expect(await client.connect(request('example.test', 443))).toBe(0);
    expect(dialed).toEqual(['93.184.216.34:443']);
    expect(mockLookup).toHaveBeenCalledTimes(1);

    const atSite = new Promise((resolve) => site.once('data', (chunk: Buffer) => resolve(chunk.toString())));
    client.stream.write('hello');
    expect(await atSite).toBe('hello');
    site.write('world');
    expect((await client.read(5)).toString()).toBe('world');
  });

  it('handles a handshake that arrives one byte at a time', async () => {
    const client = new Client(proxy);
    for (const byte of Buffer.concat([GREETING, request('example.test', 80)])) client.stream.write(Buffer.from([byte]));
    expect([...(await client.read(12))].slice(0, 4)).toEqual([5, 0, 5, 0]);
    expect(dialed).toEqual(['93.184.216.34:80']);
  });

  it.each([
    ['127.0.0.1'],
    ['169.254.169.254'],
    ['10.0.0.5'],
    ['::1'],
    ['[::1]'],
    ['::ffff:127.0.0.1'],
    ['fe80::1'],
    ['0.0.0.0'],
  ])('refuses the private address %s without opening a socket', async (host) => {
    expect(await new Client(proxy).connect(request(host, 80))).toBe(2);
    expect(net.connect).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('refuses private addresses sent in binary form', async () => {
    expect(await new Client(proxy).connect(requestAddress(1, [127, 0, 0, 1], 80))).toBe(2);
    const loopback6 = [...Array<number>(15).fill(0), 1];
    expect(await new Client(proxy).connect(requestAddress(4, loopback6, 80))).toBe(2);
    expect(net.connect).not.toHaveBeenCalled();
  });

  it('connects to a public address sent in binary form', async () => {
    expect(await new Client(proxy).connect(requestAddress(1, [93, 184, 216, 34], 80))).toBe(0);
    expect(dialed).toEqual(['93.184.216.34:80']);
  });

  it('refuses a hostname when any of its addresses is private', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    expect(await new Client(proxy).connect(request('rebind.test', 80))).toBe(2);
    expect(dialed).toEqual([]);
    expect(proxy.failureFor('http://rebind.test/')).toMatchObject({ blocked: true });
  });

  it('checks a hostname again on every connection', async () => {
    expect(await new Client(proxy).connect(request('rebind.test', 80))).toBe(0);
    mockLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    expect(await new Client(proxy).connect(request('rebind.test', 80))).toBe(2);
    expect(dialed).toEqual(['93.184.216.34:80']);
  });

  it.each([
    ['ENOTFOUND', 'ERR_NAME_NOT_RESOLVED'],
    ['ECONNREFUSED', 'ERR_CONNECTION_REFUSED'],
    ['EPIPE', 'ERR_CONNECTION_FAILED'],
  ])('reports %s as %s', async (code, netError) => {
    connectError = Object.assign(new Error(code), { code });
    expect(await new Client(proxy).connect(request('down.test', 443))).toBe(1);
    expect(proxy.failureFor('https://DOWN.test/path')).toEqual({ blocked: false, netError });
    expect(proxy.failureFor('http://down.test/')).toBeUndefined();
  });

  it('closes a refused client that keeps its own side open', async () => {
    const [near, far] = duplexPair();
    proxy.serve(far);
    near.resume();
    near.write(Buffer.concat([GREETING, request('127.0.0.1', 80)]));
    await vi.waitFor(() => expect(far.destroyed).toBe(true));
  });

  it("survives an error from the host's logger", async () => {
    warn.mockImplementationOnce(() => {
      throw new Error('logger failed');
    });
    mockLookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    expect(await new Client(proxy).connect(request('internal.test', 80))).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('refuses UDP ASSOCIATE and BIND', async () => {
    for (const command of [2, 3]) {
      expect(await new Client(proxy).connect(request('example.test', 53, command))).toBe(7);
    }
    expect(net.connect).not.toHaveBeenCalled();
  });

  it('drops a client that does not speak SOCKS5', async () => {
    const client = new Client(proxy);
    client.stream.write('GET http://127.0.0.1/ HTTP/1.1\r\n\r\n');
    await client.closed;
    expect(net.connect).not.toHaveBeenCalled();
  });

  it('refuses a client that offers no supported authentication method', async () => {
    const client = new Client(proxy);
    client.stream.write(Buffer.from([5, 1, 2]));
    expect([...(await client.read(2))]).toEqual([5, 0xff]);
  });

  it('drops a client that never finishes the handshake', async () => {
    vi.useFakeTimers();
    const [near, far] = duplexPair();
    proxy.serve(far);
    near.write(GREETING);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(far.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(far.destroyed).toBe(true);
  });

  it('delivers everything the site sent before it ended the connection', async () => {
    const client = new Client(proxy);
    await client.connect(request('example.test', 80));
    const body = Buffer.alloc(300_000, 'x');
    site.end(body);
    expect((await client.read(body.length)).equals(body)).toBe(true);
    await client.closed;
  });

  it('closes the site connection when the client goes away', async () => {
    const [near, far] = duplexPair();
    proxy.serve(far);
    near.resume();
    near.write(Buffer.concat([GREETING, request('example.test', 80)]));
    await vi.waitFor(() => expect(dialed).toHaveLength(1));
    const opened = vi.mocked(net.connect).mock.results[0]?.value as net.Socket;
    far.destroy();
    await vi.waitFor(() => expect(opened.destroyed).toBe(true));
  });
});
