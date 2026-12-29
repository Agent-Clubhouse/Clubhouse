import { withGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import { createManagedGroupProject } from './group-project-management';
import { runMobileGroupCreate } from './mobile-group-create';
import { withSettingsSurface } from './settings-audit';
/**
 * Group project membership (#3357): a record on the host, with auto-join,
 * exclusions, explicit helpers and ephemeral quick agents. Bindings are
 * derived from it through a pruning persisted-binding source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'crypto';
import type { AnnexPeer, DurableAgentConfig } from '../../shared/types';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { _resetPairingBindingsForTesting, configurePairingBindings, retireEndedPairings } from './pairing-bindings';
import type { GroupProject } from '../../shared/group-project-types';
import { applyMembershipPatch } from '../../shared/group-project-network';

const fx = vi.hoisted(() => ({
  home: '',
  projects: [] as Array<{ id: string; name: string; path: string }>,
  configs: new Map<string, DurableAgentConfig[]>(),
  quick: new Map<string, { agentId: string; name: string; projectPath: string; startedAt: number; finishedAt?: number }>(),
  canvasWires: [] as Array<Record<string, unknown>>,
  canvasUnreadable: false,
  linkGroups: [] as Array<Array<{ machine: string; projectId: string }>>,
  satellites: [] as Array<{ fingerprint: string; alias: string; state: string; snapshot: unknown; snapshotUnavailable?: boolean }>,
  linkChanged: null as null | (() => void),
  snapshotChanged: null as null | (() => void),
  /** Holds the next read of the Canvas stores, once. */
  canvasRead: null as null | Promise<void>,
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.home } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({
  list: vi.fn(async () => fx.projects),
  projectRegistryMutationState: () => ({ generation: 0, pending: false }),
  onProjectsChanged: vi.fn(() => () => undefined),
}));
vi.mock('./agent-config', () => ({
  listDurableChecked: vi.fn(async (projectPath: string) => ({ agents: fx.configs.get(projectPath) ?? [], source: 'primary' })),
  onAgentConfigChanged: vi.fn(() => () => undefined),
}));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => ({
  groups: () => fx.linkGroups,
  onChange: (fn: (change: { recordsChanged: boolean }) => void) => { fx.linkChanged = () => fn({ recordsChanged: true }); return () => { fx.linkChanged = null; }; },
}) }));
vi.mock('./project-links-network', () => ({ projectLinksSyncedWith: () => true }));
vi.mock('./annex-client', () => ({
  getSatellites: () => fx.satellites,
  onSatelliteSnapshot: (fn: () => void) => { fx.snapshotChanged = fn; return () => { fx.snapshotChanged = null; }; },
}));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: () => fx.quick }));
// Every Canvas store, read strictly for migration.
vi.mock('./canvas-store-reader', () => ({
  readAllCanvasStores: async () => {
    const held = fx.canvasRead;
    fx.canvasRead = null;
    await held;
    return fx.canvasUnreadable
      ? [{ location: { scope: 'project', projectId: 'proj_b', projectName: 'Beta', projectPath: 'x', kvDir: 'x' }, canvases: null, wires: null, problems: ['Project folder is unavailable: ENOENT'] }]
      : [];
  },
}));
vi.mock('./canvas-wire-source', () => ({
  canvasWireBindingSource: {
    id: 'canvas-wires',
    collect: async () => fx.canvasWires,
    inspect: async () => {
      if (fx.canvasUnreadable) throw new Error('Some Canvas guidance could not be read.');
      return fx.canvasWires;
    },
  },
}));
import { _resetAllBoardsForTesting, flushAllBulletinBoards, getBulletinBoard, retireGroupCreationBoard } from './group-project-bulletin';

import { bindingManager } from './clubhouse-mcp/binding-manager';
import { listDurableChecked } from './agent-config';
import * as projectStore from './project-store';
import { appLog } from './log-service';
import {
  _resetPersistedBindingSourcesForTesting, claimSourceBinding, keepHeldBinding, markBindingRemovedByUser, rebuildPersistedBindings, registerPersistedBindingSource, releaseSourceBinding,
} from './persisted-bindings';
import { groupProjectRegistry } from './group-project-registry';
import { groupProjectHost } from './group-project-host';
import { hostStatePath, membershipPath, registryPath, tombstonesPath } from './group-project-paths';
import * as coverageService from './group-project-coverage';
import * as annexPeers from './annex-peers';
import { listCoverage } from './group-project-coverage';
import { initGroupProjectLifecycle, _resetLifecycleForTesting } from './group-project-lifecycle';
import { roleModeOf, setGroupProjectRole } from './group-project-roles';
import { clearPairedPeers, seedPairedPeers } from '../../../test/paired-peers-fixture';
import {
  _resetMembershipForTesting, _setMembershipBaselineForTesting, _whenMembershipIdleForTesting, addMember, answerAutoJoinOffer, beginAutoJoin, managedGroupProjectIds, previewAutoJoin, describeMembership, excludeMember, membershipBindingSource,
  GROUP_PROJECT_MEMBERSHIP_SOURCE_ID, releaseCreationMembershipBindings, releaseMembershipBindings, onMembershipChanged, setAutomaticMembership, confirmUnlinkedMembers, quickMemberName, memberPolicyKey, reconcileMembership, recordMemberDisabledTools, savedMemberDisabledTools, watchGroupProjectMembership,
} from './group-project-membership';

const PROJ_A = { id: 'proj_a', name: 'Alpha', path: path.join('work', 'alpha') };
const PROJ_B = { id: 'proj_b', name: 'Beta', path: path.join('work', 'beta') };

function agent(id: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: id, color: 'emerald', createdAt: '2026-01-01T00:00:00.000Z', ...extra } as DurableAgentConfig;
}

/** A complete read of a project's agents. */
const listed = (projectPath: string) => ({ agents: fx.configs.get(projectPath) ?? [], source: 'primary' as const });

function gp(id: string, extra: Partial<GroupProject> = {}): GroupProject {
  return {
    id, name: `GP ${id}`, description: '', instructions: '', metadata: {},
    createdAt: new Date(Date.now() + 1_000).toISOString(),
    scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' },
    ...extra,
  };
}

/** A group project from before this launch: its record has to be migrated. */
function legacyGp(id: string, extra: Partial<GroupProject> = {}): GroupProject {
  return gp(id, { createdAt: '2025-01-01T00:00:00.000Z', ...extra });
}

const membersOf = (gpId: string) => bindingManager.getAllBindings()
  .filter((b) => b.targetKind === 'group-project' && b.targetId === gpId).map((b) => b.agentId).sort();

/** Start (or restart) the app's membership: register the source and run the first rebuild. */
async function start(): Promise<void> {
  registerPersistedBindingSource(membershipBindingSource);
  await rebuildPersistedBindings();
  // Migration runs after the first complete rebuild.
  await vi.waitFor(async () => {
    await _whenMembershipIdleForTesting();
    for (const p of await groupProjectRegistry.list()) {
      const m = await getMembership(p.id);
      expect(m.membershipPolicy === 'project-3546' || m.autoJoin || m.autoJoinOffer !== undefined).toBe(true);
    }
  });
  await reconcileMembership();
}

/** Lose every in-memory state, as quitting the app does; files stay. */
function restart(): void {
  bindingManager._resetForTesting();
  _resetPersistedBindingSourcesForTesting();
  _resetMembershipForTesting();
  groupProjectHost._resetForTesting();
}

const getMembership = (id: string) => groupProjectHost.getMembership(id);
const updateMembership: typeof groupProjectHost.updateMembership = (id, fn) => groupProjectHost.updateMembership(id, fn);

// Fixture peers stand in for paired computers without a saved peer file: answer each as a saved, pinned pairing.
beforeEach(() => seedPairedPeers());
afterEach(() => clearPairedPeers());
beforeEach(async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  await fsp.mkdir(cache, { recursive: true });
  fx.home = await fsp.mkdtemp(path.join(cache, 'gp-membership-'));
  fx.projects = [PROJ_A, PROJ_B];
  fx.configs = new Map([
    [PROJ_A.path, [agent('lead'), agent('dev'), agent('helper1', { parentAgentId: 'lead' }), agent('gone', { disposedAt: '2026-01-02T00:00:00.000Z' } as Partial<DurableAgentConfig>)]],
    [PROJ_B.path, [agent('other')]],
  ]);
  fx.quick = new Map();
  fx.canvasWires = [];
  fx.canvasUnreadable = false;
  fx.canvasRead = null;
  fx.linkGroups = []; fx.satellites = []; fx.linkChanged = null; fx.snapshotChanged = null;
  groupProjectRegistry._resetForTesting();
  restart();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await flushAllBulletinBoards();
  _resetAllBoardsForTesting();
  restart();
  groupProjectRegistry._resetForTesting();
  await fsp.rm(fx.home, { recursive: true, force: true });
});

describe('auto-join', () => {
  it('bounds admission feedback to one debounced read-only reconcile and then goes quiet', async () => {
    groupProjectRegistry._setForTesting(gp('gp_feedback'));
    fx.configs.set(PROJ_A.path, [agent('one')]);
    await updateMembership('gp_feedback', d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    await membershipBindingSource.collect();
    const internals = groupProjectHost as unknown as { commit: (...args: unknown[]) => unknown; emit: (...args: unknown[]) => unknown };
    const commit = vi.spyOn(internals, 'commit');
    const emit = vi.spyOn(internals, 'emit');
    const notify = vi.fn();
    const admit = vi.spyOn(groupProjectHost, 'ensureMemberAdmissions');
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let off: (() => void) | undefined;
    let stop: (() => void) | undefined;
    const cleanupErrors: unknown[] = [];
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const clockSetTimeout = globalThis.setTimeout;
      const clockClearTimeout = globalThis.clearTimeout;
      const clockTimers = new Set<ReturnType<typeof setTimeout>>();
      // Control only the membership debounce. Board flushes and filesystem retries remain real.
      // Direct assignments leave no mock-registry restoration of an installed fake timer.
      globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
        if (args[1] !== 250) return realSetTimeout(...args);
        const timer = clockSetTimeout(...args);
        clockTimers.add(timer);
        return timer;
      }) as typeof setTimeout;
      globalThis.clearTimeout = (timer) => {
        if (clockTimers.has(timer as ReturnType<typeof setTimeout>)) clockClearTimeout(timer);
        else realClearTimeout(timer);
      };
      off = onMembershipChanged(notify);
      stop = watchGroupProjectMembership();
      await reconcileMembership();
      expect(commit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit.mock.calls[0][0]).toMatchObject({ part: 'board' });
      expect(notify).not.toHaveBeenCalled();
      expect(await groupProjectHost.readTopic('gp_feedback', 'system')).toHaveLength(1);
      // The board event schedules one 250ms reconcile; subsequent windows must be quiet.
      await vi.advanceTimersByTimeAsync(249);
      await _whenMembershipIdleForTesting();
      expect(admit).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await _whenMembershipIdleForTesting();
      expect(admit).toHaveBeenCalledTimes(2);
      await expect(admit.mock.results[1].value).resolves.toBeUndefined();
      for (const windowMs of [250, 250, 250, 50]) {
        await vi.advanceTimersByTimeAsync(windowMs);
        await _whenMembershipIdleForTesting();
        await flushAllBulletinBoards();
        expect(admit).toHaveBeenCalledTimes(2);
        expect(commit).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledTimes(1);
        expect(notify).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(admit).toHaveBeenCalledTimes(2);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledTimes(1);
      emit.mockClear(); commit.mockClear();
      await reconcileMembership();
      expect(commit).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    } finally {
      // Stop scheduling before joining work; restore real timers even if an assertion or cleanup fails.
      for (const cleanup of [
        () => stop?.(),
        () => off?.(),
        () => { globalThis.setTimeout = realSetTimeout; },
        () => { globalThis.clearTimeout = realClearTimeout; },
        () => vi.useRealTimers(),
        () => _whenMembershipIdleForTesting(),
        () => flushAllBulletinBoards(),
        // Exercise the suite's restoration step here on both success and failure paths.
        () => vi.restoreAllMocks(),
        () => { expect(globalThis.setTimeout).toBe(realSetTimeout); },
        () => { expect(globalThis.clearTimeout).toBe(realClearTimeout); },
      ]) {
        try { await cleanup(); }
        catch (error) { cleanupErrors.push(error); }
      }
    }
    // A body exception propagates unchanged, including undefined/null; surface cleanup-only failure here.
    if (cleanupErrors.length > 0) throw cleanupErrors[0];
  });

  it('isolates a failed admission group at startup while continuing bindings, tidy and other groups', async () => {
    for (const id of ['gp_bad', 'gp_good']) {
      groupProjectRegistry._setForTesting(gp(id));
      await updateMembership(id, d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    }
    await membershipBindingSource.collect();
    fx.configs.get(PROJ_A.path)!.push(agent('late'));
    await updateMembership('gp_bad', d => { d.explicit.push({ address: 'deleted', kind: 'helper', addedAt: 'x' }); });
    const original = groupProjectHost.ensureMemberAdmissions.bind(groupProjectHost);
    const admission = vi.spyOn(groupProjectHost, 'ensureMemberAdmissions').mockImplementation(async (id, members) => {
      if (id === 'gp_bad') vi.spyOn(projectStore, 'list').mockRejectedValueOnce(new Error('admission IO failure'));
      return original(id, members);
    });
    membershipBindingSource.afterRebuild!(true);
    await vi.waitFor(async () => expect(await groupProjectHost.readTopic('gp_good', 'system')).toHaveLength(3));
    expect(membersOf('gp_bad')).toContain('late');
    expect((await getMembership('gp_bad')).explicit).toEqual([]);
    expect(await groupProjectHost.readTopic('gp_bad', 'system')).toEqual([]);
    expect(appLog).toHaveBeenCalledWith('core:group-project', 'warn', expect.stringContaining('admission'), expect.objectContaining({ meta: expect.objectContaining({ groupProjectId: 'gp_bad' }) }));
    admission.mockRestore();
    vi.mocked(projectStore.list).mockRestore();
    await reconcileMembership();
    expect(await groupProjectHost.readTopic('gp_bad', 'system')).toHaveLength(3);
  });

  it.each(['membership', 'inventory'])('startup %s read failure is logged without partial admission and a later reconcile repairs it', async failure => {
    groupProjectRegistry._setForTesting(gp('gp_io'));
    await updateMembership('gp_io', d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    await membershipBindingSource.collect();
    vi.mocked(appLog).mockClear();
    const read = failure === 'membership'
      ? vi.spyOn(groupProjectHost, 'getMembership').mockRejectedValue(new Error('membership IO'))
      : vi.spyOn(projectStore, 'list').mockRejectedValue(new Error('inventory IO'));
    expect(() => membershipBindingSource.afterRebuild!(true)).not.toThrow();
    await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith('core:group-project', 'warn', expect.stringContaining('migration deferred'), expect.anything()));
    expect(await groupProjectHost.readTopic('gp_io', 'system')).toEqual([]);
    expect((await groupProjectHost.readDigest('gp_io')).filter(t => t.topic.startsWith('inbox-'))).toEqual([]);
    read.mockRestore();
    await reconcileMembership();
    expect(await groupProjectHost.readTopic('gp_io', 'system')).toHaveLength(2);
  });

  it('startup admission completes beside a host post with bounded inventory reads and one commit per group', async () => {
    for (const id of ['gp_cost_a', 'gp_cost_b']) {
      groupProjectRegistry._setForTesting(gp(id));
      await updateMembership(id, d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    }
    fx.configs.set(PROJ_A.path, Array.from({ length: 12 }, (_, i) => agent(`member_${i}`)));
    await membershipBindingSource.collect();
    const inboxReads = ['gp_cost_a', 'gp_cost_b'].map(id => vi.spyOn(getBulletinBoard(id), 'inboxOf'));
    const held = new AsyncLocalStorage<boolean>();
    const internals = groupProjectHost as unknown as {
      commit: (id: string, part: string, apply: (ctx: unknown) => Promise<unknown>, queued?: boolean) => Promise<unknown>;
      run: (...args: unknown[]) => unknown;
    };
    const commitOriginal = internals.commit.bind(internals);
    const commit = vi.spyOn(internals, 'commit').mockImplementation((id, part, apply, queued) =>
      commitOriginal(id, part, ctx => held.run(true, () => apply(ctx)), queued));
    const runOriginal = internals.run.bind(internals);
    const admitOriginal = groupProjectHost.ensureMemberAdmissions.bind(groupProjectHost);
    vi.spyOn(groupProjectHost, 'ensureMemberAdmissions').mockImplementation((id, members) => {
      expect(held.getStore()).not.toBe(true);
      return admitOriginal(id, members);
    });
    const run = vi.spyOn(internals, 'run').mockImplementation((...args) => {
      expect(held.getStore()).not.toBe(true);
      return runOriginal(...args);
    });
    // Inventory providers are read-only; the whole flow queues only admission and the post.
    const read = vi.mocked(listDurableChecked).mockImplementation(async projectPath => listed(projectPath));
    read.mockClear();
    membershipBindingSource.afterRebuild!(true);
    await groupProjectHost.post('gp_cost_a', 'user', 'general', 'startup post');
    await vi.waitFor(async () => {
      for (const id of ['gp_cost_a', 'gp_cost_b']) expect(await groupProjectHost.readTopic(id, 'system')).toHaveLength(1);
    }, { timeout: 2000 });
    expect(commit.mock.calls.filter(args => args[1] === 'board')).toHaveLength(3);
    expect(run).toHaveBeenCalledTimes(3);
    for (const readInbox of inboxReads) expect(readInbox.mock.calls.length).toBeLessThanOrEqual(4 * 12);
    expect(read.mock.calls.length).toBeLessThanOrEqual(12); // fixed inventory passes, never one per member
    for (const id of ['gp_cost_a', 'gp_cost_b']) expect((await groupProjectHost.readDigest(id)).filter(t => t.topic.startsWith('inbox-'))).toHaveLength(12);
  });

  it('does not steal an existing inbox when a same-name suffix matches another member name', async () => {
    groupProjectRegistry._setForTesting(gp('gp_collision'));
    const suffix = createHash('sha256').update('third').digest('hex').slice(0, 6);
    fx.configs.set(PROJ_A.path, [agent('first', { name: 'Twin' }), agent('second', { name: `Twin-${suffix}` })]);
    await updateMembership('gp_collision', d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    await start();
    const existing = await groupProjectHost.inboxFor('gp_collision', `Twin-${suffix}`, 'second');
    fx.configs.get(PROJ_A.path)!.push(agent('third', { name: 'Twin' }));
    await reconcileMembership();
    const added = await groupProjectHost.inboxFor('gp_collision', 'Twin', 'third');
    const { getBulletinBoard } = await import('./group-project-bulletin');
    expect(await getBulletinBoard('gp_collision').inboxOwner(existing)).toBe('second');
    expect(added).not.toBe(existing);
  });

  it.each(['excluded', 'removed', 'disposed'])('does not seed a member %s after the reconcile snapshot but before admission commits', async change => {
    groupProjectRegistry._setForTesting(gp('gp_exclude_race'));
    fx.configs.set(PROJ_A.path, []);
    await updateMembership('gp_exclude_race', d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    await start();
    fx.configs.set(PROJ_A.path, [agent('late')]);
    const admit = groupProjectHost.ensureMemberAdmissions.bind(groupProjectHost);
    const spy = vi.spyOn(groupProjectHost, 'ensureMemberAdmissions').mockImplementationOnce(async (id, candidates) => {
      const address = candidates[0].address;
      if (change === 'excluded') await updateMembership(id, d => { d.excluded.push({ address, excludedAt: new Date().toISOString() }); });
      else fx.configs.set(PROJ_A.path, change === 'removed' ? [] : [agent(address, { disposedAt: '2026-01-01' } as Partial<DurableAgentConfig>)]);
      await admit(id, candidates);
    });
    try {
      await reconcileMembership();
      expect((await describeMembership('gp_exclude_race')).members).toHaveLength(0);
      expect(await groupProjectHost.readTopic('gp_exclude_race', 'inbox-late')).toHaveLength(0);
      expect(await groupProjectHost.readTopic('gp_exclude_race', 'system')).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });

  it('a new group project includes every top-level durable agent in scope, with no wires', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    expect(membersOf('gp1')).toEqual(['dev', 'lead']);
    const view = await describeMembership('gp1');
    expect(view.managed).toBe(true);
    expect(view.members.every((m) => m.via === 'auto' && m.kind === 'durable')).toBe(true);
  });

  it('seeds restored automatic and explicit remote admission once, separating same names', async () => {
    const machine = Array(32).fill('bb').join(':');
    groupProjectHost.setNetworkLink({ connected: () => true, isMember: fp => fp === machine } as Parameters<typeof groupProjectHost.setNetworkLink>[0]);
    const remote = 'remote@' + machine;
    groupProjectRegistry._setForTesting(gp('gp_admit'));
    fx.configs.set(PROJ_A.path, [agent('local', { name: 'Twin' }), agent('excluded'), agent('disposed', { disposedAt: '2026-01-01' } as Partial<DurableAgentConfig>)]);
    await updateMembership('gp_admit', d => {
      d.membershipPolicy = 'project-3546'; d.autoJoin = true;
      d.excluded.push({ address: 'excluded', excludedAt: new Date().toISOString() });
      d.explicit.push({ address: remote, kind: 'durable', name: 'Twin', addedAt: new Date().toISOString() });
    });
    await start();
    const first = await groupProjectHost.inboxFor('gp_admit', 'Twin', 'local');
    const second = await groupProjectHost.inboxFor('gp_admit', 'Twin', remote);
    expect(first).not.toBe(second);
    expect(await groupProjectHost.readTopic('gp_admit', first)).toHaveLength(1);
    expect(await groupProjectHost.readTopic('gp_admit', second)).toHaveLength(1);
    expect(await groupProjectHost.readTopic('gp_admit', 'system')).toHaveLength(2);
    const seq = (await groupProjectHost.get('gp_admit'))!.seq;
    const board = await groupProjectHost.readAll('gp_admit');
    await reconcileMembership();
    await reconcileMembership();
    expect((await groupProjectHost.get('gp_admit'))!.seq).toBe(seq);
    expect(await groupProjectHost.readAll('gp_admit')).toEqual(board);
    await updateMembership('gp_admit', d => { d.excluded.push({ address: 'local', excludedAt: new Date().toISOString() }); });
    await reconcileMembership();
    await updateMembership('gp_admit', d => { d.excluded = d.excluded.filter(e => e.address !== 'local'); });
    await reconcileMembership();
    // Admission is once per address over the board's lifetime, including a re-add.
    expect(await groupProjectHost.readTopic('gp_admit', 'system')).toHaveLength(2);
    restart();
    await start();
    expect(await groupProjectHost.readTopic('gp_admit', 'system')).toHaveLength(2);
  });

  it('startup reconciliation repairs managed admissions and stays read-only on a later startup', async () => {
    groupProjectRegistry._setForTesting(gp('gp_startup'));
    await updateMembership('gp_startup', d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    registerPersistedBindingSource(membershipBindingSource);
    await rebuildPersistedBindings();
    // No explicit reconcile: afterRebuild must repair an already-managed group.
    await vi.waitFor(async () => expect(await groupProjectHost.readTopic('gp_startup', 'system')).toHaveLength(2));
    await groupProjectHost.flushBoards();
    restart();
    // Recreate baseline restored bindings before observing the extra startup reconcile.
    await membershipBindingSource.collect();
    for (const agentId of ['dev', 'lead']) bindingManager.bind(agentId, { targetId: 'gp_startup', targetKind: 'group-project', label: 'Startup' });
    const before = (await groupProjectHost.get('gp_startup'))!.seq;
    const board = await groupProjectHost.readAll('gp_startup');
    const bind = vi.spyOn(bindingManager, 'bind');
    const unbind = vi.spyOn(bindingManager, 'unbind');
    const admit = vi.spyOn(groupProjectHost, 'ensureMemberAdmissions');
    const commit = vi.spyOn(groupProjectHost as unknown as { commit: (...args: unknown[]) => unknown }, 'commit');
    membershipBindingSource.afterRebuild!(true);
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
    // Wait for the async final read checks, including tidy, to finish.
    await reconcileMembership();
    expect(bind).not.toHaveBeenCalled(); expect(unbind).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect((await groupProjectHost.get('gp_startup'))!.seq).toBe(before);
    expect(await groupProjectHost.readAll('gp_startup')).toEqual(board);
    vi.restoreAllMocks();
  });

  it.each([250, 2005])('batches %i automatic admissions into one commit and summary', async count => {
    groupProjectRegistry._setForTesting(gp('gp_bulk'));
    fx.configs.set(PROJ_A.path, Array.from({ length: count }, (_, i) => agent(`member_${i}`)));
    await updateMembership('gp_bulk', d => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    await membershipBindingSource.collect();
    const seqBefore = (await groupProjectHost.get('gp_bulk'))!.seq!;
    const commit = vi.spyOn(groupProjectHost as unknown as { commit: (...args: unknown[]) => unknown }, 'commit');
    const begin = performance.now();
    await Promise.all([reconcileMembership(), reconcileMembership()]);
    const elapsed = performance.now() - begin;
    const boardCommits = commit.mock.calls.filter(args => args[1] === 'board').length;
    const joins = await groupProjectHost.readTopic('gp_bulk', 'system', undefined, count + 10);
    process.stdout.write(JSON.stringify({ admissionCount: count, elapsedMs: Math.round(elapsed), boardCommits, sequenceChanges: (await groupProjectHost.get('gp_bulk'))!.seq! - seqBefore, joinPosts: joins.length }) + '\n');
    expect(boardCommits).toBe(1);
    expect(joins).toEqual([expect.objectContaining({ body: `${count} agents joined project "GP gp_bulk"` })]);
    expect((await groupProjectHost.readDigest('gp_bulk')).filter(t => t.topic.startsWith('inbox-'))).toHaveLength(count);
    commit.mockRestore();
  });

  it('a new app group starts empty', async () => {
    groupProjectRegistry._setForTesting(gp('gp1', { scope: { level: 'app', reach: 'local' } }));
    await start();
    expect(membersOf('gp1')).toEqual([]);
    expect((await getMembership('gp1')).autoJoin).toBe(false);
  });

  it.each(['adopt', 'initialize'])('keeps linked computers off for a network app group via %s', async (method) => {
    groupProjectRegistry._setForTesting(gp('gp_app', { scope: { level: 'app', reach: 'network' } }));
    if (method === 'initialize') await beginAutoJoin('gp_app');
    else await start();
    expect(await getMembership('gp_app')).toMatchObject({ autoJoin: false, includeLinkedComputers: false });
  });

  it('a durable agent created later in scope joins; one leaving scope leaves', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    fx.configs.get(PROJ_A.path)!.push(agent('newbie'));
    await reconcileMembership();
    expect(membersOf('gp1')).toEqual(['dev', 'lead', 'newbie']);

    fx.configs.set(PROJ_A.path, fx.configs.get(PROJ_A.path)!.filter((a) => a.id !== 'dev'));
    await reconcileMembership();
    expect(membersOf('gp1')).toEqual(['lead', 'newbie']);
  });

  it('an excluded agent stays out across restarts, and including it again makes it a member', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await excludeMember('gp1', 'dev');
    expect(membersOf('gp1')).toEqual(['lead']);

    restart();
    await start();
    expect(membersOf('gp1')).toEqual(['lead']);
    expect((await describeMembership('gp1')).excluded.map((e) => e.agentId)).toEqual(['dev']);

    await addMember('gp1', 'dev');
    expect(membersOf('gp1')).toEqual(['dev', 'lead']);
    expect((await getMembership('gp1')).excluded).toEqual([]);
  });
});

describe('helpers and quick agents', () => {
  it('are never auto-joined', async () => {
    fx.quick.set('quick_abcd', { agentId: 'quick_abcd', name: 'swift-fox', projectPath: PROJ_A.path, startedAt: 1 });
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    expect(membersOf('gp1')).toEqual(['dev', 'lead']);
  });

  it('a helper joins only when added, and leaves when disposed', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await addMember('gp1', 'helper1');
    expect(membersOf('gp1')).toEqual(['dev', 'helper1', 'lead']);
    expect((await describeMembership('gp1')).members.find((m) => m.agentId === 'helper1')).toMatchObject({ kind: 'helper', via: 'explicit' });

    const helper = fx.configs.get(PROJ_A.path)!.find((a) => a.id === 'helper1')!;
    (helper as DurableAgentConfig & { disposedAt?: string }).disposedAt = '2026-02-01T00:00:00.000Z';
    await reconcileMembership();
    expect(membersOf('gp1')).toEqual(['dev', 'lead']);
    expect((await getMembership('gp1')).explicit).toEqual([]);
  });

  it('a quick agent is a member for its run only', async () => {
    fx.quick.set('quick_abcd', { agentId: 'quick_abcd', name: 'swift-fox', projectPath: PROJ_A.path, startedAt: 1 });
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await addMember('gp1', 'quick_abcd');
    expect(membersOf('gp1')).toContain('quick_abcd');

    fx.quick.get('quick_abcd')!.finishedAt = 2;
    await reconcileMembership();
    expect(membersOf('gp1')).not.toContain('quick_abcd');
    expect((await getMembership('gp1')).explicit).toEqual([]);
  });

  it('two quick agents with the same name get different member names and inboxes (#1646)', async () => {
    fx.quick.set('quick_aaaa', { agentId: 'quick_aaaa', name: 'swift-fox', projectPath: PROJ_A.path, startedAt: 1 });
    fx.quick.set('quick_bbbb', { agentId: 'quick_bbbb', name: 'swift-fox', projectPath: PROJ_A.path, startedAt: 1 });
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await addMember('gp1', 'quick_aaaa');
    await addMember('gp1', 'quick_bbbb');
    const names = bindingManager.getAllBindings().filter((b) => b.agentId.startsWith('quick_')).map((b) => b.agentName);
    expect(names).toEqual([quickMemberName('swift-fox', 'quick_aaaa'), quickMemberName('swift-fox', 'quick_bbbb')]);
    expect(new Set(names).size).toBe(2);
  });

  it('a quick entry left in the record by a restart does not come back', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await updateMembership('gp1', (d) => {
      d.autoJoin = true;
      d.explicit.push({ address: 'quick_old', kind: 'quick', addedAt: 'x', runId: 'quick_old:1' });
    });
    await start();
    expect(membersOf('gp1')).not.toContain('quick_old');
  });
});

describe('migration', () => {
  it('keeps every current member, adds none, and offers auto-join once', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_old'));
    // Today's members: wires from a canvas (any source that bound them).
    bindingManager.bind('lead', { targetId: 'gp_old', targetKind: 'group-project', label: 'GP gp_old', agentName: 'lead' });
    bindingManager.bind('helper1', { targetId: 'gp_old', targetKind: 'group-project', label: 'GP gp_old', agentName: 'helper1' });
    await start();

    const record = await getMembership('gp_old');
    expect(record.autoJoin).toBe(false);
    expect(record.autoJoinOffer).toBe('pending');
    expect(record.explicit.map((e) => [e.address, e.kind])).toEqual([['lead', 'durable'], ['helper1', 'helper']]);
    expect(membersOf('gp_old')).toEqual(['helper1', 'lead']);

    const view = await describeMembership('gp_old');
    expect(view.autoJoinOffer?.wouldJoin.map((m) => m.agentId)).toEqual(['dev']);

    await answerAutoJoinOffer('gp_old', true);
    expect(membersOf('gp_old')).toEqual(['dev', 'helper1', 'lead']);
    expect((await getMembership('gp_old')).autoJoinOffer).toBe('accepted');
  });

  it('keeps a customized wire\'s tool switches and instructions across a second restart', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_old'));
    // A canvas wire with its own switches and instructions, bound at startup.
    fx.canvasWires = [{
      agentId: 'lead', targetId: 'gp_old', targetKind: 'group-project', label: 'GP gp_old', agentName: 'lead',
      disabledTools: ['clear_topic', 'wake_agent'], instructions: { post_bulletin: 'Post in #release only' },
    }];
    bindingManager.bind('lead', { targetId: 'gp_old', targetKind: 'group-project', label: 'GP gp_old', agentName: 'lead' });
    bindingManager.setDisabledTools('lead', 'gp_old', ['clear_topic', 'wake_agent']);
    await start();
    const record = await getMembership('gp_old');
    expect(record.disabledTools?.lead).toEqual(['clear_topic', 'wake_agent']);
    expect(record.instructions?.lead).toEqual({ post_bulletin: 'Post in #release only' });

    // Second restart: the canvas no longer holds the wire; the record does.
    restart();
    await start();
    const binding = bindingManager.getBindingsForAgent('lead').find((b) => b.targetId === 'gp_old');
    expect(binding?.disabledTools).toEqual(['clear_topic', 'wake_agent']);
    expect(binding?.instructions).toEqual({ post_bulletin: 'Post in #release only' });
  });

  it('includes members whose wire is only in a Canvas store, not bound', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_old'));
    fx.canvasWires = [{ agentId: 'dev', targetId: 'gp_old', targetKind: 'group-project', label: 'GP gp_old', agentName: 'dev' }];
    await start();
    expect((await getMembership('gp_old')).explicit.map((e) => e.address)).toEqual(['dev']);
  });

  it('leaves a legacy group project on its wires while a Canvas store cannot be read', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_old'));
    fx.canvasUnreadable = true;
    registerPersistedBindingSource(membershipBindingSource);
    await rebuildPersistedBindings();
    await vi.waitFor(async () => expect((await describeMembership('gp_old')).deferred).toContain('the folder of project “Beta” is missing'));
    expect((await describeMembership('gp_old')).managed).toBe(false);

    // Repaired: the next rebuild migrates.
    fx.canvasUnreadable = false;
  fx.linkGroups = []; fx.satellites = []; fx.linkChanged = null; fx.snapshotChanged = null;
    await rebuildPersistedBindings();
    await vi.waitFor(async () => expect((await describeMembership('gp_old')).managed).toBe(true));
  });

  it('dismissing the offer adds no one', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_old'));
    await start();
    await answerAutoJoinOffer('gp_old', false);
    expect(membersOf('gp_old')).toEqual([]);
    expect((await describeMembership('gp_old')).autoJoinOffer?.state).toBe('dismissed');
  });
});

describe('listing record-held group projects for an inspection', () => {
  it('reads the saved files and changes none, where the ordinary list migrates and finishes deletes', async () => {
    const saved = (file: string, value: unknown) => fsp.mkdir(path.dirname(file), { recursive: true }).then(() => fsp.writeFile(file, JSON.stringify(value)));
    await saved(registryPath(), [legacyGp('gp_record', { metadata: { pollingEnabled: true } }), legacyGp('gp_wires'), legacyGp('gp_deleted')]);
    await saved(tombstonesPath(), [{ groupProjectId: 'gp_deleted', state: 'deleted', deletedAt: '2026-01-01T00:00:00.000Z', host: {} }]);
    await saved(membershipPath('gp_record'), { version: 1, autoJoin: true, explicit: [], excluded: [] });
    await saved(membershipPath('gp_deleted'), { version: 1, autoJoin: true, explicit: [], excluded: [] });
    const files = async () => Promise.all((await fsp.readdir(fx.home, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
      .map((f) => path.join(f.parentPath, f.name)).sort().map(async (f) => [f, await fsp.readFile(f, 'utf-8')]));
    const before = await files(), list = vi.spyOn(groupProjectHost, 'list'), membership = vi.spyOn(groupProjectHost, 'getMembership');

    expect(await managedGroupProjectIds({ inspect: true })).toEqual(new Set(['gp_record']));

    expect(list).not.toHaveBeenCalled(); expect(membership).not.toHaveBeenCalled();
    expect(groupProjectRegistry.getSync('gp_record')).toBeNull();
    expect(await files()).toEqual(before);
  });
});

describe('waiting for pending membership writes (#5398)', () => {
  const held = () => {
    let release!: () => void;
    let fail!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    return { promise, release, fail };
  };
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Watch membership; `change` is a project change, which only arms the 250 ms reconcile timer. */
  const watching = () => {
    let change!: () => void;
    vi.mocked(projectStore.onProjectsChanged).mockImplementationOnce((listener) => { change = listener as () => void; return () => undefined; });
    const stop = watchGroupProjectMembership();
    return { change, stop };
  };

  beforeEach(async () => {
    groupProjectRegistry._setForTesting(gp('gp_idle'));
    await updateMembership('gp_idle', (d) => { d.membershipPolicy = 'project-3546'; d.autoJoin = true; });
    await membershipBindingSource.collect();
  });

  it('resolves only after the migration\'s host state write settles', async () => {
    const internals = groupProjectHost as unknown as { reserveSeq: (...args: unknown[]) => Promise<number> };
    const original = internals.reserveSeq.bind(internals);
    const gate = held();
    const seq = async (): Promise<number> => JSON.parse(await fsp.readFile(hostStatePath('gp_idle'), 'utf-8')).seq;
    const before = await seq();
    const reserve = vi.spyOn(internals, 'reserveSeq').mockImplementation(async (...args) => { await gate.promise; return original(...args); });
    membershipBindingSource.afterRebuild!(true);
    await vi.waitFor(() => expect(reserve).toHaveBeenCalled());
    let idle = false;
    const waiting = _whenMembershipIdleForTesting().then(() => { idle = true; });
    await turn();
    expect(idle).toBe(false);
    expect(await seq()).toBe(before);
    gate.release();
    await waiting;
    expect(await seq()).toBeGreaterThan(before);
  });

  it('also waits for a retry started while it was waiting', async () => {
    const list = groupProjectHost.list.bind(groupProjectHost);
    const gates = [held(), held()];
    let calls = 0;
    vi.spyOn(groupProjectHost, 'list').mockImplementation(async () => { await gates[calls++]?.promise; return list(); });
    vi.mocked(appLog).mockClear();
    membershipBindingSource.afterRebuild!(true);
    await vi.waitFor(() => expect(calls).toBe(1));
    let idle = false;
    const waiting = _whenMembershipIdleForTesting().then(() => { idle = true; });
    _setMembershipBaselineForTesting(new Map(), false);
    membershipBindingSource.afterRebuild!(true);
    await vi.waitFor(() => expect(calls).toBe(2));
    gates[0].fail(new Error('first run fails'));
    await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith('core:group-project', 'warn', expect.stringContaining('migration deferred'), expect.anything()));
    await turn();
    expect(idle).toBe(false);
    gates[1].release();
    await waiting;
    expect(idle).toBe(true);
  });

  it('waits for a failed run that is still reporting, not only for its retry', async () => {
    const reporting = held();
    fx.canvasRead = reporting.promise;
    vi.spyOn(groupProjectHost, 'list').mockRejectedValueOnce(new Error('first run')).mockRejectedValueOnce(new Error('retry'));
    vi.mocked(appLog).mockClear();
    const reported = () => vi.mocked(appLog).mock.calls.filter(([, , message]) => message.includes('migration deferred')).length;
    membershipBindingSource.afterRebuild!(true);
    // The first run has failed and its handler is reading the Canvas stores.
    await vi.waitFor(() => expect(fx.canvasRead).toBeNull());
    membershipBindingSource.afterRebuild!(true);
    let idle = false;
    const waiting = _whenMembershipIdleForTesting().then(() => { idle = true; });
    await vi.waitFor(() => expect(reported()).toBe(1));
    await turn();
    expect(idle).toBe(false);
    reporting.release();
    await waiting;
    expect(reported()).toBe(2);
  });

  it('waits for the write of a reconcile the watch timer started', async () => {
    const internals = groupProjectHost as unknown as { reserveSeq: (...args: unknown[]) => Promise<number> };
    const original = internals.reserveSeq.bind(internals);
    const gate = held();
    const seq = async (): Promise<number> => JSON.parse(await fsp.readFile(hostStatePath('gp_idle'), 'utf-8')).seq;
    const before = await seq();
    const reserve = vi.spyOn(internals, 'reserveSeq').mockImplementation(async (...args) => { await gate.promise; return original(...args); });
    const watch = watching();
    try {
      watch.change();
      await vi.waitFor(() => expect(reserve).toHaveBeenCalled(), { timeout: 2000 });
      let idle = false;
      const waiting = _whenMembershipIdleForTesting().then(() => { idle = true; });
      await turn();
      expect(idle).toBe(false);
      expect(await seq()).toBe(before);
      gate.release();
      await waiting;
      expect(await seq()).toBeGreaterThan(before);
    } finally { watch.stop(); }
  });

  it('also waits for a watch reconcile started while it was waiting', async () => {
    const list = groupProjectHost.list.bind(groupProjectHost);
    const gates = [held(), held()];
    let calls = 0;
    vi.spyOn(groupProjectHost, 'list').mockImplementation(async () => { await gates[calls++]?.promise; return list(); });
    vi.mocked(appLog).mockClear();
    membershipBindingSource.afterRebuild!(true);
    await vi.waitFor(() => expect(calls).toBe(1));
    let idle = false;
    const waiting = _whenMembershipIdleForTesting().then(() => { idle = true; });
    const watch = watching();
    try {
      watch.change();
      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 2000 });
      gates[0].fail(new Error('migration ends first'));
      await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith('core:group-project', 'warn', expect.stringContaining('migration deferred'), expect.anything()));
      await turn();
      expect(idle).toBe(false);
      gates[1].release();
      await waiting;
    } finally { watch.stop(); }
  });
});

describe('exclusions and preview', () => {
  it('records an exclusion even when the agent\'s project cannot be read', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    vi.mocked(listDurableChecked).mockRejectedValueOnce(new Error('agents.json unreadable'));
    await excludeMember('gp1', 'dev');
    expect((await getMembership('gp1')).excluded.map((e) => e.address)).toEqual(['dev']);
  });

  it('previews who would auto-join a scope, and which projects could not be read', async () => {
    fx.configs.delete(PROJ_B.path);
    vi.mocked(listDurableChecked).mockImplementation(async (p: string) => {
      if (p === PROJ_B.path) throw new Error('unreadable');
      return listed(p);
    });
    const app = await previewAutoJoin({ level: 'app', reach: 'local' });
    expect(app.wouldJoin).toEqual([]);
    expect(app.unreadableProjects).toEqual([]);
    const project = await previewAutoJoin({ level: 'project', projectId: PROJ_A.id, reach: 'local' });
    expect(project.unreadableProjects).toEqual([]);
    // Shape-checked like creation: unknown levels and unregistered projects are refused.
    await expect(previewAutoJoin({ level: 'galaxy', reach: 'local' })).rejects.toThrow(/project or app/);
    await expect(previewAutoJoin({ level: 'project', projectId: 'nope', reach: 'local' })).rejects.toThrow(/registered project/);
    vi.mocked(listDurableChecked).mockImplementation(async (p: string) => listed(p));
  });
});

describe('lead and admin end with membership (#3360)', () => {
  afterEach(() => _resetLifecycleForTesting());

  // The role cache changes before the grant write finishes. The lifecycle also
  // posts a separate leave bulletin. Both must settle before we remove the files.
  async function removeDev(change: () => Promise<unknown>): Promise<void> {
    const revoke = vi.spyOn(await import('./group-project-roles'), 'revokeGroupProjectRoles');
    const post = vi.spyOn(groupProjectHost, 'post');
    await change();
    await vi.waitFor(() => {
      const grant = revoke.mock.calls.findIndex(([id, agent]) => id === 'gp1' && agent === 'dev');
      const leave = post.mock.calls.findIndex(([id, sender, topic, body]) =>
        id === 'gp1' && sender === 'system' && topic === 'system' && body.includes('left project'));
      expect(revoke.mock.settledResults[grant]).toEqual({ type: 'fulfilled', value: true });
      expect(post.mock.settledResults[leave]?.type).toBe('fulfilled');
    });
  }

  it('an excluded lead loses lead and admin, and doesn\'t get them back by rejoining', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    // The lifecycle sees the members join at startup, then dev leave.
    initGroupProjectLifecycle();
    await start();
    await setGroupProjectRole('gp1', 'dev', 'lead', 'allow');
    await setGroupProjectRole('gp1', 'dev', 'admin', 'ask');

    await removeDev(() => excludeMember('gp1', 'dev'));
    expect([roleModeOf('dev', 'gp1', 'lead'), roleModeOf('dev', 'gp1', 'admin')]).toEqual(['off', 'off']);

    await addMember('gp1', 'dev');
    expect(membersOf('gp1')).toContain('dev');
    expect(roleModeOf('dev', 'gp1', 'lead')).toBe('off');
  });

  it('a lead that leaves scope loses its roles; one that stays keeps them', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    initGroupProjectLifecycle();
    await start();
    await setGroupProjectRole('gp1', 'dev', 'lead', 'allow');
    await setGroupProjectRole('gp1', 'lead', 'lead', 'allow');

    fx.configs.set(PROJ_A.path, fx.configs.get(PROJ_A.path)!.filter((a) => a.id !== 'dev'));
    await removeDev(() => reconcileMembership());
    expect(roleModeOf('dev', 'gp1', 'lead')).toBe('off');
    expect(roleModeOf('lead', 'gp1', 'lead')).toBe('allow');
  });
});

describe('a copy of a group project hosted on another machine (#3363)', () => {
  const SELF = 'aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa';
  const HOST = 'bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb';
  const shared = { scope: { level: 'app', reach: 'network' } } as Partial<GroupProject>;
  const remote = (id: string) => gp(id, { createdAt: '2025-01-01T00:00:00.000Z', host: { machine: HOST }, ...shared } as Partial<GroupProject>);

  /** A copy as a sync leaves it: the host's membership record, under a record whose host is the other computer. */
  async function seedCopy(id: string, fill: (d: Parameters<Parameters<typeof updateMembership>[1]>[0]) => void): Promise<void> {
    groupProjectRegistry._setForTesting(gp(id, { createdAt: '2025-01-01T00:00:00.000Z', ...shared }));
    await updateMembership(id, fill);
    groupProjectRegistry._setForTesting(remote(id));
  }

  it('binds only this machine\'s agents the record lists, and never auto-joins or tidies from here', async () => {
    // The host's record: its own agents (bare ids), one of this machine's, and one gone from here.
    await seedCopy('gp_remote', (d) => {
      d.autoJoin = true;
      d.explicit.push(
        { address: 'lead', kind: 'durable', addedAt: 'x' },
        { address: `dev@${SELF}`, kind: 'durable', addedAt: 'x' },
        { address: `ghost@${SELF}`, kind: 'helper', addedAt: 'x' },
      );
    });
    vi.spyOn(groupProjectHost, 'selfMachine').mockReturnValue(SELF);
    const admission = vi.spyOn(groupProjectHost, 'ensureMemberAdmissions');
    const commit = vi.spyOn(groupProjectHost as unknown as { commit: (...args: unknown[]) => unknown }, 'commit');
    await start();
    await groupProjectHost.ensureMemberAdmissions('gp_remote', [{ name: 'dev', address: `dev@${SELF}` }]);
    expect(admission).toHaveBeenCalledTimes(1); // direct probe only: reconcile never admits a replica
    expect(commit).not.toHaveBeenCalled();
    expect(await groupProjectHost.readTopic('gp_remote', 'system')).toEqual([]);
    // 'lead' here is a different agent from the host's 'lead': not bound; this machine's dev is.
    expect(membersOf('gp_remote')).toEqual(['dev']);
    // Nothing removed because this machine doesn't know 'ghost', and no auto-join from local agents.
    expect((await groupProjectHost.getMembership('gp_remote')).explicit.map((e) => e.address)).toEqual(['lead', `dev@${SELF}`, `ghost@${SELF}`]);
    vi.restoreAllMocks();
  });

  it('keys a member\'s own entries by its host-relative address (#3516)', async () => {
    vi.spyOn(groupProjectHost, 'selfMachine').mockReturnValue(SELF);
    // On a copy this machine's agents are `id@<self>`.
    expect(memberPolicyKey(remote('gp_remote'), 'dev')).toBe(`dev@${SELF}`);
    expect(memberPolicyKey(remote('gp_remote'), `dev@${SELF}`)).toBe(`dev@${SELF}`);
    // On the host its own agents are bare ids, however they are named.
    expect(memberPolicyKey(gp('gp_here', shared), 'dev')).toBe('dev');
    expect(memberPolicyKey(gp('gp_here', shared), `dev@${SELF}`)).toBe('dev');
    vi.restoreAllMocks();
  });

  it('sends an addition from here to the host with this machine\'s address', async () => {
    await seedCopy('gp_remote', (d) => { d.autoJoin = true; });
    vi.spyOn(groupProjectHost, 'selfMachine').mockReturnValue(SELF);
    const sent: unknown[] = [];
    groupProjectHost.setNetworkLink({
      connected: () => true, isMember: () => true, machineName: () => 'Desk',
      sync: async () => ({ v: 1, projects: [], unchanged: ['gp_remote'], tombstones: [] }),
      memberToolsSupport: async () => true,
      sendWrites: async (_machine, writes) => {
        sent.push(...writes);
        return { v: 1, results: writes.map((w) => ({ id: w.id, status: 'applied' as const, seq: 2 })) };
      },
    });
    await start();
    await addMember('gp_remote', 'dev');
    expect(sent).toEqual([expect.objectContaining({
      groupProjectId: 'gp_remote',
      write: { op: 'membership', patch: expect.objectContaining({ addExplicit: [expect.objectContaining({ address: `dev@${SELF}`, kind: 'durable' })] }) },
    })]);
    vi.restoreAllMocks();
  });
});

describe('bindings follow the record', () => {
  it('after a restart the bindings are exactly the record\'s members', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await addMember('gp1', 'helper1');
    await excludeMember('gp1', 'lead');
    const before = membersOf('gp1');

    restart();
    await start();
    expect(membersOf('gp1')).toEqual(before);
    expect(before).toEqual(['dev', 'helper1']);
  });

  it('canvas cleanup keeps a member\'s binding: the record holds it', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    expect(keepHeldBinding('lead', 'gp1')).toBe(true);
  });

  it('a member\'s tool switches survive a restart (#2084)', async () => {
    groupProjectRegistry._setForTesting(gp('gp1', { metadata: { defaultDisabledTools: ['clear_topic'] } }));
    await start();
    expect(bindingManager.getBindingsForAgent('dev').find((b) => b.targetId === 'gp1')?.disabledTools).toEqual(['clear_topic']);

    // "Apply to all" saves each member's list.
    await recordMemberDisabledTools('gp1', 'dev', ['wake_agent']);
    await recordMemberDisabledTools('gp1', 'lead', ['wake_agent']);
    restart();
    await start();
    expect(bindingManager.getBindingsForAgent('dev').find((b) => b.targetId === 'gp1')?.disabledTools).toEqual(['wake_agent']);
    expect(await savedMemberDisabledTools('gp1', 'lead')).toEqual(['wake_agent']);
  });

  it('a user-removed pair comes back only when added again', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    bindingManager.unbind('dev', 'gp1');
    markBindingRemovedByUser('dev', 'gp1');
    await excludeMember('gp1', 'dev');
    expect(membersOf('gp1')).toEqual(['lead']);
    await addMember('gp1', 'dev');
    expect(membersOf('gp1')).toEqual(['dev', 'lead']);
  });

  it('releasing a deleted group project\'s bindings needs no store access (#3364)', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    releaseMembershipBindings('gp1');
    expect(membersOf('gp1')).toEqual([]);
  });

  it('a host delete releases the members', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    const stop = watchGroupProjectMembership();
    await groupProjectHost.delete('gp1');
    expect(membersOf('gp1')).toEqual([]);
    stop();
  });

  it('answers the host\'s member resolver with the record\'s members', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    const stop = watchGroupProjectMembership();
    await excludeMember('gp1', 'dev');
    expect(await groupProjectHost.resolveMembers('gp1')).toEqual([{ address: 'lead', name: 'lead', projectId: PROJ_A.id }]);
    stop();
  });
});

describe('scope decides explicit adds (#3355)', () => {
  it('refuses to add an agent from another project, for a person or an agent, and keeps a scope exclusion', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await expect(addMember('gp1', 'other')).rejects.toMatchObject({ code: 'out_of_scope', message: expect.stringContaining('Widen the scope') });
    expect(membersOf('gp1')).toEqual(['dev', 'lead']);
    await updateMembership('gp1', (m) => { m.excluded.push({ address: 'other', excludedAt: '2026-11-13T00:00:00.000Z', reason: 'scope' }); });
    await expect(addMember('gp1', 'other')).rejects.toMatchObject({ code: 'out_of_scope' });
    expect((await getMembership('gp1')).excluded.map((e) => e.address)).toEqual(['other']);
  });

  it('refuses a quick agent whose project is outside, and admits one inside', async () => {
    fx.quick.set('quick_b', { agentId: 'quick_b', name: 'far-fox', projectPath: PROJ_B.path, startedAt: 1 });
    fx.quick.set('quick_a', { agentId: 'quick_a', name: 'near-fox', projectPath: PROJ_A.path, startedAt: 1 });
    groupProjectRegistry._setForTesting(gp('gp1'));
    await start();
    await expect(addMember('gp1', 'quick_b')).rejects.toMatchObject({ code: 'out_of_scope' });
    await addMember('gp1', 'quick_a');
    expect(membersOf('gp1')).toContain('quick_a');
  });
});



describe('project membership controls (#3546)', () => {
  it('defaults project groups on, respects off at creation, and keeps creation exclusions', async () => {
    const on = await groupProjectHost.create('On', { projectId: PROJ_A.id });
    const off = await groupProjectHost.create('Off', { projectId: PROJ_A.id, membership: { autoJoin: false, includeLinkedComputers: false } });
    const excluded = await groupProjectHost.create('Excluded', { projectId: PROJ_A.id, membership: { autoJoin: true, includeLinkedComputers: false, excluded: ['dev'] } });
    await start();
    expect(membersOf(on.id)).toEqual(['dev', 'lead']);
    expect(membersOf(off.id)).toEqual([]);
    expect(membersOf(excluded.id)).toEqual(['lead']);
    fx.configs.get(PROJ_A.path)!.push(agent('later'));
    await reconcileMembership();
    expect(membersOf(on.id)).toContain('later');
    expect(membersOf(off.id)).toEqual([]);
    expect(membersOf(excluded.id)).toEqual(['later', 'lead']);
  });

  it('turning off keeps auto members explicit, never revives exclusions, and turning on includes later agents', async () => {
    groupProjectRegistry._setForTesting(gp('gp_controls'));
    await start();
    await excludeMember('gp_controls', 'dev');
    await setAutomaticMembership('gp_controls', { autoJoin: false, includeLinkedComputers: false });
    expect((await getMembership('gp_controls')).explicit).toEqual([expect.objectContaining({ address: 'lead', kind: 'durable' })]);
    expect(membersOf('gp_controls')).toEqual(['lead']);
    fx.configs.get(PROJ_A.path)!.push(agent('later'), agent('helperLater', { parentAgentId: 'lead' }));
    await reconcileMembership();
    expect(membersOf('gp_controls')).toEqual(['lead']);
    await setAutomaticMembership('gp_controls', { autoJoin: true, includeLinkedComputers: false });
    expect(membersOf('gp_controls')).toEqual(['later', 'lead']);
    expect((await getMembership('gp_controls')).excluded.map((e) => e.address)).toEqual(['dev']);
  });

  it('refuses to turn off while the scoped inventory is unreadable, even before bindings are restored', async () => {
    const group = await groupProjectHost.create('Unreadable', { projectId: PROJ_A.id });
    vi.mocked(listDurableChecked).mockImplementationOnce(async () => { throw new Error('unreadable'); });
    await expect(setAutomaticMembership(group.id, { autoJoin: false, includeLinkedComputers: false })).rejects.toThrow(/could not be checked/);
    expect((await getMembership(group.id)).autoJoin).toBe(true);
  });

  it('turning on a migrated project group also answers its pending offer and keeps exclusions', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_old_controls'));
    await start();
    await excludeMember('gp_old_controls', 'lead');
    await setAutomaticMembership('gp_old_controls', { autoJoin: true, includeLinkedComputers: false });
    expect((await getMembership('gp_old_controls')).autoJoinOffer).toBe('accepted');
    expect(membersOf('gp_old_controls')).toEqual(['dev']);
    expect((await getMembership('gp_old_controls')).excluded.map((entry) => entry.address)).toEqual(['lead']);
  });

  it('leaves an existing app auto-join policy and existing explicit membership unchanged across restart', async () => {
    groupProjectRegistry._setForTesting(legacyGp('gp_existing', { scope: { level: 'app', reach: 'local' } }));
    await updateMembership('gp_existing', (m) => { m.autoJoin = true; m.explicit.push({ address: 'helper1', kind: 'helper', addedAt: 'old' }); });
    const before = await getMembership('gp_existing');
    await start();
    expect(membersOf('gp_existing')).toEqual(['dev', 'helper1', 'lead', 'other']);
    restart(); await start();
    expect(await getMembership('gp_existing')).toEqual(before);
    fx.configs.get(PROJ_B.path)!.push(agent('new-in-old-policy'));
    await reconcileMembership();
    expect(membersOf('gp_existing')).toContain('new-in-old-policy');
  });

  it('rejects automatic membership changes on an app group and on a replica', async () => {
    groupProjectRegistry._setForTesting(gp('gp_app', { scope: { level: 'app', reach: 'local' } }));
    await expect(setAutomaticMembership('gp_app', { autoJoin: true, includeLinkedComputers: true })).rejects.toThrow(/project group/);
    groupProjectRegistry._setForTesting(gp('gp_copy', { host: { machine: REMOTE } }));
    const before = await getMembership('gp_copy');
    await expect(setAutomaticMembership('gp_copy', { autoJoin: true, includeLinkedComputers: true })).rejects.toThrow(/Only the computer that holds this group project/);
    await expect(confirmUnlinkedMembers('gp_copy', [])).rejects.toThrow(/Only the computer that holds this group project/);
    expect(await getMembership('gp_copy')).toEqual(before);
  });
});

const SELF = 'aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa';
const REMOTE = 'bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb';
const remoteAddress = (id: string) => `${id}@${REMOTE}`;
function remoteSnapshot(agents = [agent('remote'), agent('remote-helper', { parentAgentId: 'remote' })]) {
  return { projects: [{ id: 'remote_project', name: 'Remote Alpha', repositoryKey: 'same-repository' }],
    agents: { remote_project: agents }, quickAgents: { remote_project: [{ id: 'remote-quick', name: 'Quick' }] } };
}
async function linkedGroup() {
  vi.spyOn(groupProjectHost, 'selfMachine').mockReturnValue(SELF);
  vi.spyOn(groupProjectHost, 'isNetworkMember').mockReturnValue(true);
  vi.spyOn(groupProjectHost, 'scopeOptions').mockReturnValue({ network: { available: true } });
  fx.satellites = [{ fingerprint: REMOTE, alias: 'Laptop', state: 'connected', snapshot: remoteSnapshot() }];
  groupProjectRegistry._setForTesting(gp('gp_linked', { host: { machine: SELF }, scope: { level: 'project', projectId: PROJ_A.id, reach: 'network' } }));
  await updateMembership('gp_linked', (m) => { m.membershipPolicy = 'project-3546'; m.autoJoin = true; m.includeLinkedComputers = true; });
  await start();
}
function linkCopy() { fx.linkGroups = [[{ machine: SELF, projectId: PROJ_A.id }, { machine: REMOTE, projectId: 'remote_project' }]]; }

describe('excluded remote member labels (#3725)', () => {
  const address = remoteAddress('durable_historical');
  const excludedAt = '2026-12-01T00:00:00.000Z';

  async function historical(extra: Record<string, unknown> = {}) {
    await linkedGroup();
    linkCopy();
    await updateMembership('gp_linked', (draft) => {
      draft.excluded.push({ address, excludedAt, ...extra });
    });
  }

  it('resolves nameless historical exclusions from verified linked inventory and restores their exact address', async () => {
    await historical();
    fx.satellites[0].snapshot = remoteSnapshot([agent('durable_historical', { name: 'Builder' })]);
    expect((await describeMembership('gp_linked')).excluded).toEqual([
      { agentId: address, name: 'Builder (Laptop)', excludedAt },
    ]);
    await addMember('gp_linked', address);
    expect((await getMembership('gp_linked')).excluded).toEqual([]);
    expect((await getMembership('gp_linked')).explicit).toContainEqual(expect.objectContaining({ address, name: 'Builder' }));
  });

  it('saves the live name and computer when excluding, even if the explicit name is stale', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    fx.satellites[0].snapshot = remoteSnapshot([agent('remote', { name: 'Renamed Builder' })]);
    await excludeMember('gp_linked', remoteAddress('remote'));
    expect((await getMembership('gp_linked')).excluded).toContainEqual(expect.objectContaining({
      address: remoteAddress('remote'), name: 'Renamed Builder', computerName: 'Laptop',
    }));
    fx.satellites = [];
    restart();
    expect((await describeMembership('gp_linked')).excluded).toContainEqual(expect.objectContaining({
      agentId: remoteAddress('remote'), name: 'Renamed Builder (Laptop)',
    }));
  });

  it.each(['name', 'savedName'])('uses a saved %s while the remote computer is offline', async (field) => {
    await historical({ [field]: 'Saved Builder', computerName: 'Old Laptop' });
    fx.satellites[0].state = 'disconnected';
    fx.satellites[0].snapshot = remoteSnapshot([agent('durable_historical', { name: 'Unverified Builder' })]);
    expect((await describeMembership('gp_linked')).excluded).toEqual([
      { agentId: address, name: 'Saved Builder (Laptop)', excludedAt },
    ]);
  });

  it('shows an explicit unavailable label with a snapshot computer name for an offline nameless exclusion', async () => {
    await historical({ name: address });
    fx.satellites[0].state = 'disconnected';
    fx.satellites[0].alias = '';
    fx.satellites[0].snapshot = { ...remoteSnapshot([agent('durable_historical', { name: 'Unverified Builder' })]), machine: { name: 'Travel Mac' } };
    expect((await describeMembership('gp_linked')).excluded).toEqual([
      { agentId: address, name: 'Unavailable agent (Travel Mac)', excludedAt },
    ]);
    fx.satellites = [];
    expect((await describeMembership('gp_linked')).excluded[0].name).toBe('Unavailable agent (Unknown computer)');
    expect((await getMembership('gp_linked')).excluded[0].address).toBe(address);
  });

  it('uses a known paired peer alias even without a satellite snapshot', async () => {
    await historical();
    fx.satellites = [];
    vi.spyOn(annexPeers, 'peekPeerAlias').mockImplementation((machine) => machine === REMOTE ? 'Paired Mac' : undefined);
    expect((await describeMembership('gp_linked')).excluded[0].name).toBe('Unavailable agent (Paired Mac)');
  });

  it('does not trust a connected but incomplete inventory for a historical name', async () => {
    await historical();
    fx.satellites[0].snapshotUnavailable = true;
    fx.satellites[0].snapshot = remoteSnapshot([agent('durable_historical', { name: 'Unverified Builder' })]);
    expect((await describeMembership('gp_linked')).excluded[0].name).toBe('Unavailable agent (Laptop)');
  });

  it('disambiguates the same name locally and on two computers and restores only the selected address', async () => {
    await historical();
    const otherMachine = 'cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc';
    const otherAddress = `durable_historical@${otherMachine}`;
    fx.satellites[0].snapshot = remoteSnapshot([agent('durable_historical', { name: 'Builder' })]);
    fx.satellites.push({ fingerprint: otherMachine, alias: 'Desktop', state: 'connected', snapshot: fx.satellites[0].snapshot });
    fx.linkGroups[0].push({ machine: otherMachine, projectId: 'remote_project' });
    fx.configs.get(PROJ_A.path)!.push(agent('durable_historical', { name: 'Builder' }));
    await updateMembership('gp_linked', (draft) => {
      draft.excluded.push({ address: otherAddress, excludedAt }, { address: 'durable_historical', excludedAt });
    });
    expect((await describeMembership('gp_linked')).excluded.map((entry) => entry.name)).toEqual(['Builder (Laptop)', 'Builder (Desktop)', 'Builder']);
    await addMember('gp_linked', otherAddress);
    expect((await getMembership('gp_linked')).excluded.map((entry) => entry.address)).toEqual([address, 'durable_historical']);
  });

  it('preserves legitimate durable_-prefixed names while rejecting padded addresses and generated durable ids', async () => {
    const namedAddress = remoteAddress('durable_builder');
    const genAddress = remoteAddress('durable_1700000000000_ab12cd');
    await linkedGroup();
    linkCopy();
    fx.satellites[0].state = 'disconnected';
    await updateMembership('gp_linked', (draft) => {
      draft.excluded.push(
        { address: namedAddress, name: 'durable_builder', excludedAt },
        { address: genAddress, savedName: `  ${genAddress}  `, name: '  durable_1700000000000_ab12cd  ', excludedAt },
        { address: remoteAddress('other'), name: 'durable_1700000000001_zz99', excludedAt },
      );
    });
    expect((await describeMembership('gp_linked')).excluded.map((entry) => entry.name)).toEqual([
      'durable_builder (Laptop)',
      'Unavailable agent (Laptop)',
      'Unavailable agent (Laptop)',
    ]);
  });
});

describe('linked automatic membership (#3546)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('repository equality alone never joins; an explicit link adds existing and future durable agents only', async () => {
    await linkedGroup();
    expect((await describeMembership('gp_linked')).members.map((m) => m.agentId)).toEqual(expect.not.arrayContaining([remoteAddress('remote')]));
    linkCopy(); await reconcileMembership();
    expect((await describeMembership('gp_linked')).members.map((m) => m.agentId).sort()).toEqual(['dev', 'lead', remoteAddress('remote')].sort());
    // Host bindings always remain local; the remote computer binds only the host's saved entries.
    expect(membersOf('gp_linked')).toEqual(['dev', 'lead']);
    fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('later'), agent('helper', { parentAgentId: 'remote' }),
      Object.assign(agent('quick-in-durables'), { kind: 'quick' }), Object.assign(agent('helper-kind'), { kind: 'helper' })]);
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit.map((e) => e.address).sort()).toEqual([remoteAddress('later'), remoteAddress('remote')].sort());
  });

  it('previews coverage from the same read the directory shows, and keeps it out of the member list (#3549)', async () => {
    await linkedGroup();
    const scope = { level: 'project', projectId: PROJ_A.id, reach: 'network' } as const;
    const coverageOf = async () => (await listCoverage('gp_linked'))[0];
    // A repository match with no link: neither covered nor joined.
    expect((await previewAutoJoin(scope)).coverage.copies.map((c) => c.projectId)).toEqual([PROJ_A.id]);
    linkCopy(); await reconcileMembership();
    const service = await coverageOf();
    const preview = (await previewAutoJoin(scope)).coverage;
    expect(service.copies.map((c) => `${c.machine}/${c.projectId}`)).toEqual([`${SELF}/${PROJ_A.id}`, `${REMOTE}/remote_project`]);
    expect({ ...preview, groupProjectId: service.groupProjectId }).toEqual(service);
    // The agents the preview adds come from exactly the copies it says it covers.
    expect((await previewAutoJoin(scope)).wouldJoin.filter((m) => m.agentId.includes('@')).map((m) => m.projectId)).toEqual(['remote_project']);
    fx.satellites[0].state = 'disconnected';
    expect((await coverageOf()).copies.find((c) => c.machine === REMOTE)?.state).toBe('unknown');
    expect((await previewAutoJoin(scope)).unreadableProjects.map((p) => p.projectId)).toContain(`${REMOTE}/remote_project`);
  });

  it('previews verified linked agents, and keeps cached agents separate with an offline reason (#3661)', async () => {
    await linkedGroup(); linkCopy();
    const scope = { level: 'project', projectId: PROJ_A.id, reach: 'network' } as const;
    const online = await previewAutoJoin(scope);
    expect(online.wouldJoin.find((m) => m.agentId === remoteAddress('remote'))).toMatchObject({ projectName: 'Remote Alpha on Laptop' });
    expect(online.wouldJoin.find((m) => m.agentId === 'lead')).toMatchObject({ projectName: 'Alpha on this computer' });
    fx.satellites[0].state = 'disconnected';
    const offline = await previewAutoJoin(scope);
    expect(offline.wouldJoin.map((m) => m.agentId)).not.toContain(remoteAddress('remote'));
    expect(offline.lastSeen).toEqual([expect.objectContaining({ agentId: remoteAddress('remote'), machineName: 'Laptop' })]);
    expect(offline.unreadableProjects).toEqual([expect.objectContaining({ name: 'Remote Alpha on Laptop', reason: 'Laptop is offline.' })]);
    fx.satellites[0].state = 'connected';
    const reconnected = await previewAutoJoin(scope);
    expect(reconnected.lastSeen).toEqual([]);
    expect(reconnected.wouldJoin.map((m) => m.agentId)).toContain(remoteAddress('remote'));
  });

  it('uses plain fallback names and explains unsynced and oversized inventories (#3661)', async () => {
    await linkedGroup(); linkCopy();
    const scope = { level: 'project', projectId: PROJ_A.id, reach: 'network' } as const;
    fx.satellites[0].snapshot = null;
    expect((await previewAutoJoin(scope)).unreadableProjects).toEqual([expect.objectContaining({ name: 'Linked project on Laptop', reason: 'The project and agent list has not synced yet.' })]);
    fx.satellites[0].snapshot = { ...remoteSnapshot(), snapshotTruncated: { omitted: ['agents'] } };
    expect((await previewAutoJoin(scope)).unreadableProjects[0].reason).toBe('The project or agent list is too long to sync completely.');
    fx.linkGroups = [];
    expect((await previewAutoJoin(scope)).wouldJoin.find((m) => m.agentId === 'lead')?.projectName).toBe('Alpha');
  });

  it('does not compute coverage when listing members: the hub lists every group', async () => {
    await linkedGroup(); linkCopy();
    const describe = vi.spyOn(coverageService, 'describeCoverage');
    const list = vi.spyOn(coverageService, 'listCoverage');
    const view = await describeMembership('gp_linked');
    expect(view).not.toHaveProperty('coverage');
    expect(describe).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('never auto-joins a remote inventory row with an unknown kind', async () => {
    await linkedGroup(); linkCopy();
    fx.satellites[0].snapshot = remoteSnapshot([Object.assign(agent('unknown-kind'), { kind: 'future-agent-kind' })]);
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit).toEqual([]);
    expect((await previewAutoJoin({ level: 'project', projectId: PROJ_A.id, reach: 'network' })).wouldJoin.map((m) => m.agentId)).not.toContain(remoteAddress('unknown-kind'));
  });

  it('reviews remote members with missing or unlinked project IDs as leaving a policy scope', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    await updateMembership('gp_linked', (m) => {
      m.explicit.push({ address: remoteAddress('missing-project'), name: 'Missing project', kind: 'durable', addedAt: 'x' });
      m.explicit.push({ address: remoteAddress('unlinked-project'), name: 'Unlinked project', projectId: 'other-copy', kind: 'durable', addedAt: 'x' });
    });
    const stop = watchGroupProjectMembership();
    try {
      const next = { level: 'project' as const, projectId: PROJ_B.id, reach: 'network' as const };
      fx.linkGroups = [[{ machine: SELF, projectId: PROJ_B.id }, { machine: REMOTE, projectId: 'remote_project' }]];
      const { leaving } = await groupProjectHost.previewScope('gp_linked', next);
      expect(leaving.map((m) => m.address).sort()).toEqual(['dev', 'lead', remoteAddress('missing-project'), remoteAddress('unlinked-project')].sort());
      await expect(groupProjectHost.setScope('gp_linked', next, { confirmLeaving: ['dev', 'lead'] })).rejects.toThrow(/Review.*again/);
    } finally { stop(); }
  });

  it('verifies and fills remote project IDs when opting an existing membership record into the policy', async () => {
    await linkedGroup(); linkCopy();
    await updateMembership('gp_linked', (m) => {
      delete m.membershipPolicy;
      m.autoJoin = false; m.autoJoinOffer = 'dismissed';
      m.explicit.push({ address: remoteAddress('remote'), name: 'Remote', kind: 'durable', addedAt: 'x' });
    });
    fx.satellites[0].state = 'disconnected';
    await expect(setAutomaticMembership('gp_linked', { autoJoin: true, includeLinkedComputers: true })).rejects.toThrow(/remote members could not be verified/);
    expect((await getMembership('gp_linked')).membershipPolicy).toBeUndefined();
    fx.satellites[0].state = 'connected';
    await setAutomaticMembership('gp_linked', { autoJoin: true, includeLinkedComputers: true });
    expect((await getMembership('gp_linked')).explicit.find((e) => e.address === remoteAddress('remote'))).toMatchObject({ projectId: 'remote_project', projectName: 'Remote Alpha on Laptop' });
  });

  it.each(['offline', 'unavailable', 'truncated', 'unknown', 'unlinked'])('keeps remote explicit entries when a copy is %s, and prunes only after verified absence', async (state) => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    await addMember('gp_linked', remoteAddress('remote-helper'));
    await setAutomaticMembership('gp_linked', { autoJoin: false, includeLinkedComputers: false });
    fx.satellites[0].snapshot = remoteSnapshot([]);
    if (state === 'offline') fx.satellites[0].state = 'disconnected';
    if (state === 'unavailable') fx.satellites[0].snapshotUnavailable = true;
    if (state === 'truncated') fx.satellites[0].snapshot = { ...remoteSnapshot([]), snapshotTruncated: { omitted: ['agents'] } };
    if (state === 'unknown') fx.satellites[0].snapshot = { projects: [], agents: {} };
    if (state === 'unlinked') fx.linkGroups = [];
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit.filter((e) => e.address.includes('@')).map((e) => e.address).sort()).toEqual([remoteAddress('remote'), remoteAddress('remote-helper')].sort());
    linkCopy(); fx.satellites[0].state = 'connected'; fx.satellites[0].snapshotUnavailable = false;
    fx.satellites[0].snapshot = remoteSnapshot([]);
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit.filter((e) => e.address.includes('@'))).toEqual([]);
  });

  it.each([{ autoJoin: false, includeLinkedComputers: true }, { autoJoin: true, includeLinkedComputers: false }])('refuses toggle-off with a pending unlink review: %j', async (options) => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    fx.linkGroups = []; await reconcileMembership();
    const before = await getMembership('gp_linked');
    await expect(setAutomaticMembership('gp_linked', options)).rejects.toThrow(/Review who leaves.*before changing automatic membership/);
    expect(await getMembership('gp_linked')).toEqual(before);
    expect((await describeMembership('gp_linked')).coverageLeaving?.map((m) => m.agentId)).toEqual([remoteAddress('remote')]);
    await confirmUnlinkedMembers('gp_linked', [remoteAddress('remote')]);
    await setAutomaticMembership('gp_linked', options);
    expect((await describeMembership('gp_linked')).coverageLeaving).toEqual([]);
  });

  it('announces remote membership removal only after lead and admin have been revoked', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    await setGroupProjectRole('gp_linked', remoteAddress('remote'), 'lead', 'allow');
    await setGroupProjectRole('gp_linked', remoteAddress('remote'), 'admin', 'allow');
    const rolesAtNotification: string[][] = [];
    const off = groupProjectHost.onChange((change) => {
      if (change.groupProjectId === 'gp_linked' && change.part === 'membership') rolesAtNotification.push([
        roleModeOf(remoteAddress('remote'), 'gp_linked', 'lead'), roleModeOf(remoteAddress('remote'), 'gp_linked', 'admin'),
      ]);
    });
    try { await excludeMember('gp_linked', remoteAddress('remote')); }
    finally { off(); }
    expect(rolesAtNotification.length).toBeGreaterThan(0);
    expect(rolesAtNotification.every((roles) => roles.every((mode) => mode === 'off'))).toBe(true);
  });

  it('watches incoming links and new remote snapshots, and keeps exclusions through both toggles', async () => {
    vi.useFakeTimers();
    try {
      await linkedGroup();
      const stop = watchGroupProjectMembership();
      await vi.waitFor(() => expect(fx.snapshotChanged).not.toBeNull());
      linkCopy(); fx.linkChanged!(); await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(async () => expect((await getMembership('gp_linked')).explicit).toHaveLength(1));
      await excludeMember('gp_linked', remoteAddress('remote'));
      await setAutomaticMembership('gp_linked', { autoJoin: true, includeLinkedComputers: false });
      await setAutomaticMembership('gp_linked', { autoJoin: true, includeLinkedComputers: true });
      fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('later')]);
      fx.snapshotChanged!(); await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(async () => expect((await getMembership('gp_linked')).explicit.some((e) => e.address === remoteAddress('later'))).toBe(true));
      const view = await describeMembership('gp_linked');
      expect(view.excluded.map((e) => e.agentId)).toContain(remoteAddress('remote'));
      expect(view.members.map((m) => m.agentId)).not.toContain(remoteAddress('remote'));
      stop();
    } finally { vi.useRealTimers(); }
  });

  it('notifies the host UI after a remote-only membership change commits', async () => {
    vi.useFakeTimers();
    try {
      await linkedGroup(); linkCopy(); await reconcileMembership();
      const stop = watchGroupProjectMembership();
      await vi.waitFor(() => expect(fx.snapshotChanged).not.toBeNull());
      const changed = vi.fn();
      const off = onMembershipChanged(changed);
      fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('later')]);
      fx.snapshotChanged!();
      await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(async () => expect((await getMembership('gp_linked')).explicit.some((e) => e.address === remoteAddress('later'))).toBe(true));
      // One refresh for the inventory, another for its committed host record.
      await vi.waitFor(() => expect(changed.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(changed).toHaveBeenCalledWith('gp_linked');
      off(); stop();
    } finally { vi.useRealTimers(); }
  });

  it('unlink keeps members pending review, refuses a stale list, then removes exactly the reviewed members', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    fx.linkGroups = []; await reconcileMembership();
    await setGroupProjectRole('gp_linked', remoteAddress('remote'), 'lead', 'allow');
    const view = await describeMembership('gp_linked');
    expect(view.members.map((m) => m.agentId)).toContain(remoteAddress('remote'));
    expect(view.coverageLeaving?.map((m) => m.agentId)).toEqual([remoteAddress('remote')]);
    await expect(confirmUnlinkedMembers('gp_linked', [])).rejects.toThrow(/Review.*again/);
    linkCopy();
    await expect(confirmUnlinkedMembers('gp_linked', [remoteAddress('remote')])).rejects.toThrow(/Review.*again/);
    fx.linkGroups = [];
    await confirmUnlinkedMembers('gp_linked', [remoteAddress('remote')]);
    await vi.waitFor(() => expect(roleModeOf(remoteAddress('remote'), 'gp_linked', 'lead')).toBe('off'));
    expect((await describeMembership('gp_linked')).members.map((m) => m.agentId)).not.toContain(remoteAddress('remote'));
    linkCopy(); await reconcileMembership();
    expect((await describeMembership('gp_linked')).members.map((m) => m.agentId)).toContain(remoteAddress('remote'));
  });

  it('remote helpers remain explicit additions and remote quick agents cannot join', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    await addMember('gp_linked', remoteAddress('remote-helper'));
    const entry = (await getMembership('gp_linked')).explicit.find((e) => e.address === remoteAddress('remote-helper'));
    expect(entry).toMatchObject({ kind: 'helper' });
    expect(entry?.autoProject).toBeUndefined();
    await expect(addMember('gp_linked', remoteAddress('remote-quick'))).rejects.toThrow(/explicitly linked project copy/);
  });

  it('keeps an excluded saved auto entry excluded through off, and includes it again explicitly', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    await updateMembership('gp_linked', (membership) => {
      membership.excluded.push({ address: remoteAddress('remote'), excludedAt: 'x' });
    });
    await setAutomaticMembership('gp_linked', { autoJoin: false, includeLinkedComputers: false });
    expect((await describeMembership('gp_linked')).members.map((m) => m.agentId)).not.toContain(remoteAddress('remote'));
    expect((await getMembership('gp_linked')).excluded.map((e) => e.address)).toContain(remoteAddress('remote'));
    await addMember('gp_linked', remoteAddress('remote'));
    expect((await describeMembership('gp_linked')).members.find((m) => m.agentId === remoteAddress('remote'))?.via).toBe('explicit');
    fx.linkGroups = []; await reconcileMembership();
    expect((await describeMembership('gp_linked')).coverageLeaving).toEqual([]);
  });

  it('turning linked computers off preserves remote auto members explicitly, including across unlink', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    await setAutomaticMembership('gp_linked', { autoJoin: true, includeLinkedComputers: false });
    expect((await getMembership('gp_linked')).explicit.find((e) => e.address === remoteAddress('remote'))?.autoProject).toBeUndefined();
    fx.linkGroups = []; await reconcileMembership();
    expect((await describeMembership('gp_linked')).members.map((m) => m.agentId)).toContain(remoteAddress('remote'));
    expect((await describeMembership('gp_linked')).coverageLeaving).toEqual([]);
  });

  it('does not add from an offline, unavailable or truncated copy and reports unknown in preview', async () => {
    await linkedGroup(); linkCopy();
    fx.satellites[0].state = 'disconnected';
    await reconcileMembership();
    const preview = await previewAutoJoin({ level: 'project', projectId: PROJ_A.id, reach: 'network' });
    expect(preview.wouldJoin.some((m) => m.agentId === remoteAddress('remote'))).toBe(false);
    expect(preview.unreadableProjects).toEqual([expect.objectContaining({ name: 'Remote Alpha on Laptop' })]);
    fx.satellites[0].state = 'connected';
    fx.satellites[0].snapshotUnavailable = true;
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit).toEqual([]);
    fx.satellites[0].snapshotUnavailable = false;
    fx.satellites[0].snapshot = { ...remoteSnapshot(), snapshotTruncated: { omitted: ['agents'] } };
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit).toEqual([]);
  });
});


describe('private human creation membership initialization', () => {
  it('retires only the original creation target and membership source, preserving another source claim', async () => {
    await start();
    registerPersistedBindingSource({ id: 'other-owner', prune: true, collect: async () => [] });
    const binding = { agentId: 'lead', targetId: 'gp_private', targetKind: 'group-project' as const, label: 'Private' };
    claimSourceBinding(GROUP_PROJECT_MEMBERSHIP_SOURCE_ID, binding);
    claimSourceBinding('other-owner', binding);
    const scope: GroupWriteScope = { groupProjectId: binding.targetId, active: true, effects: new Set(), check() {}, creation: { published: false, notifications: [], provisionalMembershipClaims: new Set([binding.agentId]) } };
    await withGroupWriteScope(scope, async () => {
      expect(() => releaseCreationMembershipBindings('another-group')).toThrow('another target');
      releaseCreationMembershipBindings(binding.targetId);
    });
    expect(membersOf(binding.targetId)).toEqual([binding.agentId]);
    expect(releaseSourceBinding('other-owner', binding.agentId, binding.targetId)).toBe('unbound');
    expect(membersOf(binding.targetId)).toEqual([]);
  });
  it.each([1, 2])('releases %i provisional membership claims when a synchronous observer revokes the human', async count => {
    const other = await groupProjectHost.create('Other', { scope: { level: 'project', projectId: PROJ_B.id, reach: 'local' } });
    await start(); await beginAutoJoin(other.id);
    const originalBindings = bindingManager.getAllBindings();
    let live = true, injected = false, newId = '';
    const off = bindingManager.onChange(() => {
      const bindings = bindingManager.getAllBindings().filter(b => b.targetKind === 'group-project' && b.targetId !== other.id);
      if (!injected && bindings.length === count) { injected = true; live = false; newId = bindings[0].targetId; }
    });
    try {
      await expect(withSettingsSurface('mobile', 'paired-phone', () => runMobileGroupCreate({ name: 'Refused phone group', scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } }, () => { if (!live) throw new Error('revoked human'); }))).rejects.toThrow('outcome_unknown');
      expect(injected).toBe(true);
      expect(membersOf(newId)).toEqual([]);
      expect(bindingManager.getAllBindings()).toEqual(originalBindings);
      expect((await groupProjectRegistry.list()).map(project => project.id)).toEqual([other.id]);
    } finally { off(); }
  });
  it('initializes only the host-generated group and preserves existing groups and bindings', async () => {
    const other = await groupProjectHost.create('Other', { scope: { level: 'project', projectId: PROJ_B.id, reach: 'local' } });
    await start(); await beginAutoJoin(other.id);
    const original = await getMembership(other.id), held = membersOf(other.id);
    const mutate = vi.spyOn(groupProjectHost, 'updateMembership');
    const scope: GroupWriteScope = { groupProjectId: '', active: true, effects: new Set(), check() {}, creation: { published: false, notifications: [] } };
    let checkedPrivate = false, leakedPrivate = false, missingReceipt = false;
    bindingManager.onChange(() => {
      if (scope.creation!.published || !scope.groupProjectId) return;
      checkedPrivate = true; leakedPrivate ||= groupProjectRegistry.getSync(scope.groupProjectId) !== null;
      missingReceipt ||= membersOf(scope.groupProjectId).some(agentId => !scope.creation!.provisionalMembershipClaims?.has(agentId));
    });
    const created = await withGroupWriteScope(scope, () => createManagedGroupProject('Phone', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } }));
    expect(scope.groupProjectId).toBe(created.id); expect(scope.creation!.published).toBe(true); expect(checkedPrivate).toBe(true); expect(leakedPrivate).toBe(false); expect(missingReceipt).toBe(false);
    expect(membersOf(created.id)).toEqual(['dev', 'lead']);
    expect(membersOf(other.id)).toEqual(held); expect(await getMembership(other.id)).toEqual(original);
    expect(mutate.mock.calls.every(([id]) => id === created.id)).toBe(true);
  });
  it('checks original human authority after asynchronous inventory before claiming any member binding', async () => {
    await start(); let live = true;
    vi.mocked(listDurableChecked).mockImplementationOnce(async projectPath => { live = false; return listed(projectPath); });
    const scope: GroupWriteScope = { groupProjectId: '', active: true, effects: new Set(), check() { if (!live) throw new Error('revoked human'); }, creation: { published: false, notifications: [] } };
    await expect(withGroupWriteScope(scope, async () => {
      try { return await createManagedGroupProject('Phone', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } }); }
      catch (error) { groupProjectRegistry.discardCreation(scope.groupProjectId); retireGroupCreationBoard(scope.groupProjectId); throw error; }
    })).rejects.toThrow('revoked');
    expect(membersOf(scope.groupProjectId)).toEqual([]);
    expect(await groupProjectRegistry.list()).toEqual([]);
  });
});

describe('agents that can’t be read for a moment (#4350)', () => {
  /** Alpha answers with no agents, from a read that proves nothing about them. */
  const alphaAnswers = (source: 'uncertain' | 'none') => vi.mocked(listDurableChecked)
    .mockImplementation(async (p: string) => (p === PROJ_A.path ? { agents: [], source } : listed(p)));
  const healthy = () => vi.mocked(listDurableChecked).mockImplementation(async (p: string) => listed(p));
  afterEach(() => { healthy(); });

  const scopes = { project: { level: 'project', projectId: PROJ_A.id, reach: 'local' }, app: { level: 'app', reach: 'local' } } as const;

  it.each([
    ['project', 'uncertain'], ['project', 'none'], ['app', 'uncertain'], ['app', 'none'],
  ] as const)('keeps a %s group’s local entries and members while a project reads %s', async (scope, source) => {
    groupProjectRegistry._setForTesting(gp('gp1', { scope: scopes[scope] }));
    await updateMembership('gp1', (d) => { d.membershipPolicy = 'project-3546'; });
    await start();
    await addMember('gp1', 'helper1');
    await addMember('gp1', 'dev');
    const saved = await getMembership('gp1');
    const members = membersOf('gp1');
    expect(members).toEqual(['dev', 'helper1']);

    alphaAnswers(source);
    await reconcileMembership();
    expect(await getMembership('gp1')).toEqual(saved);
    expect(membersOf('gp1')).toEqual(members);

    healthy();
    await reconcileMembership();
    expect(await getMembership('gp1')).toEqual(saved);
    expect(membersOf('gp1')).toEqual(members);
  });

  it.each(['uncertain', 'none'] as const)('keeps a project group’s entries when its first read after a start is %s', async (source) => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await updateMembership('gp1', (d) => { d.membershipPolicy = 'project-3546'; d.explicit.push({ address: 'helper1', kind: 'helper', addedAt: 'x' }); });
    const saved = await getMembership('gp1');
    alphaAnswers(source);
    await start();
    await reconcileMembership();
    expect(await getMembership('gp1')).toEqual(saved);

    healthy();
    await reconcileMembership();
    expect(membersOf('gp1')).toEqual(['helper1']);
  });

  it('still tidies an agent that a complete read no longer lists', async () => {
    groupProjectRegistry._setForTesting(gp('gp1'));
    await updateMembership('gp1', (d) => { d.membershipPolicy = 'project-3546'; });
    await start();
    await addMember('gp1', 'helper1');
    alphaAnswers('uncertain');
    await reconcileMembership();
    healthy();
    fx.configs.set(PROJ_A.path, fx.configs.get(PROJ_A.path)!.filter((a) => a.id !== 'helper1'));
    await reconcileMembership();
    expect((await getMembership('gp1')).explicit).toEqual([]);
    expect(membersOf('gp1')).toEqual([]);
  });
});

describe('members on another computer added under a pairing that has since ended', () => {
  let peer: AnnexPeer;
  const laptop = () => freshSavedPairing({ fingerprint: REMOTE.toUpperCase(), publicKey: 'k', alias: 'Laptop', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
  const pairAgain = () => { const next = laptop(); retireEndedPairings([peer], [next]); peer = next; };
  const memberIds = async () => (await describeMembership('gp_linked')).members.map((m) => m.agentId);
  beforeEach(() => {
    peer = laptop();
    configurePairingBindings({ peer: (fp) => fp === REMOTE ? peer : undefined, approved: () => true, self: () => SELF, file: () => undefined });
  });
  afterEach(() => { vi.restoreAllMocks(); _resetPairingBindingsForTesting(); });

  it('stay saved but are not members, and only a person adds one again', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    expect(await memberIds()).toContain(remoteAddress('remote'));
    pairAgain();
    expect(await memberIds()).not.toContain(remoteAddress('remote'));
    expect((await getMembership('gp_linked')).explicit.map((e) => e.address)).toContain(remoteAddress('remote'));
    await reconcileMembership();
    expect(await memberIds()).not.toContain(remoteAddress('remote'));
    for (const [surface, actor] of [['mcp', 'lead'], ['mobile', 'phone'], ['annex_desktop', REMOTE], ['ui', 'lead'], ['system', undefined]] as const) {
      await expect(withSettingsSurface(surface, actor, () => addMember('gp_linked', remoteAddress('remote')))).rejects.toThrow('Only the person');
    }
    await withSettingsSurface('ui', undefined, () => addMember('gp_linked', remoteAddress('remote')));
    expect(await memberIds()).toContain(remoteAddress('remote'));
  });

  it('a write that is not a person\'s own never removes, re-adds or re-binds a switched-off member', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    pairAgain();
    const saved = await getMembership('gp_linked');
    const row = saved.explicit.find((e) => e.address === remoteAddress('remote'))!;
    // As the other computer's system membership patch does: take the row out, then put it back as new.
    await updateMembership('gp_linked', (m) => applyMembershipPatch(m, { removeExplicit: [row.address], addExplicit: [], addExcluded: [], removeExcluded: [], set: {} }));
    await updateMembership('gp_linked', (m) => applyMembershipPatch(m, { removeExplicit: [], addExplicit: [{ ...row, addedAt: '2026-12-05T00:00:00.000Z' }], addExcluded: [], removeExcluded: [], set: {} }));
    expect(await getMembership('gp_linked')).toEqual(saved);
    expect(await memberIds()).not.toContain(remoteAddress('remote'));
  });

  it('a person removing a switched-off member leaves it switched off if anything adds it again, across a restart', async () => {
    const dir = await fsp.mkdtemp(path.join(fx.home, 'ledger-'));
    const configure = () => configurePairingBindings({ peer: (fp) => fp === REMOTE ? peer : undefined, approved: () => true, self: () => SELF, file: () => path.join(dir, 'pairing-bindings.json') });
    configure();
    await linkedGroup(); linkCopy(); await reconcileMembership();
    pairAgain();
    await withSettingsSurface('ui', undefined, () => updateMembership('gp_linked', (m) => { m.explicit = m.explicit.filter((e) => e.address !== remoteAddress('remote')); }));
    _resetPairingBindingsForTesting(); configure();
    await reconcileMembership();
    expect((await getMembership('gp_linked')).explicit.map((e) => e.address)).toContain(remoteAddress('remote'));
    expect(await memberIds()).not.toContain(remoteAddress('remote'));
    await expect(addMember('gp_linked', remoteAddress('remote'))).rejects.toThrow('Only the person');
  });

  it('a rejoined computer whose inventory no longer lists a switched-off member keeps its row, and it stays off when it reappears', async () => {
    await linkedGroup(); linkCopy();
    fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('kept')]);
    await reconcileMembership();
    // One automatic row and one a person added: both kinds of saved row.
    await updateMembership('gp_linked', (m) => { m.explicit.push({ address: remoteAddress('picked'), kind: 'durable', name: 'Picked', projectId: 'remote_project', projectName: 'Remote Alpha', addedAt: 'x' }); });
    await groupProjectHost.machineRemoved(REMOTE);
    const saved = await getMembership('gp_linked');
    fx.satellites[0].snapshot = remoteSnapshot([agent('kept')]);
    await reconcileMembership();
    expect(await getMembership('gp_linked')).toEqual(saved);
    fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('kept'), agent('picked')]);
    await reconcileMembership();
    expect(await getMembership('gp_linked')).toEqual(saved);
    expect(await memberIds()).not.toEqual(expect.arrayContaining([remoteAddress('remote')]));
    expect(await memberIds()).not.toContain(remoteAddress('picked'));
  });

  it('a person turning one member back on binds only that member, and an ordinary catch-up under the same pairing still adds new agents', async () => {
    await linkedGroup(); linkCopy();
    fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('kept')]);
    await reconcileMembership();
    pairAgain();
    await withSettingsSurface('ui', undefined, () => addMember('gp_linked', remoteAddress('remote')));
    expect(await memberIds()).toContain(remoteAddress('remote'));
    expect(await memberIds()).not.toContain(remoteAddress('kept'));
    fx.satellites[0].snapshot = remoteSnapshot([agent('remote'), agent('kept'), agent('later')]);
    await reconcileMembership();
    expect(await memberIds()).toEqual(expect.arrayContaining([remoteAddress('remote'), remoteAddress('later')]));
    expect(await memberIds()).not.toContain(remoteAddress('kept'));
  });

  it('a computer that leaves the network keeps its member rows, switched off even when it comes back', async () => {
    await linkedGroup(); linkCopy(); await reconcileMembership();
    const saved = (await getMembership('gp_linked')).explicit;
    await groupProjectHost.machineRemoved(REMOTE);
    expect((await getMembership('gp_linked')).explicit).toEqual(saved);
    expect(await memberIds()).not.toContain(remoteAddress('remote'));
  });

  it('refuses remote bindWireForRemote for a removed/re-paired member while local bind succeeds, and fences mid-read revocation on disk (#4664)', async () => {
    const { bindToGroupProject } = await import('./group-project-bind');
    const { isMembershipManaged } = await import('./group-project-membership');
    const { createAnnexConnectionsParityHost } = await import('./annex-connections-parity');
    await linkedGroup(); linkCopy(); await reconcileMembership();
    expect(await memberIds()).toContain(remoteAddress('remote'));
    pairAgain();
    expect(await memberIds()).not.toContain(remoteAddress('remote'));

    const host = createAnnexConnectionsParityHost({
      getAllBindings: () => [],
      getBindingsForAgent: () => [{ agentId: remoteAddress('remote'), targetId: 'gp_linked', targetKind: 'group-project', label: 'Linked' }],
      restoreInstructions: vi.fn(),
      listToolConnections: () => [],
      listDispatcherLinks: async () => [],
      listConnectionSources: async () => ({ pairs: [], unreadable: [] }),
      listConnectionPickerTargets: async () => ({ targets: [], machines: [] }),
      resolveTargetCanvasIndex: async () => ({ stores: [] }),
      readTargetCanvasForNavigation: async () => ({ canvases: [], wires: [], zoneWires: [] }),
      resolveAgentNavigationTarget: async () => ({ error: 'missing' }),
      getConnectionGuidance: async () => { throw new Error('unused'); },
      getConnectionGuidanceCatalog: () => { throw new Error('unused'); },
      previewConnectionGuidance: () => ({}),
      saveConnectionGuidance: async () => { throw new Error('unused'); },
      addCardConnection: async () => undefined,
      makeTwoWay: async () => undefined,
      applyConnectionTools: async (_a, _t, tools) => tools,
      copyMemberToolState: async () => undefined,
      setLocalWake: async () => undefined,
      removeConnectionSource: async () => ({ ok: false, error: 'unused' }),
      setToolsAcrossMachines: async () => undefined,
      removeSourceAcrossMachines: async () => undefined,
      bindWire: () => true,
      unbindWire: vi.fn(),
      clearBindingRemovedByUser: vi.fn(),
      markBindingRemovedByUser: vi.fn(),
      keepHeldBinding: () => false,
      isFederationDirection: () => false,
      bindToGroupProject: (gpId, agentId, cause, hooks) => bindToGroupProject(gpId, agentId, cause, hooks),
      isMembershipManaged: (gpId) => isMembershipManaged(gpId),
      excludeMember: (gpId, agentId, options) => excludeMember(gpId, agentId, options),
      isRemovalUnsaved: async () => false,
      broadcastBindingsChanged: vi.fn(),
      auditChanged: vi.fn(),
    });

    // Fix 4: Remote bind (desktop and mobile controller surfaces) is refused for a re-paired member.
    for (const [surface, actor] of [['annex_desktop', REMOTE], ['mobile', 'phone-fp']] as const) {
      const remoteRes = await withSettingsSurface(surface, actor, () => host.bindWireForRemote({
        agentId: remoteAddress('remote'),
        target: { targetId: 'gp_linked', targetKind: 'group-project', label: 'Linked' },
      }, () => true));
      expect(remoteRes.status).toBe(409);
      expect(JSON.stringify(remoteRes.body)).toContain('Only the person');
      expect(await memberIds()).not.toContain(remoteAddress('remote'));
    }

    // Local window bind succeeds and brings the re-paired member back.
    await withSettingsSurface('ui', undefined, () => bindToGroupProject('gp_linked', remoteAddress('remote'), undefined, {
      bindNow: vi.fn(),
      joined: vi.fn(),
    }));
    expect(await memberIds()).toContain(remoteAddress('remote'));

    // Fix 1: Revocation firing inside excludeMember's own async read prevents writing exclusion to the membership file.
    let authorized = true;
    const beforeExclude = await getMembership('gp_linked');
    const origGet = groupProjectHost.get.bind(groupProjectHost);
    const excludeReadSpy = vi.spyOn(groupProjectHost, 'get').mockImplementationOnce(async (id) => {
      authorized = false;
      return origGet(id);
    });
    const unbindRes = await withSettingsSurface('annex_desktop', REMOTE, () => host.unbindWireForRemote({
      agentId: remoteAddress('remote'),
      targetId: 'gp_linked',
    }, () => authorized));
    expect(excludeReadSpy).toHaveBeenCalled();
    expect(unbindRes).toEqual({
      status: 409,
      body: { error: 'connections_committed_connection_changed', committed: true },
    });
    expect(await getMembership('gp_linked')).toEqual(beforeExclude);

    // Fix 1: Revocation firing inside bindToGroupProject/addMember's own async read prevents writing to the membership file.
    authorized = true;
    const beforeBind = await getMembership('gp_linked');
    const origGetMembership = groupProjectHost.getMembership.bind(groupProjectHost);
    const bindReadSpy = vi.spyOn(groupProjectHost, 'getMembership').mockImplementationOnce(async (id) => {
      authorized = false;
      return origGetMembership(id);
    });
    const bindRevokedRes = await withSettingsSurface('annex_desktop', REMOTE, () => host.bindWireForRemote({
      agentId: remoteAddress('remote-helper'),
      target: { targetId: 'gp_linked', targetKind: 'group-project', label: 'Linked' },
    }, () => authorized));
    expect(bindReadSpy).toHaveBeenCalled();
    expect(bindRevokedRes).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(await getMembership('gp_linked')).toEqual(beforeBind);

    // S2: Revocation firing after reserve/tmp-write/fsync and right before rename aborts writeMembershipFile before replacing disk state.
    const nodeFs = await import('node:fs');
    authorized = true;
    const beforeRename = await getMembership('gp_linked');
    const origOpen = nodeFs.promises.open.bind(nodeFs.promises);
    let flippedAtSync = false;
    const openSpy = vi.spyOn(nodeFs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await origOpen(...args);
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        await origSync();
        authorized = false;
        flippedAtSync = true;
      });
      return handle;
    });
    const renameRevokedRes = await withSettingsSurface('annex_desktop', REMOTE, () => host.bindWireForRemote({
      agentId: remoteAddress('remote-helper'),
      target: { targetId: 'gp_linked', targetKind: 'group-project', label: 'Linked' },
    }, () => authorized));
    openSpy.mockRestore();
    expect(flippedAtSync).toBe(true);
    expect(renameRevokedRes).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(await getMembership('gp_linked')).toEqual(beforeRename);
  });
});

describe('annex-group-parity host concurrency, multi-group reconcile and partial-commit revocation (#4677)', () => {
  it('serializes saveRetention, setOwnGrant and answerAutoJoinOffer against interleaved local commits with unique seqs and no lost updates', async () => {
    const { createDefaultAnnexGroupParityHost } = await import('./annex-group-parity');
    const parity = createDefaultAnnexGroupParityHost();

    // 1. saveRetention interleaved with local update
    const rGroup = await createManagedGroupProject('Retain', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } });
    const rSeqs: number[] = [];
    const offR = groupProjectHost.onChange((ev) => { if (ev.groupProjectId === rGroup.id) rSeqs.push(ev.seq); });
    try {
      const [localRes, remoteRes] = await Promise.all([
        groupProjectHost.update(rGroup.id, { description: 'local-desc' }),
        parity.saveRetention(rGroup.id, { maxPerTopic: 1234, maxTotal: 5678 }, () => true),
      ]);
      expect(localRes).toBeTruthy();
      expect(remoteRes).toMatchObject({ status: 200, body: { saved: true } });
      expect(new Set(rSeqs).size).toBe(rSeqs.length);
      expect(rSeqs.length).toBe(2);
      const after = await groupProjectHost.get(rGroup.id);
      expect(after?.description).toBe('local-desc');
      expect(after?.metadata.maxPerTopic).toBe(1234);
      expect(after?.metadata.maxTotal).toBe(5678);
    } finally { offR(); }

    // 2. setOwnGrant interleaved with local update
    const gGroup = await createManagedGroupProject('Grants', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } });
    const gSeqs: number[] = [];
    const offG = groupProjectHost.onChange((ev) => { if (ev.groupProjectId === gGroup.id) gSeqs.push(ev.seq); });
    try {
      const [localRes, remoteRes] = await Promise.all([
        groupProjectHost.update(gGroup.id, { instructions: 'local-rules' }),
        parity.setOwnGrant(gGroup.id, { grant: 'deliver', mode: 'allow' }, { label: 'user' }, () => true),
      ]);
      expect(localRes).toBeTruthy();
      expect(remoteRes).toMatchObject({ status: 200 });
      expect(new Set(gSeqs).size).toBe(gSeqs.length);
      expect(gSeqs.length).toBe(2);
      const after = await groupProjectHost.get(gGroup.id);
      expect(after?.instructions).toBe('local-rules');
      expect((after?.metadata.grants as Record<string, string>)?.deliver).toBe('allow');
    } finally { offG(); }

    // 3. answerAutoJoinOffer interleaved with local updateMembership
    const mGroup = await createManagedGroupProject('Offer', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } });
    await groupProjectHost.updateMembership(mGroup.id, (draft) => {
      draft.autoJoin = false;
      draft.autoJoinOffer = 'pending';
    });
    const mSeqs: number[] = [];
    const offM = groupProjectHost.onChange((ev) => { if (ev.groupProjectId === mGroup.id) mSeqs.push(ev.seq); });
    try {
      const [localRes, remoteRes] = await Promise.all([
        groupProjectHost.updateMembership(mGroup.id, (draft) => {
          draft.excluded = [{ address: 'dev', excludedAt: '2026-12-06T00:00:00.000Z', name: 'dev' }];
        }),
        parity.answerAutoJoinOffer(mGroup.id, { accept: true }, () => true),
      ]);
      expect(localRes.seq).toBeGreaterThan(0);
      expect(remoteRes).toMatchObject({ status: 200 });
      expect(new Set(mSeqs).size).toBe(mSeqs.length);
      expect(mSeqs.length).toBe(2);
      const after = await getMembership(mGroup.id);
      expect(after.autoJoin).toBe(true);
      expect(after.autoJoinOffer).toBe('accepted');
      expect(after.excluded.map((e) => e.address)).toContain('dev');
    } finally { offM(); }
  });

  it('reconciles a second group cleanly outside exclusive+scope during remote answerAutoJoinOffer', async () => {
    const { createDefaultAnnexGroupParityHost } = await import('./annex-group-parity');
    const parity = createDefaultAnnexGroupParityHost();

    await start();
    const gpOne = await createManagedGroupProject('Group One', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } });
    await groupProjectHost.updateMembership(gpOne.id, (draft) => {
      draft.autoJoin = false;
      draft.autoJoinOffer = 'pending';
    });
    const gpTwo = await createManagedGroupProject('Group Two', { scope: { level: 'project', projectId: PROJ_B.id, reach: 'local' } });
    // Add a new agent to PROJ_B that needs binding during the global reconcile pass.
    fx.configs.set(PROJ_B.path, [agent('other'), agent('new_b')]);
    vi.mocked(appLog).mockClear();

    const reply = await parity.answerAutoJoinOffer(gpOne.id, { accept: true }, () => true);
    expect(reply.status).toBe(200);
    expect(membersOf(gpOne.id)).toEqual(['dev', 'lead']);
    expect(membersOf(gpTwo.id)).toEqual(['new_b', 'other']);
    const errorLogs = vi.mocked(appLog).mock.calls.filter(([, level]) => level === 'error');
    expect(errorLogs).toEqual([]);
  });

  it('returns 409 group_write_outcome_unknown when setRetention is revoked at trim or dismissRefusals is revoked after file write', async () => {
    const { createDefaultAnnexGroupParityHost } = await import('./annex-group-parity');
    const { getBulletinBoard } = await import('./group-project-bulletin');
    const parity = createDefaultAnnexGroupParityHost();

    // 1. setRetention revoked right when trimToLimits runs (after reserveSeq + registry update committed)
    const gp1 = await createManagedGroupProject('TrimRevoke', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } });
    const board = getBulletinBoard(gp1.id);
    await board.postMessage('lead', 'general', 'm1');
    await board.postMessage('lead', 'general', 'm2');
    await board.postMessage('lead', 'general', 'm3');
    let ok = true;
    const origTrim = board.trimToLimits.bind(board);
    const trimSpy = vi.spyOn(board, 'trimToLimits').mockImplementation(async () => {
      ok = false;
      return origTrim();
    });
    try {
      const reply = await parity.saveRetention(gp1.id, { maxPerTopic: 1, maxTotal: 2 }, () => ok);
      expect(reply).toEqual({
        status: 409,
        body: { error: 'group_write_outcome_unknown', committed: true },
        committed: true,
      });
      // Metadata was already committed before trim revocation.
      expect((await groupProjectHost.get(gp1.id))?.metadata).toMatchObject({ maxPerTopic: 1, maxTotal: 2 });
    } finally { trimSpy.mockRestore(); }

    // 2. dismissRefusals revoked right after the refusals file write completes
    let dismissOk = true;
    const touchSpy = vi.spyOn(groupProjectRegistry, 'touch').mockImplementation(() => {
      dismissOk = false;
    });
    try {
      const reply = await parity.dismissRefusals(gp1.id, {}, () => dismissOk);
      expect(reply).toEqual({
        status: 409,
        body: { error: 'group_write_outcome_unknown', committed: true },
        committed: true,
      });
    } finally { touchSpy.mockRestore(); }
  });

  it('serializes remote addMember, excludeMember, setAutomaticMembership and confirmUnlinkedMembers with pre-commit abort and post-commit 409 (#4677)', async () => {
    const { createDefaultAnnexGroupParityHost } = await import('./annex-group-parity');
    const parity = createDefaultAnnexGroupParityHost();

    await start();
    const gp = await createManagedGroupProject('ParityMem', { scope: { level: 'project', projectId: PROJ_A.id, reach: 'local' } });
    const other = await createManagedGroupProject('ParityOther', { scope: { level: 'project', projectId: PROJ_B.id, reach: 'local' } });

    // Exclude dev and verify serialized update + clean multi-group reconcile.
    const exReply = await parity.excludeMember(gp.id, { agentId: 'dev' }, () => true);
    expect(exReply.status).toBe(200);
    expect(exReply.committed).toBe(true);
    expect((await getMembership(gp.id)).excluded.map((e) => e.address)).toContain('dev');
    expect(membersOf(gp.id)).toEqual(['lead']);
    expect(membersOf(other.id)).toEqual(['other']);

    // Add dev back via remote parity route.
    const addReply = await parity.addMember(gp.id, { agentId: 'dev' }, () => true);
    expect(addReply.status).toBe(200);
    expect(addReply.committed).toBe(true);
    expect((await getMembership(gp.id)).excluded).toEqual([]);
    expect(membersOf(gp.id)).toEqual(['dev', 'lead']);

    // Toggle automatic membership off via remote parity route.
    const autoReply = await parity.setAutomaticMembership(gp.id, { autoJoin: false, includeLinkedComputers: false }, () => true);
    expect(autoReply.status).toBe(200);
    expect(autoReply.committed).toBe(true);
    expect((await getMembership(gp.id)).autoJoin).toBe(false);

    // Pre-commit revocation during awaited read before reserveSeq leaves disk untouched and returns 403.
    const beforeAbort = await getMembership(gp.id);
    let ok = true;
    const origGet = groupProjectHost.get.bind(groupProjectHost);
    const getSpy = vi.spyOn(groupProjectHost, 'get').mockImplementationOnce(async (id) => {
      ok = false;
      return origGet(id);
    });
    try {
      const aborted = await parity.excludeMember(gp.id, { agentId: 'lead' }, () => ok);
      expect(aborted).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      expect(await getMembership(gp.id)).toEqual(beforeAbort);
    } finally { getSpy.mockRestore(); }

    // Revocation after fsync right before atomic rename still leaves membership untouched on disk
    // while groupWritePrecondition reports 409 committed uncertainty.
    const nodeFs = await import('node:fs');
    let renameOk = true;
    const origOpen = nodeFs.promises.open.bind(nodeFs.promises);
    const openSpy = vi.spyOn(nodeFs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await origOpen(...args);
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        await origSync();
        renameOk = false;
      });
      return handle;
    });
    try {
      const midWrite = await parity.excludeMember(gp.id, { agentId: 'lead' }, () => renameOk);
      expect(midWrite).toEqual({
        status: 409,
        body: { error: 'group_write_outcome_unknown', committed: true },
        committed: true,
      });
      expect(await getMembership(gp.id)).toEqual(beforeAbort);
    } finally { openSpy.mockRestore(); }

    // Post-commit revocation (after membership write committed, during describeMembership) returns 409 committed.
    const memMod = await import('./group-project-membership');
    let postOk = true;
    const origDescribe = memMod.describeMembership;
    const descSpy = vi.spyOn(memMod, 'describeMembership').mockImplementationOnce(async (id) => {
      postOk = false;
      return origDescribe(id);
    });
    try {
      const postCommit = await parity.excludeMember(gp.id, { agentId: 'lead' }, () => postOk);
      expect(postCommit).toEqual({
        status: 409,
        body: { error: 'group_write_outcome_unknown', committed: true },
        committed: true,
      });
      expect((await getMembership(gp.id)).excluded.map((e) => e.address)).toContain('lead');
    } finally { descSpy.mockRestore(); }

    // confirmUnlinkedMembers on a linked group removes unlinked automatic members with exact review.
    await linkedGroup();
    linkCopy();
    await reconcileMembership();
    fx.linkGroups = [];
    const confirmReply = await parity.confirmUnlinkedMembers('gp_linked', { confirmLeaving: [remoteAddress('remote')] }, () => true);
    expect(confirmReply.status).toBe(200);
    expect(confirmReply.committed).toBe(true);
    expect((await getMembership('gp_linked')).explicit.map((e) => e.address)).not.toContain(remoteAddress('remote'));
  });
});
