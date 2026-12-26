/**
 * Lets the browser tests reach local servers through hostnames that count as public.
 *
 * A test mocks `dns/promises` to answer PUBLIC_ADDRESS for its .test names. The real address
 * check runs on that answer, and only then does this helper connect to 127.0.0.1 in its place.
 * With `allowPrivateNetworks` the browser has no egress proxy and resolves names itself, so
 * there the helper maps the names in Chromium.
 */
import net from 'node:net';
import type { LookupFunction, TcpNetConnectOpts } from 'node:net';
import { chromium } from 'playwright';
import { vi } from 'vitest';

/** The address a test's DNS mock must answer for a hostname that stands for a public site. */
export const PUBLIC_ADDRESS = '93.184.216.34';

let connectTimeLookup = false;

/** For DNS mocks: true in a lookup made while opening a connection, false in the guards' own. */
export function isConnectTimeLookup(): boolean {
  return connectTimeLookup;
}

/** Install the mapping. `extraArgs` is read at each launch. Undo with vi.restoreAllMocks(). */
export function mapPublicAddressToLoopback(extraArgs: () => string[] = () => []): void {
  const connect = net.connect.bind(net) as (options: TcpNetConnectOpts) => net.Socket;
  vi.spyOn(net, 'connect').mockImplementation(((options: TcpNetConnectOpts, ...rest: unknown[]) => {
    const { lookup } = options;
    if (!lookup) return (connect as (...args: unknown[]) => net.Socket)(options, ...rest);
    const mapped: LookupFunction = (hostname, lookupOptions, callback) => {
      connectTimeLookup = true;
      lookup(hostname, lookupOptions, (error, addresses, family) => {
        if (Array.isArray(addresses)) {
          const local = addresses.map((entry) =>
            entry.address === PUBLIC_ADDRESS ? { ...entry, address: '127.0.0.1' } : entry,
          );
          callback(error, local);
        } else {
          callback(error, addresses === PUBLIC_ADDRESS ? '127.0.0.1' : addresses, family);
        }
      });
      connectTimeLookup = false;
    };
    return connect({ ...options, lookup: mapped });
  }) as typeof net.connect);

  const launchServer = chromium.launchServer.bind(chromium);
  vi.spyOn(chromium, 'launchServer').mockImplementation((options) => {
    const args = [...(options?.args ?? []), ...extraArgs()];
    if (!args.some((arg) => arg.startsWith('--proxy-server='))) {
      args.push('--host-resolver-rules=MAP *.test 127.0.0.1');
    }
    return launchServer({ ...options, args });
  });
}
