import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionError, describeAction, type ActionNames, type ActionOwner, type ActionRun, type ActionView } from '../../../../shared/actions';
import * as actions from '../../actions';
import { canSeeAction, presentAction, readActionCatalogForReader } from './action-reader';

vi.mock('../../actions', () => ({
  canReadDevices: vi.fn(), canWatchAgentActivity: vi.fn(), readsActionBoard: vi.fn(),
  actionHistory: vi.fn(), actionNames: vi.fn(), listActions: vi.fn(),
}));

const reader: ActionOwner = { kind: 'agent', agentId: 'reader' };
const names: ActionNames = {
  agent: id => id === 'owner' ? 'Morgan' : undefined,
  project: () => undefined,
  groupProject: id => id === 'board' ? 'Launch' : undefined,
};
const setup = {
  id: 'watch', name: 'Check launch', owner: { kind: 'agent', agentId: 'owner' },
  trigger: { kind: 'event', event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId: 'board' } },
  steps: [{ kind: 'message', agentId: 'owner', text: 'Check the board' }],
  overlap: 'queue', createdAt: 10,
} satisfies Partial<ActionView>;
const privateRun: ActionRun = {
  id: 'private', actionId: setup.id, trigger: { kind: 'event', at: 20, detail: 'Private event' },
  startedAt: 21, chain: [], steps: [], outcome: 'failed',
};
const watcher: ActionView = {
  ...setup, enabled: false, running: false, updatedAt: 42, runsUsed: 2,
  lastRun: privateRun, offReason: 'Run limit reached', problem: 'Private failure',
};
const device: ActionView = {
  ...watcher, id: 'device', trigger: { kind: 'event', event: 'device.online', source: { kind: 'device' } },
};
const anyAgent: ActionView = {
  ...watcher, id: 'activity', trigger: { kind: 'event', event: 'agent.turn_ended', source: { kind: 'any' } },
};

beforeEach(() => {
  vi.mocked(actions.actionNames).mockReturnValue(names);
  vi.mocked(actions.actionHistory).mockReturnValue([]);
  vi.mocked(actions.readsActionBoard).mockReturnValue(false);
  vi.mocked(actions.canReadDevices).mockReturnValue(false);
  vi.mocked(actions.canWatchAgentActivity).mockReturnValue(false);
});

describe('canSeeAction', () => {
  it('checks device and any-agent grants independently for this reader', () => {
    vi.mocked(actions.canReadDevices).mockReturnValue(true);
    expect(canSeeAction(device, reader)).toBe(true);
    expect(canSeeAction(anyAgent, reader)).toBe(false);
    vi.mocked(actions.canReadDevices).mockReturnValue(false);
    vi.mocked(actions.canWatchAgentActivity).mockReturnValue(true);
    expect(canSeeAction(device, reader)).toBe(false);
    expect(canSeeAction(anyAgent, reader)).toBe(true);
    expect(actions.canReadDevices).toHaveBeenCalledWith(reader);
    expect(actions.canWatchAgentActivity).toHaveBeenCalledWith(reader);
  });

  it('hides app ownership and leaves other sources and non-events visible without either grant', () => {
    expect(canSeeAction({ owner: { kind: 'app' } }, reader)).toBe(false);
    expect(canSeeAction({ owner: setup.owner }, reader)).toBe(true);
    expect(canSeeAction({ owner: setup.owner, trigger: { kind: 'once', at: 100 } }, reader)).toBe(true);
    expect(canSeeAction(watcher, reader)).toBe(true);
    expect(actions.canReadDevices).not.toHaveBeenCalled();
    expect(actions.canWatchAgentActivity).not.toHaveBeenCalled();
  });
});

describe('presentAction', () => {
  it('exposes only setup, even when status or additional activity fields are present', () => {
    const active = {
      ...watcher, enabled: true, running: true, nextRunAt: 80, updatedAt: 70,
      disabledReason: 'Private reason', lastError: 'Private detail',
    };
    const expected = { ...setup, description: 'When Launch gets a message → Message Morgan', activity: 'withheld' };
    expect(presentAction(active, reader)).toStrictEqual(expected);
    expect(presentAction(watcher, reader)).toStrictEqual(expected);
    expect(actions.readsActionBoard).toHaveBeenCalledWith(reader, active);
    expect(actions.actionHistory).not.toHaveBeenCalled();
  });

  it.each([[1, '1 run'], [5, '5 runs']] as const)('describes the configured limit of %i, independent of usage', (maxRuns, limit) => {
    // An unnamed subscriber needs the owner to resolve the Dispatcher label.
    const subscription = {
      ...setup, owner: { kind: 'dispatcher' }, subscription: true, quickAccess: 'none', endsAt: 1_900_000_000_000,
      steps: [{ kind: 'message', agentId: 'dispatcher', text: 'Review launch' }],
    } satisfies Partial<ActionView>;
    const description = describeAction(subscription, names) + '. Up to ' + limit;
    expect(presentAction({ ...watcher, ...subscription, maxRuns }, reader)).toStrictEqual({
      ...subscription, maxRuns, description, activity: 'withheld',
    });
  });

  it('replaces the human run with the newest readable run, or removes it entirely', () => {
    vi.mocked(actions.readsActionBoard).mockReturnValue(true);
    const recent = { ...privateRun, id: 'recent', trigger: { kind: 'event', at: 20 } } satisfies ActionRun;
    vi.mocked(actions.actionHistory).mockReturnValueOnce([recent, { ...recent, id: 'old', startedAt: 1 }]);
    const view = { ...watcher, maxRuns: 5 };
    const description = describeAction(view, names);
    expect(presentAction(view, reader)).toStrictEqual({ ...view, lastRun: recent, description });
    expect(actions.actionHistory).toHaveBeenCalledWith(view.id, reader);
    const { lastRun, ...rest } = view;
    expect(lastRun).toBe(privateRun);
    expect(presentAction(view, reader)).toStrictEqual({ ...rest, description });
  });
});

describe('readActionCatalogForReader', () => {
  it.each([undefined, { kind: 'user', agentId: 'person' }, { kind: 'agent', agentId: '' }, { kind: 'agent', agentId: 7 }])(
    'rejects an invalid reader before listing actions (%j)', invalid => {
      let failure: unknown;
      try { readActionCatalogForReader(invalid as ActionOwner); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(ActionError);
      expect(failure).toMatchObject({ code: 'not_allowed', message: 'An explicit agent reader is required.' });
      expect(actions.listActions).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['local', { hiddenCount: 2 }],
    ['local@invalid', { hiddenCount: 2 }],
    ['foreign@' + Array(16).fill('AB').join(':'), {}],
  ] as const)('filters and projects for %s, counting hidden rows only locally', (agentId, counts) => {
    const viewer = { kind: 'agent', agentId } as const;
    vi.mocked(actions.listActions).mockReturnValue([device, watcher, anyAgent]);
    expect(readActionCatalogForReader(viewer)).toStrictEqual({
      count: 1, actions: [{ ...setup, activity: 'withheld', description: describeAction(setup, names) }], ...counts,
    });
    expect(actions.canReadDevices).toHaveBeenCalledWith(viewer);
    expect(actions.readsActionBoard).toHaveBeenCalledExactlyOnceWith(viewer, watcher);
  });
});
