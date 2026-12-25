import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { resolveOrchestrationPolicy } from '../../shared/orchestration-policy';
import { _setRenameSleepForTesting } from '../util/atomic-file';
import { ConnectionsAuthorizationRevokedError } from './connection-auth-fence';
import {
  _resetDispatcherConnectionsForTesting, addDispatcherConnections, clearUserRemoval,
  dispatcherConnectionSource as source, dispatcherConnectionsPath, dispatcherPendingRemovalsPath,
  isConnectedOrchestrator, isLinkableAgent, isRemovalUnsaved, isTombstoned,
  listDispatcherLinksForUser, listPendingRemovals, pruneGoneConnections, readAgentCensus,
  readDispatcherConnections, recordUserRemoval, removeDispatcherConnections, settlePendingRemovals,
  statusOf, suspensionOf, watchDispatcherConnections, type DispatcherConnection, type DispatcherWatchWorkKind,
} from './dispatcher-connections';

type Pair = Pick<DispatcherConnection, 'agentId' | 'targetId'>;
const env = vi.hoisted(() => ({
  base: '',
  enabled: true,
  agents: new Map<string, DurableAgentConfig[]>(),
  projects: vi.fn<() => Promise<{ path: string; name: string; displayName?: string }[]>>(),
  savedReadable: true,
  exists: vi.fn(async (_path: string) => true),
  owned: vi.fn<() => Pair[]>(),
  bound: vi.fn<(_id: string) => Pair[]>(),
  removed: vi.fn<(_from: string, _to: string) => boolean>(),
  beforeWrite: vi.fn<(_file: string) => void>(),
  beforeRemove: vi.fn<(_file: string) => void>(),
  config: vi.fn<(listener: (project: string) => void) => () => void>(),
  dispatcher: vi.fn<(listener: () => void) => () => void>(),
  project: vi.fn<(listener: () => void) => () => void>(),
  remove: vi.fn<(listener: (from: string, to: string) => void) => () => void>(),
  draw: vi.fn<(listener: (from: string, to: string) => void) => () => void>(),
}));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => env.base }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./fs-utils', () => ({ pathExists: env.exists }));
vi.mock('./project-store', () => ({
  list: env.projects, onProjectsChanged: env.project,
  peekProjectsChecked: async () => ({ readable: env.savedReadable, projects: await env.projects() }),
}));
vi.mock('./agent-config', () => ({
  onAgentConfigChanged: env.config,
  listDurable: async (p: string) => env.agents.get(p) ?? [],
  peekDurableConfigsChecked: async (p: string) => ({ readable: env.agents.has(p), agents: env.agents.get(p) ?? [] }),
}));
vi.mock('./orchestration-policy', () => ({
  resolveOrchestrationPolicies: async (_p: string, agents: DurableAgentConfig[]) =>
    new Map(agents.map((a) => [a.id, resolveOrchestrationPolicy(a.orchestration)])),
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherEnabled: () => env.enabled, isDispatcherPath: (p: string) => p === 'dispatcher',
  onDispatcherChanged: env.dispatcher,
}));
vi.mock('./persisted-bindings', () => ({
  listSoleOwnedPairs: env.owned, isBindingRemovedByUser: env.removed,
  onBindingRemovedByUser: env.remove, onBindingDrawnByUser: env.draw,
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: env.bound } }));
// Inject failures at the filesystem boundaries. Successful operations use the real store and atomic writer.
vi.mock('../util/atomic-file', async (load) => {
  const real = await load<typeof import('../util/atomic-file')>();
  return { ...real, replaceFile: (...args: Parameters<typeof real.replaceFile>) => {
    env.beforeWrite(args[0]);
    return real.replaceFile(...args);
  } };
});
vi.mock('fs/promises', async (load) => {
  const real = await load<typeof import('fs/promises')>();
  return { ...real, rm: async (...args: Parameters<typeof real.rm>) => {
    env.beforeRemove(String(args[0]));
    return real.rm(...args);
  } };
});

const time = '2026-12-01T00:00:00.000Z';
function agent(id: string, overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: id.toUpperCase(), color: 'red', createdAt: time,
    orchestration: { connectToDispatcher: true, orchestrate: false }, ...overrides };
}
function link(agentId = 'a', targetId = 'b'): DispatcherConnection {
  return { agentId, targetId, agentProjectPath: agentId === 'b' ? 'east' : 'west',
    targetProjectPath: targetId === 'b' ? 'east' : 'west', createdBy: 'dispatcher', createdAt: time };
}
const ab = link();
const ba = link('b', 'a');
const ac = link('a', 'c');
const pair = { agentId: 'a', targetId: 'b' };
const binding = { ...pair, targetKind: 'agent', label: 'B', agentName: 'A', targetName: 'B', projectName: 'East' };
const tombstone = { ...pair, agentProjectPath: 'west', targetProjectPath: 'east', removedAt: time };
const empty = { bindings: [], unverified: [] };
const strict = { strict: true };
const projects = [{ name: 'West', path: 'west' }, { name: 'old', displayName: 'East', path: 'east' }];
const store = (connections: unknown[], removedByUser: unknown[] = []) => ({ version: 1, connections, removedByUser });
function seed(value: unknown, file = dispatcherConnectionsPath()) {
  fs.writeFileSync(file, JSON.stringify(value));
}
function failWrite() { throw new Error('disk full'); }

const realSetTimeout = globalThis.setTimeout;
let restoreRenameSleep: (() => void) | undefined;
let stop: (() => void) | undefined;
beforeEach(() => {
  env.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-links-')));
  env.projects.mockResolvedValue(projects);
  env.agents.set('west', [agent('a'), agent('c')]);
  env.agents.set('east', [agent('b')]);
  env.enabled = env.savedReadable = true;
  env.owned.mockReturnValue([]);
  env.bound.mockReturnValue([]);
  env.removed.mockReturnValue(false);
});
afterEach(() => {
  stop?.();
  stop = undefined;
  _resetDispatcherConnectionsForTesting();
  env.agents.clear();
  vi.useRealTimers();
  restoreRenameSleep?.();
  restoreRenameSleep = undefined;
  vi.restoreAllMocks();
  vi.resetAllMocks();
  removeTestTempDirSync(env.base);
});

describe('directional Dispatcher provenance', () => {
  it('serializes competing additions, preserves original provenance and disconnects only the named direction', async () => {
    expect(await Promise.all([
      addDispatcherConnections([ab, ac]), addDispatcherConnections([{ ...ab, createdBy: 'other' }, ba]),
    ])).toEqual([[ab, ac], [ba]]);
    expect(await readDispatcherConnections(strict)).toEqual([ab, ac, ba]);
    expect(await removeDispatcherConnections([pair])).toEqual([ab]);
    expect(await readDispatcherConnections()).toEqual([ac, ba]);
    env.beforeWrite.mockClear();
    expect(await addDispatcherConnections([ba])).toEqual([]);
    expect(await removeDispatcherConnections([ab])).toEqual([]);
    expect(await recordUserRemoval(pair)).toBe(false);
    expect(env.beforeWrite).not.toHaveBeenCalled();
  });

  it('allows ten outgoing links per sender and fifty total, rejecting an overflowing batch atomically', async () => {
    const ten = (id: string) => Array.from({ length: 10 }, (_, i) => link(id, 't' + i));
    const first = ten('a');
    await addDispatcherConnections(first);
    await expect(addDispatcherConnections([ba, ab])).rejects.toMatchObject({ code: 'link_limit' });
    expect(await readDispatcherConnections()).toEqual(first);
    const rest = ['b', 'c', 'd', 'e'].flatMap(ten);
    await addDispatcherConnections(rest);
    await expect(addDispatcherConnections([link('f')])).rejects.toMatchObject({ code: 'link_limit' });
    expect(await readDispatcherConnections()).toEqual([...first, ...rest]);
  });

  it('keeps a user veto across restart and refuses the entire batch until an explicit redraw', async () => {
    await addDispatcherConnections([ab, ba]);
    expect(await recordUserRemoval(pair)).toBe(true);
    _resetDispatcherConnectionsForTesting();
    await expect(addDispatcherConnections([ac, ab])).rejects.toMatchObject({ code: 'removed_by_user' });
    expect(await readDispatcherConnections()).toEqual([ba]);
    expect(await isTombstoned(ba)).toBe(false);
    expect(await clearUserRemoval(pair)).toBe(true);
    expect(await clearUserRemoval(pair)).toBe(false);
    expect(await addDispatcherConnections([ab])).toEqual([ab]);
  });

  it('never converts authority revoked at publication into a pending removal', async () => {
    seed(store([ab]));
    const revoked = new ConnectionsAuthorizationRevokedError();
    const check = vi.fn(() => { if (env.beforeWrite.mock.calls.length) throw revoked; });
    await expect(recordUserRemoval(pair, { prepare: async () => {}, check })).rejects.toBe(revoked);
    expect(check).toHaveBeenCalledBefore(env.beforeWrite);
    expect(await listPendingRemovals()).toEqual([]);
    expect(await readDispatcherConnections()).toEqual([ab]);
  });
});

describe('pending user removals', () => {
  it('keeps a failed removal effective in memory, retries the journal and folds it on restart', async () => {
    seed(store([ab, ba]));
    env.beforeWrite.mockImplementation(failWrite);
    expect(await recordUserRemoval(pair)).toBe(true);
    expect(await isRemovalUnsaved(pair)).toBe(true);
    expect(await isRemovalUnsaved(ba)).toBe(false);
    expect(await listPendingRemovals()).toEqual([{ ...pair, saved: false }]);
    expect(await readDispatcherConnections(strict)).toEqual([ba]);
    env.beforeWrite.mockImplementation((file) => { if (file === dispatcherConnectionsPath()) failWrite(); });
    expect(await settlePendingRemovals()).toBe(true);
    expect(await isRemovalUnsaved(pair)).toBe(false);
    _resetDispatcherConnectionsForTesting();
    expect(await readDispatcherConnections(strict)).toEqual([ba]);
    expect(await readDispatcherConnections()).toEqual([ba]);
    env.beforeWrite.mockReset();
    expect(await settlePendingRemovals()).toBe(false);
    expect(fs.existsSync(dispatcherPendingRemovalsPath())).toBe(false);
    _resetDispatcherConnectionsForTesting();
    expect(await isTombstoned(pair)).toBe(true);
    expect(await readDispatcherConnections()).toEqual([ba]);
  });

  it('hides an unconfirmed removal from the card until a matching store provides its paths', async () => {
    seed({ version: 1, removals: [{ ...pair, removedAt: time }] }, dispatcherPendingRemovalsPath());
    expect(await listPendingRemovals()).toEqual([]);
    seed(store([ab]));
    expect(await readDispatcherConnections()).toEqual([]);
    expect(await isTombstoned(pair)).toBe(true);
  });

  it('blocks restoration and preserves unreadable pending bytes when a second removal arrives', async () => {
    seed(store([ab, ba]));
    const pending = dispatcherPendingRemovalsPath();
    fs.writeFileSync(pending, '{');
    await expect(readDispatcherConnections()).rejects.toThrow(SyntaxError);
    expect(await source.collect()).toEqual(empty);
    await recordUserRemoval(ba);
    expect(await isRemovalUnsaved(ba)).toBe(true);
    expect(fs.readFileSync(pending, 'utf8')).toBe('{');
    // Simulate recovery of the first removal without losing the one held only in memory.
    seed({ version: 1, removals: [tombstone] }, pending);
    expect(await settlePendingRemovals()).toBe(false);
    _resetDispatcherConnectionsForTesting();
    expect(await readDispatcherConnections()).toEqual([]);
    expect(await isTombstoned(ab)).toBe(true);
    expect(await isTombstoned(ba)).toBe(true);
  });

  it('leaves newer stores untouched and stops retrying once the pending file is durable', async () => {
    const future = { ...store([ab]), version: 2, extra: 'retain' };
    seed(future);
    await expect(readDispatcherConnections(strict)).rejects.toThrow(/unchanged/);
    expect(await recordUserRemoval(pair)).toBe(true);
    expect(await listPendingRemovals()).toEqual([{ ...pair, saved: true }]);
    expect(await settlePendingRemovals()).toBe(false);
    expect(await readDispatcherConnections()).toEqual([]);
    expect(fs.readFileSync(dispatcherConnectionsPath(), 'utf8')).toBe(JSON.stringify(future));
  });

  it('requires durable cleanup before redraw and preserves other vetoes through both writes', async () => {
    seed(store([ab, ba]));
    seed({ version: 1, removals: [pair, { agentId: 'b', targetId: 'a' }].map(p => ({ ...p, removedAt: time })) },
      dispatcherPendingRemovalsPath());
    env.beforeRemove.mockImplementationOnce(() => { throw new Error('locked'); });
    await expect(clearUserRemoval(pair)).rejects.toThrow('locked');
    expect(JSON.parse(fs.readFileSync(dispatcherConnectionsPath(), 'utf8'))).toEqual(store([], [
      tombstone, { agentId: 'b', targetId: 'a', agentProjectPath: 'east', targetProjectPath: 'west', removedAt: time },
    ]));
    expect(fs.existsSync(dispatcherPendingRemovalsPath())).toBe(true);
    expect(await clearUserRemoval(pair)).toBe(true);
    _resetDispatcherConnectionsForTesting();
    expect(await isTombstoned(pair)).toBe(false);
    expect(await isTombstoned(ba)).toBe(true);
  });
});

describe('saved inspection versus lifecycle recovery', () => {
  it.each(['{', JSON.stringify({ ...store([ab]), version: 0 })])('inspects without recovery and quarantines on collect (%s)', async raw => {
    fs.writeFileSync(dispatcherConnectionsPath(), raw);
    await expect(source.inspect!()).rejects.toThrow(/unchanged/);
    expect(fs.readFileSync(dispatcherConnectionsPath(), 'utf8')).toBe(raw);
    expect(await source.collect()).toEqual(empty);
    const [backup] = fs.readdirSync(env.base);
    expect(backup).toMatch(/^dispatcher-connections\.json\.corrupt-/);
    expect(fs.readFileSync(path.join(env.base, backup), 'utf8')).toBe(raw);
  });

  it.each([
    store([ab, { ...ab, createdBy: 'other' }]),
    store([{ ...ab, createdBy: '' }]),
    store([ab], [{ ...tombstone, removedAt: '' }]),
  ])('rejects ambiguous provenance %# without touching the file', async data => {
    seed(data);
    await expect(readDispatcherConnections(strict)).rejects.toThrow(/ambiguous/);
    expect(fs.readFileSync(dispatcherConnectionsPath(), 'utf8')).toBe(JSON.stringify(data));
  });

  it.each([
    { version: 2, removals: [tombstone] },
    { version: 1, removals: [{ ...tombstone, removedAt: '' }] },
    { version: 1, removals: [{ ...tombstone, targetId: 1 }] },
  ])('does not inspect through an unknown pending file %#', async data => {
    seed(store([ab]));
    seed(data, dispatcherPendingRemovalsPath());
    await expect(source.inspect!()).rejects.toThrow(/pending removals/);
    expect(fs.readFileSync(dispatcherPendingRemovalsPath(), 'utf8')).toBe(JSON.stringify(data));
  });

  it('excludes saved vetoes and session removals but reports saved suspended links even when off', async () => {
    seed(store([ab, ac, ba], [tombstone]));
    env.removed.mockImplementation((a, b) => a === 'a' && b === 'c');
    env.enabled = false;
    expect(await source.inspect!()).toEqual({ bindings: [{
      agentId: 'b', targetId: 'a', agentName: 'B', targetName: 'A', targetKind: 'agent', label: 'A', projectName: 'West',
    }], unverified: [] });
    expect(await source.collect()).toEqual(empty);
    expect(env.beforeWrite).not.toHaveBeenCalled();
  });

  it('blocks strict reads when the project registry cannot be verified', async () => {
    env.savedReadable = false;
    await expect(readAgentCensus(strict)).rejects.toThrow(/projects/);
  });

  it('marks both projects ambiguous on duplicate IDs, but reads repeated registrations only once', async () => {
    env.projects.mockResolvedValue([...projects, projects[0], { path: 'dispatcher', name: 'D' }]);
    expect((await readAgentCensus(strict)).unreadable.size).toBe(0);
    expect((await readAgentCensus()).registered).toEqual(new Set(['west', 'east']));
    env.agents.set('east', [agent('a'), agent('b')]);
    expect((await readAgentCensus(strict)).unreadable).toEqual(new Set(['east', 'west']));
  });

  it('treats a malformed saved connect flag as unknown, even if it looks truthy', async () => {
    seed(store([ab]));
    env.agents.set('east', [agent('b', { orchestration: JSON.parse('{"connectToDispatcher":"false"}') })]);
    expect((await readAgentCensus(strict)).unreadable).toEqual(new Set(['east']));
    expect(await source.inspect!()).toEqual({ bindings: [], unverified: [pair] });
  });

  it.each(['a', 'b'])('fences a saved link when %s now belongs to another registered project', async id => {
    seed(store([ab]));
    env.agents.set('west', id === 'a' ? [agent('c')] : [agent('a'), agent('b')]);
    env.agents.set('east', id === 'a' ? [agent('b'), agent('a')] : [agent('c')]);
    expect(await source.inspect!()).toEqual({ bindings: [], unverified: [pair] });
    await expect(listDispatcherLinksForUser(strict)).rejects.toThrow(/could not be checked/);
  });
});

describe('reconciling cross-project links', () => {
  it('links non-orchestrators without granting Dispatcher control over their helper settings', async () => {
    const policy = resolveOrchestrationPolicy({ orchestrate: false, connectToDispatcher: true });
    expect(isLinkableAgent(agent('a'), policy)).toBe(true);
    expect(isConnectedOrchestrator(agent('a'), policy)).toBe(false);
    const lead = resolveOrchestrationPolicy({ orchestrate: true });
    expect(isConnectedOrchestrator(agent('a'), lead)).toBe(true);
    const disconnected = resolveOrchestrationPolicy({ orchestrate: true, connectToDispatcher: false });
    expect(isConnectedOrchestrator(agent('a'), disconnected)).toBe(false);
    expect(isLinkableAgent(agent('b', { parentAgentId: 'a' }), lead)).toBe(false);
    expect(isLinkableAgent(agent('b', { disposedAt: time }), lead)).toBe(false);
    seed(store([ab]));
    expect(source.prune).toBe(true);
    expect(await source.collect()).toEqual({ bindings: [binding], unverified: [] });
    expect(fs.readdirSync(env.base)).toEqual(['dispatcher-connections.json']);
    expect(await source.collect()).toEqual({ bindings: [binding], unverified: [] });
    expect(env.beforeWrite).toHaveBeenCalledTimes(1);
  });

  it.each([{ disposedAt: time }, { parentAgentId: 'c' }])('prunes a permanently lost endpoint %# even with Dispatcher off', async patch => {
    seed(store([ab, ac]));
    env.agents.set('east', [agent('b', patch)]);
    const census = await readAgentCensus();
    expect(statusOf(ab, census, false)).toBe('gone');
    expect(await source.inspect!()).toMatchObject({ bindings: [{ targetId: 'c' }], unverified: [] });
    expect(await pruneGoneConnections(census)).toEqual([ab]);
    expect(await readDispatcherConnections()).toEqual([ac]);
  });

  it('preserves vetoes while unreadable and prunes orphaned vetoes without any live links', async () => {
    seed(store([], [tombstone]));
    env.agents.set('east', []);
    await pruneGoneConnections(await readAgentCensus());
    expect(await isTombstoned(pair)).toBe(true);
    env.projects.mockResolvedValue([projects[0]]);
    // An ID reused in another project must not keep the old project's veto alive.
    env.agents.set('west', [agent('a'), agent('b')]);
    await pruneGoneConnections(await readAgentCensus());
    expect(await isTombstoned(pair)).toBe(false);
  });

  it('restores the same direction when an endpoint reconnects without recreating the record', async () => {
    seed(store([ab]));
    env.agents.set('west', [agent('a', { orchestration: { connectToDispatcher: false } })]);
    expect(await source.collect()).toEqual(empty);
    expect(await pruneGoneConnections(await readAgentCensus())).toEqual([]);
    env.agents.set('west', [agent('a')]);
    expect(await source.collect()).toEqual({ bindings: [binding], unverified: [] });
    expect(await readDispatcherConnections(strict)).toEqual([ab]);
  });

  it('keeps both listed and unverified pairs on failure and forgets them once disabled', async () => {
    seed(store([ab, ac]));
    env.exists.mockImplementation(async p => p !== 'east');
    const uncertain = await source.collect();
    expect(uncertain).toMatchObject({ bindings: [{ agentId: 'a', targetId: 'c' }], unverified: [pair] });
    env.projects.mockRejectedValue(new Error('registry unavailable'));
    expect(await source.collect()).toMatchObject({ bindings: [], unverified: [{ agentId: 'a', targetId: 'c' }, pair] });
    env.enabled = false;
    expect(await source.collect()).toEqual(empty);
    env.enabled = true;
    expect(await source.collect()).toEqual(empty);
  });

  it('shows only solely owned or unbound suspended directions, hiding session removals and shared wires', async () => {
    seed(store([ab, ba, ac]));
    env.owned.mockReturnValue([pair, ac]);
    env.removed.mockImplementation((a, b) => a === 'a' && b === 'c');
    env.bound.mockImplementation(id => id === 'b' ? [ba] : []);
    const row = { ...pair, agentName: 'A', targetName: 'B' };
    expect(await listDispatcherLinksForUser()).toEqual([{ ...row, status: 'active' }]);
    env.agents.set('east', [agent('b', { orchestration: { orchestrate: true, connectToDispatcher: false } })]);
    env.owned.mockReturnValue([]);
    expect(await source.collect()).toMatchObject({ bindings: [{ targetId: 'c' }] });
    expect(suspensionOf(ab, await readAgentCensus(), true)).toEqual({ reason: 'not_connected_to_dispatcher', agentId: 'b' });
    expect(await listDispatcherLinksForUser()).toEqual([{ ...row, status: 'suspended', reason: 'not_connected_to_dispatcher' }]);
    env.enabled = false;
    expect(await listDispatcherLinksForUser()).toEqual([{ ...row, status: 'suspended', reason: 'dispatcher_off' }]);
  });
});

function watch() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // Windows rename retries must progress while the watcher clock is paused.
  restoreRenameSleep = _setRenameSleepForTesting(ms => new Promise(resolve => { realSetTimeout(resolve, ms); }));
  const changed = vi.fn();
  const unsub = vi.fn();
  for (const hook of [env.config, env.dispatcher, env.project, env.remove, env.draw]) hook.mockReturnValue(unsub);
  const work: Array<{ kind: DispatcherWatchWorkKind; terminal: Promise<unknown> }> = [];
  stop = watchDispatcherConnections(changed, (kind, terminal) => {
    work.push({ kind, terminal });
    return undefined;
  });
  async function finish(kind: DispatcherWatchWorkKind) {
    const job = work.shift();
    expect(job?.kind).toBe(kind);
    await job!.terminal;
  }
  return { changed, unsub, work, finish, config: env.config.mock.calls[0][0], dispatcher: env.dispatcher.mock.calls[0][0],
    project: env.project.mock.calls[0][0], remove: env.remove.mock.calls[0][0], draw: env.draw.mock.calls[0][0] };
}

describe('Dispatcher watcher', () => {
  it('debounces outside Dispatcher writes, compares directions and cancels scheduled checks on stop', async () => {
    seed(store([ab]));
    await source.collect();
    const w = watch();
    await w.finish('initial-settlement');
    w.config('dispatcher');
    expect(vi.getTimerCount()).toBe(0);
    w.config('west');
    vi.advanceTimersByTime(30);
    w.project();
    vi.advanceTimersByTime(49);
    expect(w.work).toHaveLength(0);
    vi.advanceTimersByTime(1);
    await w.finish('change-check');
    expect(w.changed).not.toHaveBeenCalled();
    seed(store([ba]));
    w.dispatcher();
    vi.advanceTimersByTime(50);
    await w.finish('change-check');
    expect(w.changed).toHaveBeenCalledOnce();
    w.project();
    stop!();
    stop = undefined;
    expect(w.unsub).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suspends until a failed startup write probe succeeds, then requests a rebuild', async () => {
    seed(store([ab]));
    const w = watch();
    await w.finish('initial-settlement');
    env.beforeWrite.mockImplementationOnce(failWrite);
    expect(await source.collect()).toEqual(empty);
    expect(await listDispatcherLinksForUser()).toMatchObject([{ status: 'suspended', reason: 'store_unwritable' }]);
    vi.advanceTimersByTime(30_049);
    expect(w.work).toHaveLength(0);
    vi.advanceTimersByTime(1);
    await w.finish('change-check');
    expect(w.changed).toHaveBeenCalledOnce();
    expect(await source.collect()).toEqual({ bindings: [binding], unverified: [] });
  });

  it('tracks user work, cancels pending retries and fences already accepted checks after stop', async () => {
    seed(store([ab]));
    const w = watch();
    await w.finish('initial-settlement');
    env.beforeWrite.mockImplementationOnce(failWrite);
    w.remove('a', 'b');
    await w.finish('user-removal');
    expect(vi.getTimerCount()).toBe(1);
    expect(await isTombstoned(pair)).toBe(true);
    w.draw('a', 'b');
    await w.finish('user-draw');
    expect(await isTombstoned(pair)).toBe(false);
    await addDispatcherConnections([ab]);
    w.project();
    vi.advanceTimersByTime(50);
    stop!();
    stop = undefined;
    expect(vi.getTimerCount()).toBe(0);
    await w.finish('change-check');
    expect(w.changed).not.toHaveBeenCalled();
  });
});
