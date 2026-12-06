import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const {
  handleProtocol,
  fromId,
  mockPorts,
  mockApp,
} = vi.hoisted(() => {
  const mockPorts: Array<{
    on: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    postMessage: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    _emitMessage: (data: unknown) => void;
  }> = [];

  return {
    handleProtocol: vi.fn(),
    fromId: vi.fn(),
    mockPorts,
    mockApp: { isPackaged: false },
  };
});

vi.mock('electron', () => {
  class MockMessageChannelMain {
    port1: (typeof mockPorts)[number];
    port2: Record<string, unknown>;
    constructor() {
      const listeners: Record<string, Array<(event: { data: unknown }) => void>> = {};
      const p1 = {
        on: vi.fn((ev: string, cb: (event: { data: unknown }) => void) => {
          (listeners[ev] ??= []).push(cb);
        }),
        start: vi.fn(),
        postMessage: vi.fn(),
        close: vi.fn(),
        _emitMessage: (data: unknown) => {
          for (const cb of listeners.message ?? []) cb({ data });
        },
      };
      mockPorts.push(p1);
      this.port1 = p1;
      this.port2 = { _isMockPort2: true };
    }
  }

  return {
    app: mockApp,
    MessageChannelMain: MockMessageChannelMain,
    session: {
      defaultSession: {
        protocol: { handle: handleProtocol },
      },
    },
    webContents: { fromId },
  };
});

import {
  PLUGIN_ISOLATION_PROBE_ENV,
  PLUGIN_ISOLATION_PROBE_GLOBAL,
  handleProbeSandboxRequest,
  installPluginIsolationProbe,
  isAllowedProbeFrameUrl,
  isPluginIsolationProbeEnabled,
} from './plugin-isolation-probe';
import {
  PLUGIN_ISOLATION_PROBE_PORT_CHANNEL,
  PLUGIN_SANDBOX_PROTOCOL_SCHEME,
} from '../shared/plugin-protocol-url';
import { PLUGIN_SANDBOX_CSP } from './plugin-protocol';

describe('plugin-isolation-probe (dormant test-only seam)', () => {
  const prevEnv = process.env[PLUGIN_ISOLATION_PROBE_ENV];

  beforeEach(() => {
    vi.clearAllMocks();
    mockPorts.length = 0;
    mockApp.isPackaged = false;
    delete process.env[PLUGIN_ISOLATION_PROBE_ENV];
    delete (globalThis as Record<string, unknown>)[PLUGIN_ISOLATION_PROBE_GLOBAL];
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[PLUGIN_ISOLATION_PROBE_ENV];
    else process.env[PLUGIN_ISOLATION_PROBE_ENV] = prevEnv;
    delete (globalThis as Record<string, unknown>)[PLUGIN_ISOLATION_PROBE_GLOBAL];
  });

  it('is completely dormant by default and in packaged builds', () => {
    expect(isPluginIsolationProbeEnabled()).toBe(false);
    installPluginIsolationProbe();
    expect(handleProtocol).not.toHaveBeenCalled();
    expect((globalThis as Record<string, unknown>)[PLUGIN_ISOLATION_PROBE_GLOBAL]).toBeUndefined();

    process.env[PLUGIN_ISOLATION_PROBE_ENV] = '1';
    mockApp.isPackaged = true;
    expect(isPluginIsolationProbeEnabled()).toBe(false);
    installPluginIsolationProbe();
    expect(handleProtocol).not.toHaveBeenCalled();
  });

  it('allows only fixed probe document URLs when enabled, rejecting everything else', () => {
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html')).toBe(false);

    process.env[PLUGIN_ISOLATION_PROBE_ENV] = '1';
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html')).toBe(true);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/surface.html')).toBe(true);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-b/runtime.html')).toBe(true);

    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://other-plugin/runtime.html')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/other.html')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html?x=1')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html?')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html#')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html#frag')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://probe-plugin-a:8080/runtime.html')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://user:pass@probe-plugin-a/runtime.html')).toBe(false);
    expect(isAllowedProbeFrameUrl('clubhouse-plugin-sandbox://user@probe-plugin-a/runtime.html')).toBe(false);
    expect(isAllowedProbeFrameUrl('https://example.com/')).toBe(false);
    expect(isAllowedProbeFrameUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedProbeFrameUrl('not a url')).toBe(false);
  });

  it('serves probe documents and scripts with strict CSP headers and 404s unknown routes', async () => {
    const htmlRes = handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    expect(htmlRes.headers.get('content-security-policy')).toBe(PLUGIN_SANDBOX_CSP);
    expect(await htmlRes.text()).toContain('/runtime.js');

    const jsRes = handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/runtime.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('text/javascript');
    expect(jsRes.headers.get('content-security-policy')).toBe(PLUGIN_SANDBOX_CSP);

    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://evil/runtime.html').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/unknown').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a:8080/runtime.html').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://user:pass@probe-plugin-a/runtime.html').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://user@probe-plugin-a/runtime.js').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html?').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/runtime.html#').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/runtime.js?v=1').status).toBe(404);
    expect(handleProbeSandboxRequest('clubhouse-plugin-sandbox://probe-plugin-a/runtime.js#top').status).toBe(404);
    expect(handleProbeSandboxRequest('https://probe-plugin-a/runtime.html').status).toBe(404);
  });

  it('installs the protocol handler and echoes messages bound to plugin identity when enabled', () => {
    process.env[PLUGIN_ISOLATION_PROBE_ENV] = '1';
    installPluginIsolationProbe();

    expect(handleProtocol).toHaveBeenCalledWith(PLUGIN_SANDBOX_PROTOCOL_SCHEME, expect.any(Function));

    const postMessage = vi.fn();
    const once = vi.fn();
    fromId.mockReturnValue({
      isDestroyed: () => false,
      postMessage,
      once,
    });

    const seam = (globalThis as unknown as Record<string, {
      mintEchoPort: (id: number, pluginId: string) => boolean;
      closeAllPorts: () => void;
    }>)[PLUGIN_ISOLATION_PROBE_GLOBAL];

    expect(seam.mintEchoPort(7, 'probe-plugin-a')).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      PLUGIN_ISOLATION_PROBE_PORT_CHANNEL,
      { boundPluginId: 'probe-plugin-a' },
      [expect.objectContaining({ _isMockPort2: true })],
    );

    expect(mockPorts).toHaveLength(1);
    expect(mockPorts[0].start).toHaveBeenCalledTimes(1);
    mockPorts[0]._emitMessage({ ping: 'hi' });
    expect(mockPorts[0].postMessage).toHaveBeenCalledWith({
      echo: { ping: 'hi' },
      boundPluginId: 'probe-plugin-a',
    });

    seam.closeAllPorts();
    expect(mockPorts[0].close).toHaveBeenCalledTimes(1);
  });
});
