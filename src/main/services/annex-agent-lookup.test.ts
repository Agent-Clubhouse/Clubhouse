import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, Project } from '../../shared/types';
import {
  answerFailure, clearAgentLookupCache, findAgentAcrossProjects, findMobileAgent,
  isDispatcherOffForStart, liveChatSessionId, routeGroupProject, routeProject, waitForAgentRunning,
} from './annex-agent-lookup';
import type { AnnexRouteContext } from './annex-route';

const h = vi.hoisted(() => ({
  generation: vi.fn(), peek: vi.fn<(path: string) => Promise<DurableAgentConfig[]>>(),
  list: vi.fn(), group: vi.fn(), sendJson: vi.fn(), running: vi.fn(), log: vi.fn(),
  runtime: vi.fn(), dispatcher: vi.fn(), state: vi.fn(),
  known: new Map<string, object>(), local: new Map<string, object>(),
  readLocal: vi.fn(), reconcile: vi.fn(), untrack: vi.fn(),
}));
vi.mock('./agent-config', () => ({ agentConfigGeneration: h.generation, peekDurableConfigs: h.peek }));
vi.mock('./project-store', () => ({ list: h.list }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { get: h.group } }));
vi.mock('./annex-http', () => ({ sendJson: h.sendJson }));
vi.mock('./annex-agent-status', () => ({ isAgentRunning: h.running }));
vi.mock('./log-service', () => ({ appLog: h.log }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: h.runtime }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherState: h.state }));
vi.mock('./mobile-dispatcher', () => ({ activeDispatcher: h.dispatcher }));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: () => h.known }));
vi.mock('./annex-quick-agents', () => ({
  localQuickRuns: h.local, readLocalQuickProjects: h.readLocal,
  reconcileLocalQuickAgents: h.reconcile, untrackQuickAgent: h.untrack,
}));

const alpha: Project = { id: 'a', name: 'Alpha', path: '/a' };
const beta: Project = { id: 'b', name: 'Beta', path: '/b' };
const config: DurableAgentConfig = { id: 'agent', name: 'One', color: 'blue', createdAt: '2025-01-01' };
const ctx = { res: {} } as AnnexRouteContext;

function pendingRead() {
  let finish!: (agents: DurableAgentConfig[]) => void;
  const read = new Promise<DurableAgentConfig[]>(resolve => { finish = resolve; });
  h.peek.mockReturnValueOnce(read);
  return finish;
}

beforeEach(() => {
  h.generation.mockReturnValue(1);
  h.list.mockResolvedValue([alpha, beta]);
  h.peek.mockImplementation(async path => path === beta.path ? [config] : []);
  h.dispatcher.mockReturnValue(null);
});

afterEach(() => {
  clearAgentLookupCache();
  h.known.clear();
  h.local.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('route responses', () => {
  it('finds the named project and sends distinct 404s for missing local and group projects', async () => {
    const group = { id: 'known-group' };
    h.group.mockResolvedValueOnce(group).mockResolvedValue(null);
    expect(await routeProject(ctx, beta.id)).toBe(beta);
    expect(await routeGroupProject(ctx, group.id)).toBe(group);
    expect(h.sendJson).not.toHaveBeenCalled();
    expect(await routeProject(ctx, 'missing')).toBeUndefined();
    expect(await routeGroupProject(ctx, 'group')).toBeNull();
    expect(h.group).toHaveBeenCalledWith('group');
    expect(h.sendJson.mock.calls).toEqual([
      [ctx.res, 404, { error: 'project_not_found' }],
      [ctx.res, 404, { error: 'group_project_not_found' }],
    ]);
  });

  it('uses the requested status and Error message, falling back for non-errors', async () => {
    const work = vi.fn(async () => undefined);
    await answerFailure(ctx, 'fallback', work);
    expect(work).toHaveBeenCalledOnce();
    await answerFailure(ctx, 'fallback', async () => { throw new Error('conflict'); }, 409);
    await answerFailure(ctx, 'fallback', async () => { throw 'private'; });
    expect(h.sendJson.mock.calls).toEqual([[ctx.res, 409, { error: 'conflict' }], [ctx.res, 500, { error: 'fallback' }]]);
  });
});

describe('durable inventory', () => {
  it('limits the search to the supplied projects and gives the first duplicate priority', async () => {
    h.peek.mockResolvedValue([config]);
    expect(await findAgentAcrossProjects('agent', [alpha, beta])).toEqual({ config, project: alpha });
    expect(await findAgentAcrossProjects('agent', [beta, alpha])).toEqual({ config, project: beta });
    expect(await findAgentAcrossProjects('agent', [])).toBeNull();
    expect(h.list).not.toHaveBeenCalled();
  });

  it('coalesces lookups across ids and drops cached results on a config change', async () => {
    const [found, missing] = await Promise.all([findAgentAcrossProjects('agent'), findAgentAcrossProjects('other')]);
    expect(found).toEqual({ config, project: beta });
    expect(missing).toBeNull();
    expect(h.peek.mock.calls).toEqual([[alpha.path], [beta.path]]);
    expect(await findAgentAcrossProjects('other')).toBeNull();
    expect(h.peek).toHaveBeenCalledTimes(2);
    h.generation.mockReturnValue(2);
    h.peek.mockResolvedValue([]);
    expect(await findAgentAcrossProjects('agent')).toBeNull();
  });

  it('expires a positive result exactly 30 seconds after the scan completes', async () => {
    vi.useFakeTimers();
    const finish = pendingRead();
    const scan = findAgentAcrossProjects('agent', [beta]);
    vi.advanceTimersByTime(500);
    finish([config]);
    expect(await scan).toEqual({ config, project: beta });
    h.peek.mockResolvedValue([]);
    vi.advanceTimersByTime(29_999);
    expect(await findAgentAcrossProjects('agent', [beta])).toEqual({ config, project: beta });
    vi.advanceTimersByTime(1);
    expect(await findAgentAcrossProjects('agent', [beta])).toBeNull();
  });

  it.each([
    { id: 'renamed' }, { path: '/moved' }, { name: 'New' }, { displayName: 'Label' }, { orchestrator: 'codex' },
  ])('refreshes the project in a cached entry on a change to %o', async change => {
    h.peek.mockResolvedValue([config]);
    const revised = { ...beta, ...change };
    await findAgentAcrossProjects('agent', [beta]);
    expect(await findAgentAcrossProjects('agent', [revised])).toEqual({ config, project: revised });
  });

  it('does not share an in-flight scan across project scopes', async () => {
    const first = findAgentAcrossProjects('agent', [alpha]);
    const second = findAgentAcrossProjects('agent', [beta]);
    expect(await Promise.all([first, second])).toEqual([null, { config, project: beta }]);
  });

  it('keeps a late result from an obsolete generation out of the new cache', async () => {
    const finish = pendingRead();
    const stale = findAgentAcrossProjects('agent', [beta]);
    h.generation.mockReturnValue(2);
    const current = findAgentAcrossProjects('agent', [beta]);
    finish([]);
    expect(await current).toEqual({ config, project: beta });
    expect(await stale).toBeNull();
    expect(await findAgentAcrossProjects('agent', [beta])).toEqual({ config, project: beta });
    expect(h.peek).toHaveBeenCalledTimes(2);
  });

  it('clears pending lookups without letting their cleanup detach a newer scan', async () => {
    h.peek.mockRejectedValueOnce(new Error('unreadable'));
    const old = findAgentAcrossProjects('agent', [beta]);
    clearAgentLookupCache();
    const finishNew = pendingRead();
    const next = findAgentAcrossProjects('agent', [beta]);
    // The failed read releases its own slot without populating the cache.
    const result = next.catch(() => null);
    await expect(old).rejects.toThrow('unreadable');
    const joined = findAgentAcrossProjects('agent', [beta]);
    finishNew([config]);
    expect(await result).toEqual({ config, project: beta });
    expect(await joined).toEqual({ config, project: beta });
    expect(h.peek).toHaveBeenCalledTimes(2);
  });

  it('forgets completed lookups when the cache is cleared', async () => {
    expect(await findAgentAcrossProjects('agent', [beta])).toEqual({ config, project: beta });
    clearAgentLookupCache();
    h.peek.mockResolvedValue([]);
    expect(await findAgentAcrossProjects('agent', [beta])).toBeNull();
  });
});

describe('phone targets', () => {
  it('only gates starts for the disabled Dispatcher chat, and prefers the active chat over inventory', async () => {
    h.state.mockReturnValue({ enabled: false, chatAgentId: 'chat' });
    expect(isDispatcherOffForStart('chat')).toBe(true);
    expect(isDispatcherOffForStart('agent')).toBe(false);
    h.state.mockReturnValue({ enabled: true, chatAgentId: 'chat' });
    expect(isDispatcherOffForStart('chat')).toBe(false);
    const chat = { config: { ...config, id: 'chat' }, project: { ...alpha, id: '__dispatcher__' } };
    h.dispatcher.mockReturnValue(chat);
    expect(await findMobileAgent('chat')).toBe(chat);
    expect(h.dispatcher).toHaveBeenCalledWith('chat');
    expect(h.list).not.toHaveBeenCalled();
  });

  it('avoids a second inventory read for ordinary durables', async () => {
    expect(await findMobileAgent('agent')).toEqual({ config, project: beta });
    expect(h.readLocal).not.toHaveBeenCalled();
    expect(h.list).toHaveBeenCalledTimes(1);
  });

  it('reconciles only local projects with both the same id and the same path', async () => {
    h.known.set('quick', {});
    h.readLocal.mockResolvedValue([alpha, { ...beta, path: '/moved' }, { ...beta, id: 'reused' }]);
    expect(await findMobileAgent('quick')).toBeNull();
    expect(h.reconcile).toHaveBeenCalledWith([alpha]);
    expect(h.list).toHaveBeenCalledTimes(1);
  });

  it('reconciles locally tracked ids even after they disappear from the runtime catalog', async () => {
    h.local.set('quick', {});
    h.readLocal.mockResolvedValue([alpha]);
    expect(await findMobileAgent('quick')).toBeNull();
    expect(h.reconcile).toHaveBeenCalledWith([alpha]);
  });

  it.each([true, false])('rejects replacement quick runs during lookup (local tracking %s)', async tracked => {
    const run = { agentId: config.id };
    h.known.set(config.id, run);
    if (tracked) h.local.set(config.id, { run });
    h.readLocal.mockResolvedValue([beta]);
    const lookup = findMobileAgent(config.id);
    h.known.set(config.id, { ...run });
    expect(await lookup).toEqual({ config, project: beta });
    expect(h.local.has(config.id)).toBe(false);
    expect(h.untrack.mock.calls).toEqual(tracked ? [[config.id]] : []);
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it('takes a session id only from a live chat runtime', () => {
    h.runtime.mockReturnValueOnce({ kind: 'chat', getSessionId: () => 'session' })
      .mockReturnValueOnce({ kind: 'pty', getSessionId: () => 'other' });
    expect(liveChatSessionId('helper')).toBe('session');
    expect(h.runtime).toHaveBeenCalledWith('helper');
    expect(liveChatSessionId('terminal')).toBeNull();
    expect(liveChatSessionId('disposed')).toBeNull();
    h.runtime.mockReturnValue({ kind: 'chat' });
    expect(liveChatSessionId('starting')).toBeNull();
  });
});

it('stops polling as soon as a launched agent registers', async () => {
  vi.useFakeTimers();
  h.running.mockReturnValueOnce(false).mockReturnValue(true);
  const waiting = waitForAgentRunning('agent');
  await vi.advanceTimersByTimeAsync(100);
  await waiting;
  expect(h.running.mock.calls).toEqual([['agent'], ['agent']]);
  expect(h.log).not.toHaveBeenCalled();
});

it('warns and continues after ten unsuccessful registration checks at 100 ms intervals', async () => {
  vi.useFakeTimers();
  h.running.mockReturnValue(false);
  const waiting = waitForAgentRunning('late');
  await vi.advanceTimersByTimeAsync(999);
  expect(h.running).toHaveBeenCalledTimes(10);
  expect(h.log).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await waiting;
  expect(h.log).toHaveBeenCalledWith('core:annex', 'warn', expect.any(String), {
    meta: { agentId: 'late', maxAttempts: 10, intervalMs: 100 },
  });
});
