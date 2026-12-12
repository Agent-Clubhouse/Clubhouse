import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: vi.fn() }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherPath: vi.fn(() => '/base/dispatcher'), getDispatcherHelpersPath: vi.fn(() => '/base/dispatcher-helpers') }));
vi.mock('./agent-config', () => ({ peekDurableConfigsChecked: vi.fn(async () => ({ agents: [], readable: true })) }));
vi.mock('fs/promises', () => ({ stat: vi.fn(async () => ({})) }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { getDispatcherAgentId } from './dispatcher/dispatcher-service';
import { listHelpersEverywhere } from './helper-index';
import { agentRegistry } from './agent-registry';
import { peekDurableConfigsChecked } from './agent-config';
import { stat } from 'fs/promises';
import { LABEL_DESCRIPTION_MAX, LABEL_NAME_MAX, _resetDispatcherHelperIdentityForTest, dispatcherHelperIdentity, dispatcherHelperLabel, oldestPermissionEvent, runningDispatcherHelpers } from './mobile-dispatcher-helpers';

const entry = (id: string, over: Record<string, unknown> = {}, controllerHelper = true) =>
  ({ projectPath: '/base/dispatcher', config: { id, name: `named-${id}`, ...over }, ...(controllerHelper && { controllerHelper }) });

describe('Dispatcher helper rows (#5685)', () => {
  beforeEach(() => {
    vi.mocked(getDispatcherAgentId).mockReturnValue('controller');
    vi.mocked(agentRegistry.get).mockImplementation(((id: string) => (id.startsWith('live') ? { orchestrator: 'claude-code' } : undefined)) as never);
  });

  it('lists only running, undisposed helpers of the Dispatcher controller', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValue([
      entry('live_a'),
      entry('live_flagged_on_config', { controllerHelper: true }, false),
      entry('stopped_b'),
      entry('live_disposed', { disposedAt: '2026-12-11T00:00:00.000Z' }),
      entry('live_project_helper', {}, false),
    ] as never);
    expect(await runningDispatcherHelpers()).toEqual([{ id: 'live_a', name: 'named-live_a' }, { id: 'live_flagged_on_config', name: 'named-live_flagged_on_config' }]);
    expect(listHelpersEverywhere).toHaveBeenCalledWith('/base/dispatcher', 'controller');
  });

  it('lists none when the helper index cannot be read', async () => {
    vi.mocked(listHelpersEverywhere).mockRejectedValue(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
    expect(await runningDispatcherHelpers()).toEqual([]);
  });

  it('lists nothing without a Dispatcher controller', async () => {
    vi.mocked(getDispatcherAgentId).mockReturnValue(null);
    vi.mocked(listHelpersEverywhere).mockClear();
    expect(await runningDispatcherHelpers()).toEqual([]);
    expect(listHelpersEverywhere).not.toHaveBeenCalled();
  });

  it('labels the row as the Dispatcher asking, bounded, never naming the helper, with a fallback name', () => {
    const request = { requestId: 'r', agentId: 'h_7', toolName: 'Bash', createdAt: 1, timeoutMs: 1 };
    const helper = { id: 'h_7', name: 'Scout Riley' };
    expect(dispatcherHelperLabel('Navi', { ...request, message: 'Model research' }, helper)).toBe('Navi needs approval: Model research');
    expect(dispatcherHelperLabel('Navi', request, helper)).toBe('Navi needs approval: Bash');
    expect(dispatcherHelperLabel('Navi', undefined, helper)).toBe('Navi is working');
    const scrubbed = dispatcherHelperLabel('Navi', { ...request, message: 'SCOUT RILEY asks: run h_7 tests' }, helper);
    expect(scrubbed).toBe('Navi needs approval: asks: run tests');
    expect(scrubbed.toLowerCase()).not.toContain('scout riley');
    expect(scrubbed).not.toContain('h_7');
    for (const missing of [null, undefined, '', ' \n ']) expect(dispatcherHelperLabel(missing, undefined, helper)).toBe('Dispatcher is working');
    const long = dispatcherHelperLabel('N'.repeat(200), { ...request, message: `a\u2028b ${'y'.repeat(300)}` }, helper);
    const [who, what] = long.split(' needs approval: ');
    expect(who).toHaveLength(LABEL_NAME_MAX);
    expect(what.length).toBeLessThanOrEqual(LABEL_DESCRIPTION_MAX);
    expect(what.startsWith('a b y')).toBe(true);
    expect(what.endsWith('…')).toBe(true);
  });

  it('builds the event from the oldest request only, its title never naming the helper', () => {
    expect(oldestPermissionEvent('h', null, [{ requestId: 'n', agentId: 'h', toolName: 'Bash', createdAt: 1, timeoutMs: 1, message: 'Riley Scout: run it' }], 'riley scout')?.data.title).toBe(': run it');
    const base = { toolName: 'Bash', timeoutMs: 1 };
    const event = oldestPermissionEvent('h', 's1', [
      { ...base, requestId: 'newer', agentId: 'h', createdAt: 20, toolInput: { command: 'b' } },
      { ...base, requestId: 'other-agent', agentId: 'x', createdAt: 1 },
      { ...base, requestId: 'oldest', agentId: 'h', createdAt: 10, toolInput: { command: 'a' }, message: 'Run the tests', reason: { summary: 'Matches a rule' } },
    ]);
    expect(event).toMatchObject({ type: 'permission_request', agentId: 'h', sessionId: 's1', ts: 10,
      data: { requestId: 'oldest', title: 'Run the tests', toolName: 'Bash', rawInput: { command: 'a' }, reason: { summary: 'Matches a rule' } } });
    expect(oldestPermissionEvent('h', null, [])).toBeUndefined();
  });

  describe('helper identity', () => {
    beforeEach(() => { _resetDispatcherHelperIdentityForTest(); });

    it('reads ids and session ids from the controller-helper store only', async () => {
      vi.mocked(peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: [
        { id: 'h1', lastSessionId: 'cli-1', sessionHistory: [{ sessionId: 'cli-0', startedAt: '' }] },
        { id: 'h2', disposedAt: '2026-12-11T00:00:00.000Z' },
      ] } as never);
      const live = vi.fn((id: string) => (id === 'h1' ? 'chat-1' : null));
      const identity = await dispatcherHelperIdentity(live);
      expect(peekDurableConfigsChecked).toHaveBeenCalledWith('/base/dispatcher-helpers');
      expect([...identity.ids].sort()).toEqual(['h1', 'h2']);
      expect([...identity.sessionIds].sort()).toEqual(['chat-1', 'cli-0', 'cli-1']);
    });

    it('keeps a helper known after its record is removed', async () => {
      vi.mocked(peekDurableConfigsChecked).mockResolvedValueOnce({ readable: true, agents: [{ id: 'gone', lastSessionId: 'cli-gone' }] } as never);
      await dispatcherHelperIdentity();
      vi.mocked(peekDurableConfigsChecked).mockResolvedValueOnce({ readable: true, agents: [] });
      const identity = await dispatcherHelperIdentity();
      expect(identity.ids.has('gone')).toBe(true);
      expect(identity.sessionIds.has('cli-gone')).toBe(true);
    });

    it('remembers helpers listed for agent state, and throws when the store is unreadable', async () => {
      vi.mocked(listHelpersEverywhere).mockResolvedValue([entry('live_listed')] as never);
      await runningDispatcherHelpers();
      vi.mocked(peekDurableConfigsChecked).mockResolvedValueOnce({ readable: true, agents: [] });
      expect((await dispatcherHelperIdentity()).ids.has('live_listed')).toBe(true);
      vi.mocked(peekDurableConfigsChecked).mockRejectedValueOnce(new Error('unreadable'));
      await expect(dispatcherHelperIdentity()).rejects.toThrow('unreadable');
    });

    it('throws for a store that is there but unreadable, and reads a missing store as empty', async () => {
      vi.mocked(peekDurableConfigsChecked).mockResolvedValue({ readable: false, agents: [] });
      vi.mocked(stat).mockResolvedValueOnce({} as never);
      await expect(dispatcherHelperIdentity()).rejects.toThrow('unreadable');
      vi.mocked(stat).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'EACCES' }));
      await expect(dispatcherHelperIdentity()).rejects.toThrow('unreadable');
      vi.mocked(stat).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      expect((await dispatcherHelperIdentity()).ids.size).toBe(0);
      vi.mocked(peekDurableConfigsChecked).mockResolvedValue({ readable: true, agents: [] });
    });
  });
});
