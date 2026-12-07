/**
 * Shared test utilities for constructing realistic Electron IPC sender events
 * (main window, popout window, OOPIF subframe, `<webview>` guest, destroyed
 * sender, null `senderFrame`) in main-process IPC unit tests.
 */
import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { setHostEntryUrl } from '../host-sender';

export const TEST_HOST_ENTRY_URL = 'file:///Applications/Clubhouse.app/Contents/Resources/app.asar/.webpack/renderer/main_window/index.html';

export interface MockHostSenderOptions {
  url?: string;
  id?: number;
  type?: string;
  destroyed?: boolean;
  subframeUrl?: string;
  nullSenderFrame?: boolean;
}

/**
 * Configure the test host entry URL so `assertHostSender` accepts events whose
 * `senderFrame.url` matches `TEST_HOST_ENTRY_URL`.
 */
export function installTestHostEntryUrl(url = TEST_HOST_ENTRY_URL): void {
  setHostEntryUrl(url);
}

/**
 * Build a realistic mock `IpcMainInvokeEvent` backed by an `EventEmitter`
 * `sender` (supports `.once`, `.on`, `.off`, `.removeListener`, `.emit`,
 * `.send`, `.id`, `.isDestroyed()`, `.getType()`, `.mainFrame`).
 */
export function createMockHostEvent(opts: MockHostSenderOptions = {}): IpcMainInvokeEvent {
  const mainFrame = {
    url: opts.url ?? TEST_HOST_ENTRY_URL,
    osProcessId: 1001,
    processId: 1,
    routingId: 1,
    parent: null as unknown,
  };
  const sender = Object.assign(new EventEmitter(), {
    id: opts.id ?? 1,
    mainFrame,
    isDestroyed: () => opts.destroyed === true,
    getType: () => opts.type ?? 'window',
    send: () => {},
  });
  const senderFrame = opts.nullSenderFrame
    ? null
    : opts.subframeUrl !== undefined
      ? { url: opts.subframeUrl, osProcessId: 2002, parent: mainFrame }
      : mainFrame;
  return { sender, senderFrame } as unknown as IpcMainInvokeEvent;
}

/**
 * Normalize a legacy test event (`{}` or `{ sender: { once, off, id } }`) into
 * a valid host-window event while preserving any explicit `sender` spies and
 * leaving explicit `senderFrame` / `isDestroyed` / `getType` overrides intact.
 */
export function normalizeMockHostEvent(rawEvent: unknown): IpcMainInvokeEvent {
  if (!rawEvent || typeof rawEvent !== 'object') {
    return createMockHostEvent();
  }
  const ev = rawEvent as Record<string, unknown>;
  const rawSender = (ev.sender && typeof ev.sender === 'object' ? ev.sender : null) as Record<string, unknown> | null;
  if (!rawSender) {
    return createMockHostEvent();
  }
  const hasExplicitFrame = 'senderFrame' in ev;
  if (
    hasExplicitFrame
    && typeof rawSender.isDestroyed === 'function'
    && typeof rawSender.getType === 'function'
    && rawSender.mainFrame
    && typeof rawSender.mainFrame === 'object'
    && typeof (rawSender.mainFrame as { url?: unknown }).url === 'string'
  ) {
    return rawEvent as IpcMainInvokeEvent;
  }
  const mainFrame = (rawSender.mainFrame && typeof rawSender.mainFrame === 'object'
    ? Object.assign({ url: TEST_HOST_ENTRY_URL, osProcessId: 1001, processId: 1, routingId: 1, parent: null }, rawSender.mainFrame)
    : { url: TEST_HOST_ENTRY_URL, osProcessId: 1001, processId: 1, routingId: 1, parent: null });
  const sender = Object.assign(
    Object.create(Object.getPrototypeOf(rawSender)),
    rawSender,
    {
      mainFrame,
      isDestroyed: typeof rawSender.isDestroyed === 'function' ? rawSender.isDestroyed : () => false,
      getType: typeof rawSender.getType === 'function' ? rawSender.getType : () => 'window',
    },
  );
  const senderFrame = hasExplicitFrame
    ? (ev.senderFrame === rawSender.mainFrame ? mainFrame : ev.senderFrame)
    : mainFrame;
  return { ...ev, sender, senderFrame } as unknown as IpcMainInvokeEvent;
}

/**
 * Wrap a captured IPC handler in a unit test so legacy `handler({}, ...)` calls
 * receive a valid host main-frame event without altering production code.
 */
export function wrapTestHostHandler<T extends (...args: any[]) => any>(handler: T): T {
  return ((event: unknown, ...args: unknown[]) => handler(normalizeMockHostEvent(event), ...args)) as T;
}
