import { beforeEach, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { HOST_SENDER_REFUSED_ERROR } from '../../shared/durable-config-result';
import { createMockHostEvent, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';

const channels = IPC.ACTIONS;
const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => {
    if (handlers.has(name)) throw new Error('duplicate handler');
    handlers.set(name, handler);
  } },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

const actions = {
  listActions: vi.fn(() => ['one']), actionUsage: vi.fn(() => 12), actionHistory: vi.fn(() => ['ran']),
  createAction: vi.fn(), createGroupProjectAction: vi.fn(), updateAction: vi.fn(),
  deleteAction: vi.fn(), setActionEnabled: vi.fn(), runActionNow: vi.fn(),
  changeActionOnHost: vi.fn((_id: string, run: () => unknown) => run()),
};
const load = vi.fn(() => actions);

beforeEach(async () => {
  handlers.clear();
  vi.resetModules();
  vi.doMock('../services/actions', load);
  const { registerActionsHandlers } = await import('./actions-handlers');
  const { setHostEntryUrl } = await import('./host-sender');
  setHostEntryUrl(TEST_HOST_ENTRY_URL);
  registerActionsHandlers();
  registerActionsHandlers();
});

it('registers all eight invokes once and refuses invalid arguments and senders while cold', () => {
  const { CHANGED: _changed, ...invoke } = channels;
  expect([...handlers.keys()].sort()).toEqual(Object.values(invoke).sort());
  const event = createMockHostEvent();
  expect(() => handlers.get(channels.CREATE)!(event, [])).toThrow();
  expect(() => handlers.get(channels.CREATE)!(event, {}, 'x'.repeat(201))).toThrow();
  expect(() => handlers.get(channels.SET_ENABLED)!(event, 'id', 'on')).toThrow();
  expect(() => handlers.get(channels.DELETE)!(event, '')).toThrow();
  expect(() => handlers.get(channels.LIST)!(createMockHostEvent({ type: 'webview' }))).toThrow(HOST_SENDER_REFUSED_ERROR);
  expect(load).not.toHaveBeenCalled();
});

it('rechecks each sender after one cold load and dispatches warm calls synchronously', async () => {
  const first = createMockHostEvent(), second = createMockHostEvent({ id: 2 });
  const removed = handlers.get(channels.DELETE)!(first, 'one');
  const list = handlers.get(channels.LIST)!(second);
  Object.assign(first.sender.mainFrame, { url: 'https://outside.invalid' });
  await expect(removed).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  await expect(list).resolves.toEqual(['one']);
  expect(actions.changeActionOnHost).not.toHaveBeenCalled();
  expect(actions.deleteAction).not.toHaveBeenCalled();
  expect(handlers.get(channels.USAGE)!(second)).toBe(12);
  expect(handlers.get(channels.HISTORY)!(second, 'one')).toEqual(['ran']);
  expect(actions.actionHistory).toHaveBeenCalledWith('one');
  expect(load).toHaveBeenCalledOnce();
});

it('retries a missing chunk only on another call and never replays a mutation', async () => {
  load.mockImplementationOnce(() => { throw new Error('missing chunk'); });
  const event = createMockHostEvent();
  const calls = [handlers.get(channels.RUN_NOW)!(event, 'one'), handlers.get(channels.LIST)!(event)];
  expect((await Promise.allSettled(calls)).map(call => call.status)).toEqual(['rejected', 'rejected']);
  expect(load).toHaveBeenCalledOnce();
  vi.doMock('../services/actions', load);
  await expect(handlers.get(channels.LIST)!(event)).resolves.toEqual(['one']);
  expect(load).toHaveBeenCalledTimes(2);
  expect(actions.runActionNow).not.toHaveBeenCalled();
});

it('keeps the human owner, group creation and host change wrapper on every mutation', async () => {
  const event = createMockHostEvent();
  const input = { name: 'notify' };
  await handlers.get(channels.CREATE)!(event, input);
  await handlers.get(channels.CREATE)!(event, input, 'group');
  expect(actions.createAction).toHaveBeenCalledWith(input, { kind: 'user' });
  expect(actions.createGroupProjectAction).toHaveBeenCalledWith(input, 'group');
  await handlers.get(channels.UPDATE)!(event, 'one', input);
  await handlers.get(channels.SET_ENABLED)!(event, 'two', false);
  await handlers.get(channels.DELETE)!(event, 'three');
  await handlers.get(channels.RUN_NOW)!(event, 'four');
  expect(actions.changeActionOnHost.mock.calls.map(([id]) => id)).toEqual(['one', 'two', 'three', 'four']);
  expect(actions.updateAction).toHaveBeenCalledWith('one', input);
  expect(actions.setActionEnabled).toHaveBeenCalledWith('two', false);
  expect(actions.deleteAction).toHaveBeenCalledWith('three');
  expect(actions.runActionNow).toHaveBeenCalledWith('four');
});
