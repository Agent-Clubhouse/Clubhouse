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
      subframeUrl: 'https://frame.example/page.html',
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
    const otherScheme = createMockHostEvent({ url: 'other-app://p1/page.html' });
    expect(() => assertHostSender(otherFile)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => assertHostSender(remoteHttp)).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => assertHostSender(otherScheme)).toThrow(HOST_SENDER_REFUSED_ERROR);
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
    const subframe = createMockHostEvent({ subframeUrl: 'https://frame.example/page.html' });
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

    const subframe = createMockHostEvent({ subframeUrl: 'https://frame.example/page.html' });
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

  it('quietTeardown downgrades destroyed/null-frame rejections to debug while preserving warn for non-teardown senders (#4991)', () => {
    const inner = vi.fn();
    const onRefused = vi.fn();
    const quietWrapped = withHostListener(inner, 'telemetry:emit', { quietTeardown: true, onRefused });
    const defaultWrapped = withHostListener(inner, 'pty:write');

    expect(isHostGuardedHandler(quietWrapped)).toBe(true);

    // Teardown reasons on quietTeardown listener: refused silently at debug, never warn.
    for (const [reason, event] of [
      ['destroyed_or_missing_sender', createMockHostEvent({ destroyed: true })],
      ['null_sender_frame', createMockHostEvent({ nullSenderFrame: true })],
    ] as const) {
      vi.mocked(appLog).mockClear();
      onRefused.mockClear();

      expect(isHostSender(event, 'telemetry:emit', { quietTeardown: true })).toBe(false);
      expect(appLog).toHaveBeenCalledWith(
        'core:security',
        'debug',
        'Blocked IPC request from non-host sender',
        expect.objectContaining({ meta: { channel: 'telemetry:emit', reason } }),
      );
      expect(appLog).not.toHaveBeenCalledWith('core:security', 'warn', expect.anything(), expect.anything());

      vi.mocked(appLog).mockClear();
      expect(() => quietWrapped(event, 'payload')).not.toThrow();
      expect(inner).not.toHaveBeenCalled();
      expect(onRefused).toHaveBeenCalledWith(event);
      expect(appLog).toHaveBeenCalledWith(
        'core:security',
        'debug',
        'Blocked IPC request from non-host sender',
        expect.objectContaining({ meta: { channel: 'telemetry:emit', reason } }),
      );
      expect(appLog).not.toHaveBeenCalledWith('core:security', 'warn', expect.anything(), expect.anything());

      // Non-quiet listeners still warn on teardown reasons.
      vi.mocked(appLog).mockClear();
      expect(() => defaultWrapped(event, 'payload')).not.toThrow();
      expect(appLog).toHaveBeenCalledWith(
        'core:security',
        'warn',
        'Blocked IPC request from non-host sender',
        expect.objectContaining({ meta: { channel: 'pty:write', reason } }),
      );
    }

    // Security-relevant non-teardown reasons STILL log at warn even when quietTeardown is true.
    for (const [reason, setup] of [
      ['subframe_sender', () => createMockHostEvent({ subframeUrl: 'https://frame.example/page.html' })],
      ['non_window_sender', () => createMockHostEvent({ type: 'webview', url: 'https://example.com/' })],
      ['disallowed_entry_url', () => createMockHostEvent({ url: 'https://evil.example/' })],
      ['no_browser_window', () => {
        fromWebContents.mockReturnValueOnce(null);
        return createMockHostEvent({ url: TEST_HOST_ENTRY_URL });
      }],
    ] as const) {
      vi.mocked(appLog).mockClear();
      const badEvent = setup();
      expect(() => quietWrapped(badEvent, 'payload')).not.toThrow();
      expect(inner).not.toHaveBeenCalled();
      expect(appLog).toHaveBeenCalledWith(
        'core:security',
        'warn',
        'Blocked IPC request from non-host sender',
        expect.objectContaining({ meta: { channel: 'telemetry:emit', reason } }),
      );
    }

    // Valid host sender still passes through.
    const hostEvent = createMockHostEvent();
    quietWrapped(hostEvent, 'ok');
    expect(inner).toHaveBeenCalledWith(hostEvent, 'ok');
  });
});
