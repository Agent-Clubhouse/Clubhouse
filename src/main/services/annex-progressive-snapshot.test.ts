/** The pure parts of the two-tier snapshot and the entity patches. */
import { describe, expect, it } from 'vitest';
import {
  agentPatch, activeAgentIds, buildTier1, buildTier2, contentHash, diffProjects, isEntityPatch, networkPatch, projectBaseline, projectPatch,
  type SnapshotPayload,
} from './annex-progressive-snapshot';

const row = (id: string, status: string) => ({ id, name: id, status });
const source: SnapshotPayload = {
  protocolVersion: 2,
  machine: { name: 'Studio' },
  projects: [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }],
  projectState: { p1: { pinned: true, inactive: false, idle: false }, p2: { pinned: false, inactive: true, idle: true } },
  idleDays: 14,
  agents: {
    p1: [row('running', 'running'), row('asleep', 'sleeping'), row('asking', 'sleeping'), row('failed', 'error')],
    p2: [row('other', 'sleeping')],
  },
  quickAgents: { p1: [row('quick', 'running')] },
  agentsMeta: { running: { executionMode: 'pty', detailedStatus: { state: 'working' } }, asleep: { executionMode: null, detailedStatus: null } },
  pendingPermissions: [{ agentId: 'asking', requestId: 'r1' }],
  dispatcher: { agent: row('dispatch', 'running') },
  plugins: [{ id: 'plug' }],
  groupProjects: [{ id: 'g' }],
  groupProjectMembers: { g: ['running'] },
  bulletinDigests: { g: [{ topic: 't' }] },
  finishedQuickAgents: { p1: [] },
  canvasState: { p1: ['huge'] },
  appCanvasState: ['huge'],
  terminalColors: { background: '#000' },
  lastSeq: 3,
};
const options = { snapshotId: 'snap', epoch: 'epoch', lastSeq: 7, boards: { groupProjects: source.groupProjects, bulletinDigests: source.bulletinDigests } };
const ids = (agents: unknown) => Object.fromEntries(Object.entries(agents as Record<string, Array<{ id: string }>>).map(([key, list]) => [key, list.map((agent) => agent.id)]));

describe('tiers', () => {
  it('counts running, failed and asking agents as active', () => {
    expect([...activeAgentIds(source)]).toEqual(['running', 'asking', 'failed']);
  });

  it('puts exactly the first screen in Tier 1', () => {
    const { payload } = buildTier1(source, { ...options, iconRefs: { agents: {}, projects: {} } });
    expect(Object.keys(payload).sort()).toEqual(['activeAgents', 'agentCounts', 'agentsMeta', 'dispatcher', 'epoch', 'iconRefs', 'idleDays', 'lastSeq', 'machine',
      'pendingPermissions', 'projectState', 'projects', 'protocolVersion', 'quickAgents', 'snapshotId', 'tier', 'tier2Hashes']);
    expect(payload).toMatchObject({ tier: 1, snapshotId: 'snap', epoch: 'epoch', lastSeq: 7, idleDays: 14, projectState: source.projectState });
    expect(ids(payload.activeAgents)).toEqual({ p1: ['running', 'asking', 'failed'], p2: [] });
    expect(payload.agentCounts).toEqual({ totalCount: 5, activeCount: 3, sleepingCount: 2 });
    expect(payload.projects).toEqual([{ id: 'p1', name: 'One', pinned: true, inactive: false }, { id: 'p2', name: 'Two', pinned: false, inactive: true }]);
    // One for every agent named, with the Dispatcher and quick agents, and none for a sleeping one.
    expect(Object.keys(payload.agentsMeta as object).sort()).toEqual(['asking', 'dispatch', 'failed', 'quick', 'running']);
    expect((payload.agentsMeta as Record<string, unknown>).running).toEqual({ executionMode: 'pty', detailedStatus: { state: 'working' } });
  });

  it('completes Tier 1 with every agent it left out, even one that woke since', () => {
    const { payload, activeIds } = buildTier1(source, options);
    const later = { ...source, agents: { ...source.agents, p2: [row('other', 'running')] } };
    const tier2 = buildTier2(later, { snapshotId: 'snap', lastSeq: 7, activeIds });
    expect(tier2).toMatchObject({ tier: 2, snapshotId: payload.snapshotId, lastSeq: payload.lastSeq, plugins: source.plugins, groupProjects: source.groupProjects,
      bulletinDigests: source.bulletinDigests, finishedQuickAgents: source.finishedQuickAgents, groupProjectActions: [] });
    expect(ids(tier2.sleepingAgents)).toEqual({ p1: ['asleep'], p2: ['other'] });
    expect(Object.keys(tier2.agentsMeta as object).sort()).toEqual(['asleep', 'other']);
    for (const field of ['canvasState', 'appCanvasState', 'terminalColors', 'iconRefs']) expect(tier2).not.toHaveProperty(field);
  });

  it('hashes what Tier 2 will hold, so an unchanged phone can tell', () => {
    const { payload, activeIds } = buildTier1(source, options);
    const tier2 = buildTier2(source, { snapshotId: 'snap', lastSeq: 7, activeIds });
    expect(payload.tier2Hashes).toEqual({
      sleepingAgents: contentHash(tier2.sleepingAgents), plugins: contentHash(tier2.plugins), groupProjects: contentHash(tier2.groupProjects),
      bulletins: contentHash(tier2.bulletinDigests), finishedQuickAgents: contentHash(tier2.finishedQuickAgents),
    });
    expect(contentHash(source.plugins)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('gives no hash for what has not been read', () => {
    const { payload } = buildTier1({ ...source, finishedQuickAgents: undefined }, { ...options, boards: undefined });
    expect(payload.tier2Hashes).toMatchObject({ groupProjects: '', bulletins: '', finishedQuickAgents: '' });
  });

  it('includes artifactPresentations in Tier 1 and omits them from Tier 2', () => {
    const presentations = [{
      agentId: 'running',
      projectId: 'p1',
      presentationId: 'pres-1',
      artifactId: 'art-1',
      ownerAgentId: 'running',
      ownerProjectId: 'p1',
      version: 2,
      title: 'Status',
      presentedAt: 1700000000000,
    }];
    const { payload, activeIds } = buildTier1({ ...source, artifactPresentations: presentations }, options);
    expect(payload.artifactPresentations).toEqual(presentations);
    const tier2 = buildTier2({ ...source, artifactPresentations: presentations }, { snapshotId: 'snap', lastSeq: 7, activeIds });
    expect(tier2).not.toHaveProperty('artifactPresentations');
  });
});

describe('project changes', () => {
  const list = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', icon: 'b.png' }];
  const none = (): undefined => undefined;
  const before = projectBaseline(list, none, 14);
  const diff = (after: Array<{ id: string; name: string; icon?: string }>, idleDays = 14) => diffProjects(before, projectBaseline(after, none, idleDays));

  it.each([
    ['nothing', list, { updated: [], added: [], removed: [], needsSnapshot: false }],
    ['an edit', [{ id: 'a', name: 'A2' }, list[1]], { updated: ['a'], added: [], removed: [], needsSnapshot: false }],
    ['one added at the end', [...list, { id: 'c', name: 'C' }], { updated: [], added: ['c'], removed: [], needsSnapshot: false }],
    ['one removed', [list[1]], { updated: [], added: [], removed: ['a'], needsSnapshot: false }],
    ['a new order', [list[1], list[0]], { updated: [], added: [], removed: [], needsSnapshot: true }],
    ['a new image', [list[0], { ...list[1], icon: 'c.png' }], { updated: ['b'], added: [], removed: [], needsSnapshot: true }],
  ])('tells %s', (_name, after, expected) => {
    expect(diff(after)).toEqual(expected);
  });

  it('needs a snapshot when the idle window changes, which every project depends on', () => {
    expect(diff(list, 30).needsSnapshot).toBe(true);
  });

  it('sees a pin', () => {
    const pinned = projectBaseline(list, (id) => ({ pinned: id === 'b' }), 14);
    expect(diffProjects(projectBaseline(list, () => ({ pinned: false }), 14), pinned)).toMatchObject({ updated: ['b'], needsSnapshot: false });
  });
});

describe('patches', () => {
  it('replaces or removes one entity', () => {
    expect(agentPatch('p', 'a', { id: 'a' })).toEqual({ patchVersion: 1, projectId: 'p', agentId: 'a', agent: { id: 'a' }, deleted: false });
    expect(agentPatch('p', 'a', null)).toEqual({ patchVersion: 1, projectId: 'p', agentId: 'a', agent: null, deleted: true });
    expect(projectPatch('p', null)).toEqual({ patchVersion: 1, projectId: 'p', project: null, deleted: true });
    expect(networkPatch({ members: [] })).toEqual({ patchVersion: 1, revision: contentHash({ members: [] }), summary: { members: [] } });
  });

  it('knows its own types', () => {
    expect(['agent:updated', 'project:updated', 'network:updated', 'agent:status'].map(isEntityPatch)).toEqual([true, true, true, false]);
  });
});
