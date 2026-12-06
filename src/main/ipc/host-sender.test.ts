import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { fromWebContents } = vi.hoisted(() => ({
  fromWebContents: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents,
  },
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

import {
  assertHostSender,
  getHostEntryUrl,
  HOST_SENDER_REFUSED_ERROR,
  isHostGuardedHandler,
  isHostSender,
  setHostEntryUrl,
  withHostListener,
  withHostSender,
  withHostValidatedArgs,
  withHostValidatedListener,
  stringArg,
} from './validation';
import {
  HOST_GUARDED_IPC_PREFIXES,
  HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS,
  isHostGuardedIpcChannel,
  isHostOnlyPluginManagementChannel,
  PLUGIN_IPC_CHANNEL_CLASSIFICATION,
} from '../../shared/plugin-ipc-classification';
import { IPC } from '../../shared/ipc-channels';
import { appLog } from '../services/log-service';
import { createMockHostEvent, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';

describe('assertHostSender (#4939)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setHostEntryUrl(TEST_HOST_ENTRY_URL);
    fromWebContents.mockReturnValue({ isDestroyed: () => false });
  });

  afterEach(() => {
    setHostEntryUrl(null);
  });

  it('accepts the main app window loaded on the file:// entry URL', () => {
    const event = createMockHostEvent({ url: TEST_HOST_ENTRY_URL });
    expect(() => assertHostSender(event, 'plugin:safe-mode-active')).not.toThrow();
  });

  it('accepts popout app windows loaded on the same entry URL with query and hash', () => {
    const popoutEvent = createMockHostEvent({
      url: `${TEST_HOST_ENTRY_URL}?popout=1&agentId=a1#/agents`,
    });
    expect(() => assertHostSender(popoutEvent, 'pty:get-buffer')).not.toThrow();
  });

  it('accepts dev http://localhost main and popout windows on the exact entry origin', () => {
    setHostEntryUrl('http://localhost:3000/main_window');
    expect(() => assertHostSender(createMockHostEvent({ url: 'http://localhost:3000/main_window' }))).not.toThrow();
    expect(() => assertHostSender(createMockHostEvent({ url: 'http://localhost:3000/main_window?popout=1' }))).not.toThrow();
    expect(() => assertHostSender(createMockHostEvent({ url: 'http://localhost:9999/main_window' }))).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('accepts Windows file:// entry URLs regardless of drive letter casing', () => {
    setHostEntryUrl('file:///C:/Users/tester/Clubhouse/resources/app.asar/.webpack/renderer/main_window/index.html');
    const event = createMockHostEvent({
      url: 'file:///c:/Users/tester/Clubhouse/resources/app.asar/.webpack/renderer/main_window/index.html?popout=1',
    });
    expect(() => assertHostSender(event)).not.toThrow();
  });

  it('refuses an OOPIF or same-process subframe sender (senderFrame !== mainFrame)', () => {
    const subframeEvent = createMockHostEvent({
      subframeUrl: 'clubhouse-plugin-sandbox://probe-plugin-a/runtime.html',
    });
    expect(() => assertHostSender(subframeEvent, 'plugin:storage-read')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'plugin:storage-read', reason: 'subframe_sender' } }),
    );
  });

  it('refuses a <webview> guest sender even when senderFrame === sender.mainFrame', () => {
    fromWebContents.mockReturnValue(null);
    const guestEvent = createMockHostEvent({
      type: 'webview',
      url: 'https://example.com/',
    });
    expect(() => assertHostSender(guestEvent, 'file:read')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'file:read', reason: 'non_window_sender' } }),
    );
  });

  it('refuses a webview type even if BrowserWindow.fromWebContents were stubbed non-null', () => {
    const guestEvent = createMockHostEvent({ type: 'webview', url: TEST_HOST_ENTRY_URL });
    expect(() => assertHostSender(guestEvent)).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('refuses an unowned or DevTools WebContents (BrowserWindow.fromWebContents === null)', () => {
    fromWebContents.mockReturnValue(null);
    const event = createMockHostEvent({ url: TEST_HOST_ENTRY_URL });
    expect(() => assertHostSender(event, 'agent:spawn-agent')).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('refuses a destroyed BrowserWindow', () => {
    fromWebContents.mockReturnValue({ isDestroyed: () => true });
    const event = createMockHostEvent({ url: TEST_HOST_ENTRY_URL });
    expect(() => assertHostSender(event)).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('refuses a destroyed sender', () => {
    const destroyedEvent = createMockHostEvent({ destroyed: true });
    expect(() => assertHostSender(destroyedEvent, 'process:exec')).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('refuses a null senderFrame', () => {
    const detachedEvent = createMockHostEvent({ nullSenderFrame: true });
    expect(() => assertHostSender(detachedEvent, 'pty:write')).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('refuses a main frame navigated away from the app entry URL', () => {
    const otherFile = createMockHostEvent({ url: 'file:///tmp/evil.html' });
    const remoteHttp = createMockHostEvent({ url: 'https://evil.example/' });
    const sandbox = createMockHostEvent({ url: 'clubhouse-plugin-sandbox://p1/runtime.html' });
    expect(() => assertHostSender(otherFile)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => assertHostSender(remoteHttp)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => assertHostSender(sandbox)).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('fails closed when no host entry URL is configured', () => {
    setHostEntryUrl(null);
    expect(getHostEntryUrl()).toBeNull();
    const event = createMockHostEvent({ url: TEST_HOST_ENTRY_URL });
    expect(() => assertHostSender(event)).toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('withHostSender and withHostValidatedArgs stamp HOST_SENDER_GUARDED, log meta.channel, and enforce sender before arg validation', () => {
    const inner = vi.fn((_e, x: string) => x.toUpperCase());
    const wrapped = withHostValidatedArgs([stringArg()], inner, 'plugin:storage-read');
    const rawWrapped = withHostSender(() => 'ok', 'plugin:safe-mode-active');

    expect(isHostGuardedHandler(wrapped)).toBe(true);
    expect(isHostGuardedHandler(rawWrapped)).toBe(true);
    expect(isHostGuardedHandler(() => {})).toBe(false);

    // Invalid arg + subframe sender must fail on sender guard BEFORE arg validation and log meta.channel.
    const subframe = createMockHostEvent({ subframeUrl: 'clubhouse-plugin-sandbox://p/runtime.html' });
    expect(() => wrapped(subframe, 123 as unknown as string)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(inner).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'plugin:storage-read', reason: 'subframe_sender' } }),
    );

    vi.mocked(appLog).mockClear();
    expect(() => rawWrapped(subframe)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'plugin:safe-mode-active', reason: 'subframe_sender' } }),
    );

    // Valid host sender passes through to arg validation and handler.
    const hostEvent = createMockHostEvent();
    expect(wrapped(hostEvent, 'hello')).toBe('HELLO');
    expect(() => wrapped(hostEvent, 123 as unknown as string)).toThrow('must be a string');
  });

  it('withHostListener and withHostValidatedListener log core:security with meta.channel and return without throwing on refused senders', () => {
    const inner = vi.fn((_e, data: string) => { void data; });
    const wrapped = withHostValidatedListener([stringArg()], inner, 'pty:write');
    const rawWrapped = withHostListener(inner, 'pty:resize');

    expect(isHostGuardedHandler(wrapped)).toBe(true);
    expect(isHostGuardedHandler(rawWrapped)).toBe(true);

    const subframe = createMockHostEvent({ subframeUrl: 'clubhouse-plugin-sandbox://p/runtime.html' });
    expect(isHostSender(subframe, 'pty:write')).toBe(false);
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'pty:write', reason: 'subframe_sender' } }),
    );

    vi.mocked(appLog).mockClear();
    expect(() => wrapped(subframe, 'rm -rf /')).not.toThrow();
    expect(inner).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'pty:write', reason: 'subframe_sender' } }),
    );

    vi.mocked(appLog).mockClear();
    expect(() => rawWrapped(subframe, 'x')).not.toThrow();
    expect(inner).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith(
      'core:security',
      'warn',
      'Blocked IPC request from non-host sender',
      expect.objectContaining({ meta: { channel: 'pty:resize', reason: 'subframe_sender' } }),
    );

    const hostEvent = createMockHostEvent();
    wrapped(hostEvent, 'ok');
    expect(inner).toHaveBeenCalledWith(hostEvent, 'ok');
  });
});

describe('plugin IPC channel classification (#4939)', () => {
  it('classifies every channel in IPC.PLUGIN', () => {
    const allPluginChannels = Object.values(IPC.PLUGIN).sort();
    const classified = Object.keys(PLUGIN_IPC_CHANNEL_CLASSIFICATION).sort();
    expect(classified).toEqual(allPluginChannels);
  });

  it('marks uninstall, injections, orphan listing, manifest refresh, and startup markers as host-management (never broker-eligible)', () => {
    const requiredHostOnly = [
      IPC.PLUGIN.UNINSTALL,
      IPC.PLUGIN.LIST_PROJECT_INJECTIONS,
      IPC.PLUGIN.CLEANUP_PROJECT_INJECTIONS,
      IPC.PLUGIN.LIST_ORPHANED_PLUGIN_IDS,
      IPC.PLUGIN.REFRESH_MANIFEST_FROM_DISK,
      IPC.PLUGIN.STARTUP_MARKER_WRITE,
      IPC.PLUGIN.STARTUP_MARKER_CLEAR,
      IPC.PLUGIN.SAFE_MODE_ACTIVE,
    ];
    for (const ch of requiredHostOnly) {
      expect(HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS).toContain(ch);
      expect(isHostOnlyPluginManagementChannel(ch)).toBe(true);
      expect(PLUGIN_IPC_CHANNEL_CLASSIFICATION[ch].brokerEligible).toBe(false);
    }
    // Legacy plugin data channels are distinct from host-management channels.
    expect(isHostOnlyPluginManagementChannel(IPC.PLUGIN.STORAGE_READ)).toBe(false);
    expect(isHostOnlyPluginManagementChannel(IPC.PLUGIN.MKDIR)).toBe(false);
  });

  it('recognizes all six host-guarded IPC prefixes', () => {
    expect(HOST_GUARDED_IPC_PREFIXES).toEqual(['plugin:', 'marketplace:', 'file:', 'pty:', 'process:', 'agent:']);
    expect(isHostGuardedIpcChannel(IPC.PLUGIN.UNINSTALL)).toBe(true);
    expect(isHostGuardedIpcChannel(IPC.MARKETPLACE.INSTALL_PLUGIN)).toBe(true);
    expect(isHostGuardedIpcChannel(IPC.FILE.READ)).toBe(true);
    expect(isHostGuardedIpcChannel(IPC.PTY.WRITE)).toBe(true);
    expect(isHostGuardedIpcChannel(IPC.PROCESS.EXEC)).toBe(true);
    expect(isHostGuardedIpcChannel(IPC.AGENT.SPAWN_AGENT)).toBe(true);
    expect(isHostGuardedIpcChannel(IPC.APP.GET_VERSION)).toBe(false);
  });
});
