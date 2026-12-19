import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpInstall } from '../../../preload/mcp-install-entry';
import { IPC } from '../../../shared/ipc-channels';
import { setHostEntryUrl } from '../../ipc/host-sender';
import { registerMcpInstallEntryHandlers } from '../../ipc/mcp-install-entry-handlers';
import { withRemoteManagementAuthority } from '../remote-management-authority';
import { InstallationReviews, type EntrySurface, type ReviewRequest } from './review';

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  invoke: vi.fn(), log: vi.fn(), focused: true,
  win: { isDestroyed: () => false, isFocused: (): boolean => ipc.focused },
}));
vi.mock('electron', () => ({
  ipcRenderer: { invoke: ipc.invoke },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => ipc.handlers.set(name, handler) },
  BrowserWindow: { fromWebContents: () => ipc.win },
}));
vi.mock('../log-service', () => ({ appLog: ipc.log }));

const { LIST, ANSWER, ENTER, CHANGED } = IPC.MCP_INSTALL;
const url = 'file:///app/index.html';
function view() {
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: { url }, getType: () => 'window', isDestroyed: () => false, send: vi.fn(),
  });
  return { sender, senderFrame: sender.mainFrame };
}

function fixture(enter?: EntrySurface) {
  ipc.focused = true;
  setHostEntryUrl(url);
  let now = 1000;
  const reviews = new InstallationReviews(() => now);
  registerMcpInstallEntryHandlers(reviews);
  const request: ReviewRequest = {
    tool: enter ? 'propose_mcp_install' : 'apply_mcp_install', caller: 'controller',
    selection: { project: 'project', agent: 'agent', part: 'part' }, binding: [1], current: () => true, enter,
    preview: {
      host: 'Desktop', agent: 'Example agent', part: 'Notes', urlHost: 'service.example',
      scopes: ['notes.read'], changes: ['Update notes access'],
    },
  };
  const event = view();
  const invoke = (channel: string, ...args: unknown[]) => ipc.handlers.get(channel)!(event, ...args);
  invoke(LIST);
  reviews.request(request);
  const [card] = reviews.list();
  const args = [card.id, card.action, card.expiresAt] as const;
  return { reviews, request, event, invoke, args, expire: () => { now = card.expiresAt; } };
}
afterEach(() => { setHostEntryUrl(null); vi.clearAllMocks(); });

describe('desktop installation entry points', () => {
  it('stops direct preload calls without a trusted local click before invoking main', async () => {
    expect(await mcpInstall.answer('id', 'action', 100, true)).toBe('stale');
    expect(await mcpInstall.enter('id', 'action', 100)).toBe('unavailable');
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it('binds the answer to a listed id, action, expiry and one explicit decision', () => {
    const { invoke, args, event } = fixture();
    expect(invoke(ANSWER, ...args, true)).toBe('stale');
    invoke(LIST);
    const [id, action, expiry] = args;
    for (const input of [
      ['other', action, expiry, true], [id, 'other', expiry, true], [id, action, expiry + 1, true],
      [...args, 'true'], [...args, true, {}],
    ]) expect(invoke(ANSWER, ...input)).toBe('stale');
    expect(invoke(ANSWER, ...args, true)).toBe('accepted');
    expect(invoke(ANSWER, ...args, false)).toBe('stale');
    expect(event.sender.send.mock.calls).toEqual([[CHANGED], [CHANGED]]);
  });

  it.each(['expired', 'replaced', 'navigated', 'unfocused'])('refuses a %s answer', mode => {
    const { invoke, event, expire, reviews, request, args } = fixture();
    invoke(LIST);
    if (mode === 'expired') expire();
    if (mode === 'replaced') reviews.request({ ...request, binding: [2] });
    if (mode === 'navigated') event.sender.emit('did-start-navigation');
    if (mode === 'unfocused') ipc.focused = false;
    expect(invoke(ANSWER, ...args, true)).toBe('stale');
  });

  it('refuses unlisted windows, subframes, remote documents and relayed authority', async () => {
    const enter = vi.fn(async () => 'entered' as const);
    const { event, args, invoke } = fixture(enter);
    invoke(LIST);
    expect(ipc.handlers.get(ANSWER)!(view(), ...args, false)).toBe('stale');
    const subframe = { ...event, senderFrame: { url } };
    expect(() => ipc.handlers.get(ANSWER)!(subframe, ...args, false)).toThrow();
    expect(() => ipc.handlers.get(ENTER)!(subframe, ...args)).toThrow();
    const remote = view();
    remote.senderFrame.url = 'https://remote.example/';
    expect(() => ipc.handlers.get(LIST)!(remote)).toThrow();
    await withRemoteManagementAuthority(() => {}, async () => {
      expect(invoke(LIST)).toEqual([]);
      expect(invoke(ANSWER, ...args, false)).toBe('stale');
      expect(invoke(ENTER, ...args)).toBe('unavailable');
    });
    expect(enter).not.toHaveBeenCalled();
    expect(invoke(ANSWER, ...args, false)).toBe('declined');
  });

  it('invokes only the staged host editor and returns a closed disposition with payloadless events', async () => {
    const enter = vi.fn<EntrySurface>(async current => current() ? 'entered' : 'unavailable');
    const { invoke, event, args } = fixture(enter);
    invoke(LIST);
    expect(invoke(ANSWER, ...args, true)).toBe('stale');
    expect(await invoke(ENTER, ...args, 'synthetic-sensitive-input')).toBe('unavailable');
    expect(enter).not.toHaveBeenCalled();
    expect(await invoke(ENTER, ...args)).toBe('entered');
    expect(enter).toHaveBeenCalledWith(expect.any(Function));
    expect(await invoke(ENTER, ...args)).toBe('unavailable');
    expect(enter).toHaveBeenCalledOnce();
    expect(invoke(LIST)).toEqual([expect.objectContaining({ entryRequired: false })]);
    expect(invoke(ANSWER, ...args, true)).toBe('accepted');
    expect(event.sender.send.mock.calls).toEqual([[CHANGED], [CHANGED], [CHANGED]]);
    expect(ipc.log).not.toHaveBeenCalled();
  });

  it('suppresses editor errors, values, lengths and late completion after navigation', async () => {
    const value = 'synthetic-host-input';
    const enter = vi.fn<EntrySurface>()
      .mockRejectedValueOnce(new Error(value))
      .mockResolvedValueOnce({ prefix: value, length: value.length } as never);
    const { invoke, event, args } = fixture(enter);
    invoke(LIST);
    expect(await invoke(ENTER, ...args)).toBe('unavailable');
    expect(await invoke(ENTER, ...args)).toBe('unavailable');
    enter.mockImplementationOnce(async () => {
      event.sender.emit('did-start-navigation');
      return 'entered';
    });
    expect(await invoke(ENTER, ...args)).toBe('unavailable');
    expect(event.sender.send.mock.calls).toEqual([[CHANGED], [CHANGED], [CHANGED]]);
    expect(ipc.log).not.toHaveBeenCalled();
    expect(JSON.stringify(invoke(LIST))).not.toContain(value);
  });
});
