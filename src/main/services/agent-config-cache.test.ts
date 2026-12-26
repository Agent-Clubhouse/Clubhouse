import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import {
  agentConfigGeneration, baselineOf, buildAgentsById, bumpConfigGeneration, cloneAgents,
  configCache, dropCacheEntry, droppedBaselines, inFlightColdWrites, invalidateColdWrites,
  newCacheEntry, notifyAgentConfigChanged, onAgentConfigChanged, recordAgentFieldWriters,
  retireRefusedAgentChanges, retireUnpersistedAgentConfig, type CacheEntry,
} from './agent-config-cache';

vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

const row = (id = 'a'): DurableAgentConfig => ({ id, name: id, createdAt: '2026-01-01', color: 'blue' });
const fence = () => ({ check: vi.fn(), prepare: vi.fn(async () => {}) });
const listeners: Array<() => void> = [];

afterEach(() => {
  for (const off of listeners.splice(0)) off();
  configCache.clear();
  droppedBaselines.clear();
  inFlightColdWrites.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('cache invalidation', () => {
  it('invalidates only matching cold writes, cancels the timer and retains independent disk bytes', () => {
    vi.useFakeTimers();
    const generation = agentConfigGeneration();
    const entry = newCacheEntry([row()], JSON.stringify([row()]), false);
    const flush = vi.fn();
    entry.flushTimer = setTimeout(() => { flush(); }, 20);
    configCache.set('here', entry);
    const here = { projectPath: 'here', invalidated: false };
    const there = { projectPath: 'there', invalidated: false };
    inFlightColdWrites.add(here).add(there);
    dropCacheEntry('here', entry);
    vi.runAllTimers();
    expect(flush).not.toHaveBeenCalled();
    expect(entry.flushTimer).toBeNull();
    expect(configCache.has('here')).toBe(false);
    expect(agentConfigGeneration()).toBe(generation + 1);
    expect(here.invalidated).toBe(true);
    expect(there.invalidated).toBe(false);
    invalidateColdWrites();
    expect(there.invalidated).toBe(true);

    entry.agents[0].name = 'stale';
    const dropped = droppedBaselines.get('here')!;
    baselineOf(dropped)[0].name = 'edited';
    expect(baselineOf(dropped)).toEqual([row()]);
  });

  it('does not reuse dirty or in-flight entries as a cold write baseline', () => {
    dropCacheEntry('dirty', newCacheEntry([], '[]', true));
    const saving = newCacheEntry([], '[]', false);
    saving.pendingFlush = { promise: Promise.resolve(), creation: false };
    dropCacheEntry('saving', saving);
    expect(droppedBaselines.size).toBe(0);
  });

  it('advances generation before notifying and isolates listener failures and unsubscribes', () => {
    const initial = agentConfigGeneration();
    const origin = Symbol('writer');
    const observe = vi.fn(() => agentConfigGeneration());
    const off = onAgentConfigChanged(() => { throw new Error('failed listener'); });
    const stop = onAgentConfigChanged(observe);
    listeners.push(off, stop);
    notifyAgentConfigChanged('p', origin);
    notifyAgentConfigChanged('p');
    stop();
    notifyAgentConfigChanged('p');
    bumpConfigGeneration();
    expect(observe.mock.calls).toEqual([['p', origin], ['p']]);
    expect(observe.mock.results.map(result => result.value)).toEqual([initial + 1, initial + 2]);
    expect(agentConfigGeneration()).toBe(initial + 4);
  });
});

function cached(...agents: DurableAgentConfig[]) {
  const entry = newCacheEntry(agents, JSON.stringify(agents), false);
  configCache.set('p', entry);
  return entry;
}

// Like writeAgents, install the accepted list and index before recording its writers.
function accept(entry: CacheEntry, agents: DurableAgentConfig[], remote?: ReturnType<typeof fence>) {
  entry.agents = agents;
  entry.agentsById = buildAgentsById(agents);
  entry.dirty = true;
  entry.revision++;
  recordAgentFieldWriters(entry, undefined, undefined, remote);
}

describe('retiring uncommitted agent changes', () => {
  it('restores only refused fields and invalidates the displayed object and index together', () => {
    const entry = cached(row());
    const before = { ...entry.agents[0] };
    const after = entry.agents[0];
    const precondition = fence();
    Object.assign(after, { name: 'remote', emoji: '🌱' });
    entry.revision++;
    entry.dirty = true;
    recordAgentFieldWriters(entry, { before, after, precondition });
    after.color = 'green';
    accept(entry, [after]);
    const changed = vi.fn();
    listeners.push(onAgentConfigChanged(changed));
    retireUnpersistedAgentConfig(precondition);
    expect(entry.agents).toStrictEqual([{ ...row(), color: 'green' }]);
    expect(entry.agents[0]).not.toBe(after);
    expect(entry.agentsById.get('a')).toBe(entry.agents[0]);
    expect(entry.dirty).toBe(true);
    expect(entry.revision).toBe(3);
    expect(entry.fieldOwnership).toBeUndefined();
    expect(changed.mock.calls).toEqual([['p']]);
  });

  it.each(['oldest', 'newest'])('unwinds competing guarded changes with the %s retired first', order => {
    const entry = cached(row());
    entry.acceptedSnapshot = buildAgentsById(cloneAgents(entry.agents));
    const first = fence(), second = fence();
    accept(entry, [{ ...row(), name: 'first' }], first);
    accept(entry, [{ ...row(), name: 'second' }], second);
    const oldestFirst = order === 'oldest';
    retireUnpersistedAgentConfig(oldestFirst ? first : second);
    expect(entry.agents[0].name).toBe(oldestFirst ? 'second' : 'first');
    expect(entry.revision).toBe(oldestFirst ? 2 : 3);
    expect(entry.persistence).toHaveLength(1);
    retireUnpersistedAgentConfig(oldestFirst ? second : first);
    expect(entry.agents).toEqual([row()]);
    expect(entry.acceptedSnapshot?.get('a')).toEqual(row());
    expect(entry.dirty).toBe(false);
  });

  it('defers retirement until a pending flush reports which fields actually committed', () => {
    const entry = cached(row());
    const precondition = fence();
    const before = { ...row() };
    const after = entry.agents[0];
    after.name = 'committed';
    after.color = 'red';
    entry.pendingFlush = { promise: Promise.resolve(), creation: false };
    recordAgentFieldWriters(entry, { before, after, precondition });
    const reason = new Error('connection closed');
    retireUnpersistedAgentConfig(precondition, reason);
    expect(entry.persistence?.[0].refused).toBe(reason);
    expect(entry.agents[0].color).toBe('red');
    entry.persistence![0].fields.get('name')!.committed = true;
    entry.pendingFlush = null;
    retireRefusedAgentChanges('p', entry);
    expect(entry.agents).toEqual([{ ...row(), name: 'committed' }]);
    expect(entry.persistence).toEqual([]);
  });
});

describe('disk baselines and competing writers', () => {
  it('keeps 128 clean baselines, refreshing a replaced snapshot before evicting the oldest', () => {
    for (let i = 0; i < 128; i++) dropCacheEntry(String(i), newCacheEntry([], '[]', false));
    expect(droppedBaselines.size).toBe(128);
    dropCacheEntry('0', newCacheEntry([row()], JSON.stringify([row()]), false));
    dropCacheEntry('extra', newCacheEntry([], '[]', false));
    expect(droppedBaselines.size).toBe(128);
    expect(droppedBaselines.has('1')).toBe(false);
    expect(baselineOf(droppedBaselines.get('0')!)).toEqual([row()]);
  });

  it('rejects a corrupt baseline instead of treating it as an empty project', () => {
    expect(() => baselineOf({ diskSnapshot: '{' })).toThrow(SyntaxError);
  });

  it('tracks same-value local saves independently of a remote write and updates the accepted snapshot', () => {
    const entry = cached(row());
    entry.acceptedSnapshot = buildAgentsById(cloneAgents(entry.agents));
    entry.agents[0].name = 'local';
    accept(entry, entry.agents);
    const remote = fence();
    entry.agents[0].name = 'remote';
    entry.agents[0].color = 'gold';
    accept(entry, entry.agents, remote);
    expect(entry.acceptedSnapshot?.get('a')).toEqual(entry.agents[0]);
    expect(entry.acceptedSnapshot?.get('a')).not.toBe(entry.agents[0]);
    entry.revision++;
    recordAgentFieldWriters(entry, undefined, { agentId: 'a', fields: ['color'] });
    retireUnpersistedAgentConfig(remote);
    expect(entry.agents).toEqual([{ ...row(), name: 'local', color: 'gold' }]);
  });

  it('keeps a commit precondition even for an explicit save with no changes', () => {
    const entry = cached(row());
    const precondition = fence();
    recordAgentFieldWriters(entry, { precondition, before: row(), after: row() });
    expect(entry.persistence).toMatchObject([{ precondition, agentId: 'a', fields: new Map() }]);
    retireUnpersistedAgentConfig(precondition);
    expect(entry.persistence).toEqual([]);
    expect(entry.revision).toBe(0);
  });

  it('will not roll back an id reused by a newer agent during a pending flush', () => {
    const entry = cached(row());
    const precondition = fence();
    const after = entry.agents[0];
    after.name = 'remote';
    recordAgentFieldWriters(entry, { precondition, before: row(), after });
    entry.pendingFlush = { promise: Promise.resolve(), creation: false };
    retireUnpersistedAgentConfig(precondition);
    const replacement = { ...row(), createdAt: '2026-03-01', name: 'new' };
    entry.agents = [replacement];
    entry.agentsById = buildAgentsById(entry.agents);
    entry.pendingFlush = null;
    retireRefusedAgentChanges('p', entry);
    expect(entry.agentsById.get('a')).toBe(replacement);
    expect(replacement.name).toBe('new');
  });

  it('restores original membership order and index after a refused remote deletion and addition', () => {
    const entry = cached(row(), row('b'), row('c'));
    entry.acceptedSnapshot = buildAgentsById(cloneAgents(entry.agents));
    const remote = fence();
    accept(entry, [row(), row('c'), row('d')], remote);
    retireUnpersistedAgentConfig(remote);
    expect(entry.agents).toEqual([row(), row('b'), row('c')]);
    expect(entry.agentsById.get('b')).toBe(entry.agents[1]);
    expect(entry.agentsById.has('d')).toBe(false);
    expect(entry.dirty).toBe(false);
  });

  it('keeps a refused creation fenced if another writer edited it locally', () => {
    const entry = cached(row());
    entry.acceptedSnapshot = buildAgentsById(cloneAgents(entry.agents));
    const remote = fence();
    accept(entry, [row(), row('b')], remote);
    entry.agents[1].name = 'unsaved';
    accept(entry, entry.agents);
    retireUnpersistedAgentConfig(remote);
    expect(entry.agents).toEqual([row(), { ...row('b'), name: 'unsaved' }]);
    expect(entry.persistence).toMatchObject([{ agentId: 'b', membershipConflict: true, refused: expect.any(Error) }]);
    expect(entry.dirty).toBe(true);
  });
});
