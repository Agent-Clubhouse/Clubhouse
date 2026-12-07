import { EventEmitter } from 'events';
import { beforeEach, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
const state = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>(), window: true,
  read: vi.fn(), submit: vi.fn(), status: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => state.handlers.set(channel, fn) }, BrowserWindow: { fromWebContents: () => state.window ? {} : null } }));
vi.mock('../services/annex-client', () => ({ requestHandoffPolicy: state.read, submitHandoffPolicy: state.submit, requestHandoffPolicyOutcome: state.status }));
import { registerHandoffPolicyHandlers } from './handoff-policy-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
const intent = { epoch: '00000000-0000-4000-8000-000000000001', id: '00000000-0000-4000-8000-000000000002' };
let sender: EventEmitter & { mainFrame: { url: string }; isDestroyed(): boolean; getType(): string }, event: IpcMainInvokeEvent;
const invoke = (channel: string, ...args: unknown[]) => state.handlers.get(channel)!(event, ...args) as Promise<unknown>;
beforeEach(() => {
  installTestHostEntryUrl();
  state.handlers.clear(); state.window = true;
  sender = Object.assign(new EventEmitter(), { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' });
  event = { sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent;
  state.read.mockResolvedValue({ fixture: true }); state.submit.mockResolvedValue({ state: 'unknown' }); state.status.mockResolvedValue({ state: 'unknown' });
  registerHandoffPolicyHandlers();
});
it('pins the human-selected host/project and original intent; status invokes no submit', async () => {
  await invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_READ, 'selected', 'project');
  expect(state.read).toHaveBeenCalledWith('selected', 'project', expect.any(Function));
  const change = { kind: 'not-secret', paths: ['fixture.txt'] };
  await invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_SUBMIT, 'selected', intent, change);
  expect(state.submit).toHaveBeenCalledWith('selected', intent, change, expect.any(Function));
  await invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_STATUS, 'selected', intent);
  expect(state.status).toHaveBeenCalledWith('selected', intent, expect.any(Function));
  expect(state.submit).toHaveBeenCalledOnce();
  expect(sender.eventNames()).toEqual([]);
});
it.each(['iframe', 'foreign-window'] as const)('refuses %s before any network call', async reason => {
  if (reason === 'iframe') event = { sender, senderFrame: {} } as IpcMainInvokeEvent;
  else state.window = false;
  await expect(async () => invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_READ, 'selected', 'project')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  expect(state.read).not.toHaveBeenCalled();
});
it.each(['destroyed', 'render-process-gone', 'navigation'] as const)('permanently retires original window on %s while awaiting a reply', async reason => {
  let finish!: () => void;
  state.read.mockImplementationOnce(async (_host, _project, current) => { await new Promise<void>(resolve => { finish = resolve; }); current(); return {}; });
  const result = invoke(IPC.ANNEX_CLIENT.HANDOFF_POLICY_READ, 'selected', 'project');
  if (reason === 'navigation') sender.emit('did-start-navigation', {}, 'https://fixture.invalid', false, true);
  else sender.emit(reason);
  finish(); await expect(result).rejects.toThrow('human_window_required');
  expect(sender.eventNames()).toEqual([]);
});
