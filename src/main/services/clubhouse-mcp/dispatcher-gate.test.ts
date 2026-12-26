import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDispatcherChatPath, getDispatcherPath } from '../dispatcher/dispatcher-paths';
import { isDispatcherAgentId, isDispatcherChatAgentId } from '../dispatcher/dispatcher-service';
import { isDispatcherEnabled } from '../dispatcher/dispatcher-settings';
import {
  _resetDispatcherGateForTesting, dispatcherGateVersion, isDispatcherAgent, isDispatcherChatAgent,
  isDispatcherCoordinatorId, isTrackedDispatcher, isTrackedDispatcherChat, refreshDispatcherGate,
  setDispatcherAgent, setDispatcherChatAgent, setDispatcherIdLookup, syncDispatcherGate,
} from './dispatcher-gate';
import { onOrchestrationGateChange } from './orchestration-gate';

vi.mock('../base-dir', () => ({ getBaseDirPath: () => path.resolve('base') }));
vi.mock('../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: vi.fn() }));
vi.mock('../dispatcher/dispatcher-service', () => ({ isDispatcherAgentId: vi.fn(), isDispatcherChatAgentId: vi.fn() }));

const coordinator = 'controller';
const chat = 'conversation';
const changes = vi.fn();
let unsubscribe: () => void;

beforeEach(() => {
  vi.mocked(isDispatcherEnabled).mockReturnValue(true);
  vi.mocked(isDispatcherAgentId).mockImplementation(id => id === coordinator);
  vi.mocked(isDispatcherChatAgentId).mockImplementation(id => id === chat);
  unsubscribe = onOrchestrationGateChange(changes);
});

afterEach(() => {
  unsubscribe();
  _resetDispatcherGateForTesting();
  setDispatcherIdLookup(null);
  vi.resetAllMocks();
});

describe('Dispatcher tool groups', () => {
  it('rejects an unrelated caller even when the switch cannot be read', () => {
    vi.mocked(isDispatcherEnabled).mockImplementation(() => { throw new Error('settings unavailable'); });
    expect(isDispatcherAgent('other')).toBe(false);
    expect(isDispatcherChatAgent('other')).toBe(false);
    expect(isTrackedDispatcher('other')).toBe(false);
  });

  it('opens each group only for the matching agent in its own folder', async () => {
    await syncDispatcherGate(getDispatcherPath(), coordinator);
    await syncDispatcherGate(getDispatcherChatPath(), chat);
    expect(isDispatcherAgent(coordinator)).toBe(true);
    expect(isDispatcherChatAgent(coordinator)).toBe(false);
    expect(isDispatcherChatAgent(chat)).toBe(true);
    expect(isDispatcherAgent(chat)).toBe(false);
    expect(isTrackedDispatcherChat(coordinator)).toBe(false);
    expect(isTrackedDispatcherChat(chat)).toBe(true);
  });

  it.each([
    [getDispatcherChatPath(), coordinator],
    [getDispatcherPath(), chat],
  ])('revokes stale membership on a mismatched spawn in %s as %s', async (folder, id) => {
    setDispatcherAgent(id, true);
    await syncDispatcherGate(folder, id);
    expect(isTrackedDispatcher(id)).toBe(false);
  });

  it('clears chat membership in an ordinary project without consulting either identity', async () => {
    setDispatcherChatAgent(chat, true);
    const version = dispatcherGateVersion();
    changes.mockClear();
    await syncDispatcherGate(path.join(getDispatcherPath(), 'nested'), chat);
    expect(isTrackedDispatcher(chat)).toBe(false);
    expect(dispatcherGateVersion()).toBe(version + 1);
    expect(changes.mock.calls).toEqual([[chat]]);
    expect(isDispatcherAgentId).not.toHaveBeenCalled();
    expect(isDispatcherChatAgentId).not.toHaveBeenCalled();
  });

  it('closes both groups while disabled but keeps tracking both roles for refresh and exclusions', () => {
    setDispatcherAgent(coordinator, true);
    setDispatcherChatAgent(chat, true);
    const version = dispatcherGateVersion();
    changes.mockClear();
    vi.mocked(isDispatcherEnabled).mockReturnValue(false);
    refreshDispatcherGate();
    expect(isDispatcherAgent(coordinator)).toBe(false);
    expect(isDispatcherChatAgent(chat)).toBe(false);
    expect(isTrackedDispatcher(coordinator)).toBe(true);
    expect(isTrackedDispatcher(chat)).toBe(true);
    expect(isTrackedDispatcherChat(chat)).toBe(true);
    expect(changes.mock.calls.flat().sort()).toEqual([chat, coordinator].sort());
    expect(dispatcherGateVersion()).toBe(version);
  });

  it('recognizes a sleeping coordinator independently of running membership', () => {
    expect(isDispatcherCoordinatorId(coordinator)).toBe(false);
    setDispatcherIdLookup(id => id === coordinator);
    expect(isDispatcherCoordinatorId(coordinator)).toBe(true);
    expect(isDispatcherCoordinatorId(chat)).toBe(false);
    expect(isDispatcherAgent(coordinator)).toBe(false);
    setDispatcherIdLookup(null);
    expect(isDispatcherCoordinatorId(coordinator)).toBe(false);
  });
});

describe('tool list invalidation', () => {
  it('removes only the stopped chat, even with the switch off', () => {
    setDispatcherAgent(coordinator, true);
    setDispatcherChatAgent(chat, true);
    vi.mocked(isDispatcherEnabled).mockReturnValue(false);
    changes.mockClear();
    setDispatcherChatAgent(chat, false);
    setDispatcherChatAgent(chat, false);
    expect(isTrackedDispatcher(chat)).toBe(false);
    expect(isTrackedDispatcher(coordinator)).toBe(true);
    expect(changes.mock.calls).toEqual([[chat]]);
  });

  it('bumps the version and notifies once per change through promotion, demotion and stop', () => {
    const start = dispatcherGateVersion();
    const versions: number[] = [];
    changes.mockImplementation(() => versions.push(dispatcherGateVersion() - start));
    setDispatcherAgent(coordinator, true);
    setDispatcherAgent(coordinator, true);
    setDispatcherChatAgent(coordinator, false);
    expect(isDispatcherAgent(coordinator)).toBe(true);
    setDispatcherChatAgent(coordinator, true);
    setDispatcherChatAgent(coordinator, true);
    expect(isDispatcherAgent(coordinator)).toBe(false);
    expect(isDispatcherChatAgent(coordinator)).toBe(true);
    setDispatcherAgent(coordinator, true);
    expect(isDispatcherChatAgent(coordinator)).toBe(false);
    expect(isDispatcherAgent(coordinator)).toBe(true);
    setDispatcherAgent(coordinator, false);
    setDispatcherAgent(coordinator, false);
    expect(isTrackedDispatcher(coordinator)).toBe(false);
    expect(versions).toEqual([1, 2, 3, 4]);
    expect(changes.mock.calls).toEqual(Array(4).fill([coordinator]));
  });
});
