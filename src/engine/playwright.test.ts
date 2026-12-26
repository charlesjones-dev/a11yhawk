import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScanHeader } from '../types.js';
import { EgressProxy } from './egress-proxy.js';
import { ANTHROPIC_TILE_DIMENSION, getMaxImageDimension, PlaywrightService } from './playwright.js';
import { BlockedRequestError } from './request-guard.js';

describe('getMaxImageDimension', () => {
  it('gives the Anthropic provider its own tile size whatever the model id looks like', () => {
    expect(getMaxImageDimension('claude-opus-5-5', 'anthropic')).toBe(ANTHROPIC_TILE_DIMENSION);
    expect(getMaxImageDimension('anthropic/claude-sonnet-5', 'anthropic')).toBe(ANTHROPIC_TILE_DIMENSION);
    expect(getMaxImageDimension('openai/gpt-x', 'anthropic')).toBe(ANTHROPIC_TILE_DIMENSION);
  });

  it('keeps the OpenRouter lookup keyed by the model id prefix', () => {
    expect(getMaxImageDimension('anthropic/claude-sonnet-5')).toBe(8000);
    expect(getMaxImageDimension('anthropic/claude-sonnet-5', 'openrouter')).toBe(8000);
    expect(getMaxImageDimension('google/gemini-x', 'openrouter')).toBe(3072);
    expect(getMaxImageDimension('claude-opus-5-5')).toBe(2048);
  });

  it('sizes Anthropic tiles to avoid downscaling and to fit requests with more than 20 images', () => {
    // A full tile from the 1920 px viewport, or a wider page scaled down to the tile size.
    for (const width of [1920, ANTHROPIC_TILE_DIMENSION]) {
      const visualTokens = Math.ceil(width / 28) * Math.ceil(ANTHROPIC_TILE_DIMENSION / 28);
      expect(visualTokens).toBeLessThanOrEqual(4784);
    }
    expect(ANTHROPIC_TILE_DIMENSION).toBeLessThanOrEqual(2576);
    expect(ANTHROPIC_TILE_DIMENSION).toBeLessThanOrEqual(2000);
  });
});

describe('PlaywrightService Chromium sandbox', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Playwright adds --no-sandbox unless chromiumSandbox is true, so the sandbox is on only
  // when the launch asks for it. The launch is stubbed: no browser starts.
  async function launchOptions(options: ConstructorParameters<typeof PlaywrightService>[0]) {
    const launchServer = vi.spyOn(chromium, 'launchServer').mockRejectedValue(new Error('stubbed launch'));
    await expect(new PlaywrightService(options).initialize()).rejects.toThrow('stubbed launch');
    expect(launchServer).toHaveBeenCalledTimes(1);
    return launchServer.mock.calls[0]?.[0];
  }

  it('asks for the sandbox by default', async () => {
    const options = await launchOptions({});
    expect(options?.chromiumSandbox).toBe(true);
    expect(options?.args).not.toContain('--no-sandbox');
  });

  it('turns the sandbox off only with disableSandbox', async () => {
    const options = await launchOptions({ disableSandbox: true });
    expect(options?.chromiumSandbox).toBe(false);
    expect(options?.args).toContain('--no-sandbox');
  });
});

describe('PlaywrightService initialize', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shares one launch between concurrent callers, and launches again after a failure', async () => {
    const launchServer = vi.spyOn(chromium, 'launchServer').mockRejectedValue(new Error('stubbed launch'));
    const service = new PlaywrightService();

    const results = await Promise.allSettled([service.initialize(), service.initialize()]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(launchServer).toHaveBeenCalledTimes(1);

    await expect(service.initialize()).rejects.toThrow('stubbed launch');
    expect(launchServer).toHaveBeenCalledTimes(2);
  });

  /** Stub a launch that stays pending until `finish` is called. */
  function stubPendingLaunch() {
    const server = { wsEndpoint: () => 'ws://stub', close: vi.fn().mockResolvedValue(undefined) };
    const browser = {
      isConnected: vi.fn().mockReturnValue(true),
      newContext: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      newBrowserCDPSession: async () => ({ on: vi.fn(), send: vi.fn().mockResolvedValue({}) }),
    };
    let finish: () => void = () => {};
    const launched = new Promise<void>((resolve) => (finish = resolve));
    vi.spyOn(chromium, 'launchServer').mockImplementation(async () => {
      await launched;
      return server as unknown as Awaited<ReturnType<typeof chromium.launchServer>>;
    });
    const connect = vi
      .spyOn(chromium, 'connect')
      .mockResolvedValue(browser as unknown as Awaited<ReturnType<typeof chromium.connect>>);
    return { server, browser, connect, finish };
  }

  it('closes a browser that was still launching when cleanup was called', async () => {
    const { server, browser, finish } = stubPendingLaunch();
    const service = new PlaywrightService();

    const launch = service.initialize();
    const cleanup = service.cleanup();
    finish();
    await Promise.all([launch, cleanup]);

    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(service.getCDPPort()).toBeNull();
  });

  it('closes the browser server when connecting to it fails', async () => {
    const { server, connect, finish } = stubPendingLaunch();
    connect.mockRejectedValue(new Error('stubbed connect'));
    finish();
    const service = new PlaywrightService();

    await expect(service.acquireBrowser()).rejects.toThrow('stubbed connect');
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it('does not count a failed acquire, so the last release still closes the browser', async () => {
    const { browser, connect, finish } = stubPendingLaunch();
    connect.mockRejectedValueOnce(new Error('stubbed connect'));
    finish();
    const service = new PlaywrightService();

    await expect(service.acquireBrowser()).rejects.toThrow('stubbed connect');
    await service.acquireBrowser();
    await service.releaseBrowser();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('sends the browser through the egress proxy, and closes the proxy after the browser', async () => {
    const { server, finish } = stubPendingLaunch();
    finish();
    const close = vi.spyOn(EgressProxy.prototype, 'close');
    const service = new PlaywrightService();

    await service.initialize();
    const args = vi.mocked(chromium.launchServer).mock.calls[0]?.[0]?.args;
    expect(args).toContainEqual(expect.stringMatching(/^--proxy-server=socks5:\/\/127\.0\.0\.1:\d+$/));
    expect(args).toContain('--proxy-bypass-list=<-loopback>');
    expect(close).not.toHaveBeenCalled();

    await service.cleanup();
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.invocationCallOrder[0]).toBeGreaterThan(server.close.mock.invocationCallOrder[0] ?? Infinity);
  });

  it('starts no proxy with allowPrivateNetworks', async () => {
    const { finish } = stubPendingLaunch();
    finish();
    const listen = vi.spyOn(EgressProxy.prototype, 'listen');
    const service = new PlaywrightService({ allowPrivateNetworks: true });

    await service.initialize();
    await service.cleanup();
    expect(listen).not.toHaveBeenCalled();
    const args = vi.mocked(chromium.launchServer).mock.calls[0]?.[0]?.args;
    expect(args?.join(' ')).not.toMatch(/proxy|host-resolver|webrtc/);
  });

  it('closes the proxy when the launch or the connection fails, or closing the browser does', async () => {
    const close = vi.spyOn(EgressProxy.prototype, 'close');

    const launchServer = vi.spyOn(chromium, 'launchServer').mockRejectedValue(new Error('stubbed launch'));
    await expect(new PlaywrightService().initialize()).rejects.toThrow('stubbed launch');
    expect(close).toHaveBeenCalledTimes(1);
    launchServer.mockRestore();

    const { server, connect, finish } = stubPendingLaunch();
    finish();
    connect.mockRejectedValueOnce(new Error('stubbed connect'));
    await expect(new PlaywrightService().initialize()).rejects.toThrow('stubbed connect');
    expect(close).toHaveBeenCalledTimes(2);

    server.close.mockRejectedValue(new Error('stubbed close'));
    const service = new PlaywrightService();
    await service.initialize();
    await expect(service.cleanup()).rejects.toThrow('stubbed close');
    expect(close).toHaveBeenCalledTimes(3);
  });

  it('replaces a crashed browser, and closes the proxy it leaves behind', async () => {
    const { browser, finish } = stubPendingLaunch();
    finish();
    const close = vi.spyOn(EgressProxy.prototype, 'close');
    const service = new PlaywrightService();
    await service.initialize();
    await service.initialize();
    expect(chromium.launchServer).toHaveBeenCalledTimes(1);

    browser.isConnected.mockReturnValueOnce(false);
    expect(service.getCDPPort()).toBeNull();
    browser.isConnected.mockReturnValueOnce(false);
    await service.initialize();
    expect(chromium.launchServer).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    await service.cleanup();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('frees its slot, timer and context when a scan fails before the capture', async () => {
    const { browser, finish } = stubPendingLaunch();
    finish();
    const context = { newPage: vi.fn().mockRejectedValue(new Error('stubbed page')), close: vi.fn() };
    const badHeaders = [null] as unknown as ScanHeader[];
    browser.newContext.mockRejectedValueOnce(new Error('stubbed context')).mockResolvedValue(context);
    const service = new PlaywrightService();
    service.setConcurrency(1);
    const setTimer = vi.spyOn(globalThis, 'setTimeout');

    // With one slot, a leaked slot would keep the next call waiting.
    await expect(
      service.analyzePage('https://example.com/', 'test/model', undefined, undefined, badHeaders),
    ).rejects.toThrow(TypeError);
    await expect(service.analyzePage('https://example.com/', 'test/model')).rejects.toThrow('stubbed context');
    await expect(service.analyzePage('https://example.com/', 'test/model')).rejects.toThrow('stubbed page');
    await expect(service.analyzePage('https://example.com/', 'test/model')).rejects.toThrow('stubbed page');
    expect(context.close).toHaveBeenCalledTimes(2);
    // A timer left running would reject 90 seconds later with nothing to handle it.
    expect(setTimer.mock.calls.filter(([, delay]) => delay === 90_000)).toHaveLength(0);
    await service.cleanup();
  });

  it('names the cause of a proxy failure, and leaves other errors that quote its name alone', async () => {
    const { browser, finish } = stubPendingLaunch();
    finish();
    const goto = vi.fn();
    const page = { addInitScript: vi.fn(), on: vi.fn(), goto, mainFrame: vi.fn() };
    const context = { newPage: async () => page, route: vi.fn(), on: vi.fn(), close: vi.fn() };
    browser.newContext.mockResolvedValue(context);
    const failure = vi.spyOn(EgressProxy.prototype, 'failureFor');
    const service = new PlaywrightService();
    const url = 'https://site.test/?net::ERR_SOCKS_CONNECTION_FAILED';
    const capture = (netError: string) => {
      goto.mockRejectedValue(new Error(`page.goto: net::${netError} at ${url}`));
      return service.analyzePage(url, 'test/model');
    };

    failure.mockReturnValue({ blocked: true, netError: 'ERR_CONNECTION_FAILED' });
    await expect(capture('ERR_SOCKS_CONNECTION_FAILED')).rejects.toThrow(BlockedRequestError);
    await expect(capture('ERR_CERT_DATE_INVALID')).rejects.toThrow('page.goto: net::ERR_CERT_DATE_INVALID at');

    failure.mockReturnValue({ blocked: false, netError: 'ERR_NAME_NOT_RESOLVED' });
    await expect(capture('ERR_SOCKS_CONNECTION_FAILED')).rejects.toThrow('page.goto: net::ERR_NAME_NOT_RESOLVED at');
    await service.cleanup();
  });
});
