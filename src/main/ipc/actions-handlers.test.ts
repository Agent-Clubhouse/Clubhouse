import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionDryRunReport } from '../../shared/actions';
import { IPC } from '../../shared/ipc-channels';
import { HOST_SENDER_REFUSED_ERROR } from '../../shared/durable-config-result';
import { createMockHostEvent, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';

type Handler = (...args: unknown[]) => unknown;
const { register, actions } = vi.hoisted(() => ({
  register: vi.fn<(channel: string, handler: Handler) => void>(),
  actions: {
    listActions: vi.fn(),
    actionUsage: vi.fn(),
    createAction: vi.fn(),
    createGroupProjectAction: vi.fn(),
    changeActionOnHost: vi.fn<(id: string, change: () => unknown) => Promise<unknown>>(),
    updateAction: vi.fn(),
    setActionEnabled: vi.fn(),
    deleteAction: vi.fn(),
    runActionNow: vi.fn(),
    dryRunActionDraft: vi.fn(),
    actionHistory: vi.fn(),
  },
}));

vi.mock('../services/actions', () => actions);
vi.mock('electron', () => ({
  ipcMain: { handle: register },
  BrowserWindow: { fromWebContents: () => ({}) },
}));

const { LIST, USAGE, CREATE, UPDATE, SET_ENABLED, DELETE, RUN_NOW, HISTORY } = IPC.ACTIONS;
const channels = [LIST, USAGE, CREATE, UPDATE, SET_ENABLED, DELETE, RUN_NOW, HISTORY];
const input = { name: 'Weekly report' };

beforeEach(async () => {
  // Both the registration flag and the trusted entry URL live in module state.
  vi.resetModules();
  const { setHostEntryUrl } = await import('./host-sender');
  setHostEntryUrl(TEST_HOST_ENTRY_URL);
  const { registerActionsHandlers } = await import('./actions-handlers');
  registerActionsHandlers();
});

function handler(channel: string): Handler {
  return register.mock.calls.find(([name]) => name === channel)![1];
}

async function invoke(channel: string, ...args: unknown[]) {
  return handler(channel)(createMockHostEvent(), ...args);
}

it('registers all eight action channels exactly once across repeated setup', async () => {
  const registered = () => register.mock.calls.map(([channel]) => channel).sort();
  expect(registered()).toEqual([...channels].sort());
  const { registerActionsHandlers } = await import('./actions-handlers');
  registerActionsHandlers();
  expect(registered()).toEqual([...channels].sort());
});

it('refuses subframes on every channel before checking arguments or calling actions', () => {
  const event = createMockHostEvent({ subframeUrl: TEST_HOST_ENTRY_URL });
  for (const channel of channels) {
    expect(() => handler(channel)(event)).toThrow(HOST_SENDER_REFUSED_ERROR);
  }
  for (const service of Object.values(actions)) expect(service).not.toHaveBeenCalled();
});

it.each([
  [LIST, actions.listActions],
  [USAGE, actions.actionUsage],
] as const)('%s returns its service result without forwarding arguments', async (channel, service) => {
  const result = { channel };
  service.mockReturnValue(result);
  expect(await invoke(channel)).toBe(result);
  expect(service).toHaveBeenCalledExactlyOnceWith();
});

it('creates a personal action as the user when no group is supplied', async () => {
  const result = { id: 'personal' };
  actions.createAction.mockReturnValue(result);
  expect(await invoke(CREATE, input)).toBe(result);
  expect(actions.createAction).toHaveBeenCalledExactlyOnceWith(input, { kind: 'user' });
  expect(actions.createGroupProjectAction).not.toHaveBeenCalled();
});

it('does not run the change when the host refuses it', async () => {
  const refusal = new Error('Action no longer visible');
  actions.changeActionOnHost.mockImplementation(() => { throw refusal; });
  await expect(invoke(DELETE, 'A')).rejects.toBe(refusal);
  expect(actions.deleteAction).not.toHaveBeenCalled();
});

describe.each([1, 200])('with a %i-character id', length => {
  const id = 'A'.repeat(length);

  it('creates a group action for that project', async () => {
    const result = { id: 'group-action' };
    actions.createGroupProjectAction.mockResolvedValue(result);
    expect(await invoke(CREATE, input, id)).toBe(result);
    expect(actions.createGroupProjectAction).toHaveBeenCalledExactlyOnceWith(input, id);
    expect(actions.createAction).not.toHaveBeenCalled();
  });

  it('reads action history directly', async () => {
    const result = [{ id }];
    actions.actionHistory.mockReturnValue(result);
    expect(await invoke(HISTORY, id)).toBe(result);
    expect(actions.actionHistory).toHaveBeenCalledExactlyOnceWith(id);
    expect(actions.changeActionOnHost).not.toHaveBeenCalled();
  });

  it.each([
    { channel: UPDATE, service: actions.updateAction, args: [input] },
    { channel: SET_ENABLED, service: actions.setActionEnabled, args: [true] },
    { channel: SET_ENABLED, service: actions.setActionEnabled, args: [false] },
    { channel: DELETE, service: actions.deleteAction, args: [] },
    { channel: RUN_NOW, service: actions.runActionNow, args: [] },
  ])('$channel with $args defers to the host and returns its result', async ({ channel, service, args }) => {
    const hostResult = { source: 'host' };
    const operationResult = { source: 'operation' };
    actions.changeActionOnHost.mockResolvedValue(hostResult);
    service.mockReturnValue(operationResult);

    expect(await invoke(channel, id, ...args)).toBe(hostResult);
    expect(actions.changeActionOnHost).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function));
    expect(service).not.toHaveBeenCalled();

    const [, change] = actions.changeActionOnHost.mock.calls[0];
    expect(await change()).toBe(operationResult);
    expect(service).toHaveBeenCalledExactlyOnceWith(id, ...args);
  });
});

it('runs a preview without entering the host mutation path', async () => {
  const report: ActionDryRunReport = { actionId: 'A', enabled: true, trigger: { kind: 'quota', wouldFire: true, detail: 'Quota condition met.' }, steps: [] };
  actions.runActionNow.mockReturnValue(report);
  expect(await invoke(RUN_NOW, 'A', true)).toBe(report);
  expect(actions.runActionNow).toHaveBeenCalledExactlyOnceWith('A', { dryRun: true });
  expect(actions.changeActionOnHost).not.toHaveBeenCalled();
});

it('previews a new draft without creating a saved Action', async () => {
  actions.dryRunActionDraft.mockResolvedValue({ steps: [] });
  await expect(invoke(RUN_NOW, 'draft', true, { input, fresh: true })).resolves.toEqual({ steps: [] });
  expect(actions.dryRunActionDraft).toHaveBeenCalledExactlyOnceWith(input, undefined, undefined);
  expect(actions.createAction).not.toHaveBeenCalled();
  expect(actions.changeActionOnHost).not.toHaveBeenCalled();
  await expect(invoke(RUN_NOW, 'draft', false, { input, fresh: true })).rejects.toThrow('only be previewed');
  expect(actions.runActionNow).not.toHaveBeenCalled();
});

describe('argument validation', () => {
  it.each([UPDATE, SET_ENABLED, DELETE, RUN_NOW, HISTORY])('%s requires a bounded string id', async channel => {
    const args = channel === UPDATE ? [input] : channel === SET_ENABLED ? [false] : [];
    for (const id of [undefined, null, 1, '', 'x'.repeat(201)]) {
      await expect(invoke(channel, id, ...args)).rejects.toThrow(/^arg1 must be/);
    }
    expect(actions.changeActionOnHost).not.toHaveBeenCalled();
    expect(actions.actionHistory).not.toHaveBeenCalled();
  });

  it('validates the optional group project id when supplied', async () => {
    for (const id of [null, 1, '', 'x'.repeat(201)]) {
      await expect(invoke(CREATE, input, id)).rejects.toThrow(/^arg2 must be/);
    }
    expect(actions.createGroupProjectAction).not.toHaveBeenCalled();
    expect(actions.createAction).not.toHaveBeenCalled();
  });

  it('requires an object for both creation and updates', async () => {
    const invalidInputs: unknown[] = [undefined, null, [], 'text', false];
    for (const value of invalidInputs) {
      await expect(invoke(CREATE, value)).rejects.toThrow(/^arg1 must be an object/);
      await expect(invoke(UPDATE, 'id', value)).rejects.toThrow(/^arg2 must be an object/);
    }
    expect(actions.createAction).not.toHaveBeenCalled();
    expect(actions.changeActionOnHost).not.toHaveBeenCalled();
  });

  it('requires a boolean for the enabled flag', async () => {
    for (const value of [undefined, null, 'false', 0, 1]) {
      await expect(invoke(SET_ENABLED, 'id', value)).rejects.toThrow(/^arg2 must be a boolean/);
    }
    expect(actions.changeActionOnHost).not.toHaveBeenCalled();
  });
});
