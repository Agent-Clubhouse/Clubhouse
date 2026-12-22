import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { CHAT_CONTRACT_VERSION, type ChatEvent } from '../../../shared/chat';
import { IPC } from '../../../shared/ipc-channels';
import { registerChatHandlers } from '../../ipc/chat-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from '../../ipc/__test-utils__/mock-host-event';
import { HOST_SENDER_REFUSED_ERROR } from '../../ipc/host-sender';
import { onWindowBroadcast } from '../../util/ipc-broadcast';
import * as annex from '../annex-event-bus';
import { captureInstallationOutput, onChatEvent, publishChatEvent, publishInstallationTerminal, removeAllChatEventListeners } from './chat-event-bus';

type Handler = (event: IpcMainInvokeEvent, agentId: string, id: number, mounted: boolean) => boolean;
const host = vi.hoisted(() => ({
  windows: new Map<WebContents, { webContents: WebContents; isDestroyed(): boolean }>(),
  handlers: new Map<string, Handler>(),
  runtime: {
    kind: 'chat', agentId: 'a',
    getSessionId: (): string => 's',
    getRuntimeGeneration: (): number => 1,
    isRunning: (): boolean => true,
  },
  checkpoint: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { handle: (name: string, handler: Handler) => host.handlers.set(name, handler) },
  BrowserWindow: {
    fromWebContents: (sender: WebContents) => host.windows.get(sender),
    getAllWindows: () => [...host.windows.values()],
  },
}));
vi.mock('./index', async () => ({
  onChatEvent: (await import('./chat-event-bus')).onChatEvent, getAgentRuntime: () => host.runtime, listChatSessions: vi.fn(),
}));
vi.mock('./checkpoint-tracker', () => ({ handleChatEventForCheckpoints: host.checkpoint, listTurns: vi.fn(), undoRevert: vi.fn() }));
vi.mock('./handshake-retry', () => ({}));
vi.mock('./runtime-info', () => ({ getAgentRuntimeInfo: vi.fn() }));
vi.mock('./chat-media', () => ({}));
vi.mock('./chat-attachments', () => ({}));
vi.mock('./chat-files', () => ({ MAX_STAT_PATHS: 100 }));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('../experimental-settings', () => ({}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../settings-audit', () => ({ withSettingsSurface: (_source: string, _id: unknown, fn: () => unknown) => fn() }));

const base = { v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's', ts: 1 } as const;
const call: ChatEvent = { ...base, seq: 1, type: 'tool_call', data: {
  toolCallId: 'c', title: 'Lookup', toolName: 'lookup', kind: 'other', status: 'in_progress',
  rawInput: { filter: { tags: ['private'] } },
} };
const result: ChatEvent = { ...base, seq: 2, type: 'tool_call_update', data: {
  toolCallId: 'c', status: 'completed', rawOutput: { results: [{ value: 'private' }] },
} };
let owned: boolean;
const observer = vi.fn(), hook = vi.fn();
let offObserver: () => void, offHook: () => void;

function viewer() {
  const event = createMockHostEvent();
  const send = vi.spyOn(event.sender, 'send');
  const window = { webContents: event.sender, isDestroyed: () => false };
  host.windows.set(event.sender, window);
  const setView = host.handlers.get(IPC.CHAT.VIEW_MOUNT)!;
  return { event, send, window, mount: (agent = 'a', id = 1) => setView(event, agent, id, true),
    unmount: (id = 1) => setView(event, 'a', id, false) };
}

function capture() {
  const runtime = host.runtime;
  const stale = () => !owned;
  const deliveries = captureInstallationOutput({ ...base, generation: 1, stale, isRuntime: candidate => candidate === runtime });
  return (event: ChatEvent) => publishChatEvent(event, stale, deliveries);
}

beforeEach(() => {
  owned = true;
  installTestHostEntryUrl();
  registerChatHandlers();
  annex.setActive(true);
  offHook = annex.onHookEvent(hook);
  offObserver = onWindowBroadcast(observer);
});
afterEach(() => {
  for (const sender of host.windows.keys()) sender.emit('destroyed');
  host.windows.clear();
  removeAllChatEventListeners();
  offObserver();
  offHook();
  annex.setActive(false);
});

describe('desktop installation output', () => {
  it('delivers nested calls, results and derived status once per mounted window without global observers', () => {
    const main = viewer(), popout = viewer(), other = viewer(), closed = viewer(), unrelated = viewer();
    main.mount();
    main.mount('a', 2);
    popout.mount();
    other.mount('b');
    closed.mount();
    closed.unmount();
    capture()(call);
    capture()(result);
    for (const target of [main, popout]) {
      expect(target.send.mock.calls).toEqual([
        [IPC.CHAT.EVENT, call],
        [IPC.AGENT.HOOK_EVENT, 'a', { kind: 'pre_tool', toolName: 'lookup', toolVerb: 'Lookup', timestamp: 1 }],
        [IPC.CHAT.EVENT, result],
        [IPC.AGENT.HOOK_EVENT, 'a', { kind: 'post_tool', toolName: undefined, timestamp: 1 }],
      ]);
    }
    for (const target of [other, closed, unrelated]) expect(target.send).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
    expect(host.checkpoint.mock.calls).toEqual([[call], [result]]);
  });

  it('refuses a registration from a different frame and never accepts a destination from another window', () => {
    const a = viewer(), b = viewer();
    const register = host.handlers.get(IPC.CHAT.VIEW_MOUNT)!;
    expect(() => register({ ...a.event, senderFrame: b.event.senderFrame }, 'a', 1, true)).toThrow(HOST_SENDER_REFUSED_ERROR);
    capture()(call);
    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).not.toHaveBeenCalled();
  });

  it.each(['unmount', 'remount', 'navigation', 'destroy', 'late', 'lease', 'runtime', 'session', 'agent', 'redirect'])(
    'fails closed after capture on %s', change => {
      const target = viewer();
      if (change !== 'late') target.mount();
      const pending = capture();
      if (change === 'unmount' || change === 'remount') target.unmount();
      if (change === 'late' || change === 'remount') expect(target.mount()).toBe(true);
      if (change === 'navigation') target.event.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      if (change === 'destroy') target.window.isDestroyed = () => true;
      if (change === 'lease') owned = false;
      if (change === 'runtime') host.runtime = { ...host.runtime };
      if (change === 'session') vi.spyOn(host.runtime, 'getSessionId').mockReturnValue('new');
      pending({ ...call, agentId: change === 'agent' ? 'b' : 'a', sessionId: change === 'redirect' ? 'other' : 's' });
      expect(target.send).not.toHaveBeenCalled();
      expect(observer).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
    });

  it.each(['lease', 'generation', 'session', 'runtime', 'unmount'])('rechecks %s before status and each later send', change => {
    const first = viewer(), second = viewer();
    first.mount();
    second.mount();
    first.send.mockImplementationOnce(() => {
      if (change === 'lease') owned = false;
      if (change === 'generation') vi.spyOn(host.runtime, 'getRuntimeGeneration').mockReturnValue(2);
      if (change === 'session') vi.spyOn(host.runtime, 'getSessionId').mockReturnValue('new');
      if (change === 'runtime') host.runtime = { ...host.runtime };
      if (change === 'unmount') { first.unmount(); second.unmount(); }
    });
    capture()(call);
    expect(first.send.mock.calls).toEqual([[IPC.CHAT.EVENT, call]]);
    expect(second.send).not.toHaveBeenCalled();
    if (change !== 'unmount') expect(host.checkpoint).not.toHaveBeenCalled();
  });

  it('settles only a mounted original desktop after lease retirement, without a chat event or hook', () => {
    const local = viewer(), other = viewer(), ordinary = vi.fn(), remote = vi.fn();
    local.mount();
    other.mount('b');
    onChatEvent(ordinary);
    onChatEvent(remote, () => remote);
    const runtime = host.runtime;
    const origin = { agentId: 'a', sessionId: 's', generation: 1, isRuntime: (value: unknown) => value === runtime };
    owned = false;
    vi.spyOn(runtime, 'isRunning').mockReturnValue(false);
    publishInstallationTerminal(undefined, 'error');
    publishInstallationTerminal({ ...origin, generation: 2 }, 'ended');
    publishInstallationTerminal({ ...origin, sessionId: 'new' }, 'ended');
    publishInstallationTerminal({ ...origin, isRuntime: () => false }, 'ended');
    expect(local.send).not.toHaveBeenCalled();
    publishInstallationTerminal(origin, 'sleeping');
    expect(local.send.mock.calls).toEqual([[IPC.CHAT.VIEW_TERMINAL, 'a', 'sleeping']]);
    for (const excluded of [other.send, ordinary, remote, hook, observer, host.checkpoint]) expect(excluded).not.toHaveBeenCalled();
  });

  it('reconciles only the previously scoped document and agent after an unmounted retirement', () => {
    const local = viewer(), navigated = viewer(), fresh = viewer();
    const runtime = { ...host.runtime };
    host.runtime = runtime;
    local.mount();
    navigated.mount();
    capture()(call);
    local.unmount();
    navigated.unmount();
    navigated.event.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    local.send.mockClear();
    navigated.send.mockClear();
    vi.spyOn(runtime, 'isRunning').mockReturnValue(false);
    publishInstallationTerminal({ agentId: 'a', sessionId: 's', generation: 1, isRuntime: value => value === runtime }, 'ended');
    expect(local.send).not.toHaveBeenCalled();
    expect(navigated.send).not.toHaveBeenCalled();
    expect(fresh.mount()).toBe(false);
    expect(navigated.mount()).toBe(false);
    expect(local.mount('b', 2)).toBe(false);
    expect(local.mount()).toBe(true);
    local.unmount();
    expect(local.mount()).toBe(false);
  });

  it('preserves ordinary all-window broadcast, observers, Annex hooks and checkpoint handling', () => {
    const ordinary = viewer();
    publishChatEvent(call);
    expect(ordinary.send).toHaveBeenCalledWith(IPC.CHAT.EVENT, call);
    expect(observer).toHaveBeenCalledWith(IPC.CHAT.EVENT, [call]);
    expect(observer).toHaveBeenCalledWith(IPC.AGENT.HOOK_EVENT, ['a', expect.objectContaining({ kind: 'pre_tool' })]);
    expect(hook).toHaveBeenCalledWith('a', expect.objectContaining({ kind: 'pre_tool' }));
    expect(host.checkpoint).toHaveBeenCalledWith(call);
  });
});
