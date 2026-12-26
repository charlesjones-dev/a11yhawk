import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ANTHROPIC_TILE_DIMENSION, getMaxImageDimension, PlaywrightService } from './playwright.js';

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
});
