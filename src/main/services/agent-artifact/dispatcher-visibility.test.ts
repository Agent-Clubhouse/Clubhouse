import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentArtifactMetadata, AgentArtifactVersion } from '../../../shared/agent-artifact-types';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { AgentArtifactManager } from './manager';

const h = vi.hoisted(() => ({
  enabled: true, connected: new Set<string>(), agents: {} as Record<string, Array<Record<string, unknown>>>, readAgents: vi.fn(), cards: vi.fn(),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => '/base' }));
vi.mock('../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => h.enabled }));
vi.mock('../dispatcher/dispatcher-agent-card-source', () => ({ readAgentCardView: h.cards }));
vi.mock('../project-store', () => ({ list: async () => ['web', 'apps', 'idle'].map(id => ({ id, name: id, path: `/p/${id}` })) }));
vi.mock('../agent-config', () => ({ listDurable: h.readAgents }));
vi.mock('../orchestration-policy', () => ({
  resolveOrchestrationPolicies: async (_path: string, agents: Array<{ id: string }>) => new Map(agents.map(a => [a.id, { connectToDispatcher: h.connected.has(a.id) }])),
}));
import { findDispatcherArtifact, listDispatcherArtifacts } from './dispatcher-visibility';

const row = (agentId: string, projectId: string, artifactId: string, createdAt: number, change: Partial<AgentArtifactMetadata> = {}): AgentArtifactMetadata => ({
  hostId: 'host', pairingIncarnation: 'local', projectId, agentId, artifactId, title: artifactId, versions: [1, 2], latestVersion: 2,
  versionDetails: [{ version: 2, createdAt, bytes: 1 }], ...change,
});
let rows: AgentArtifactMetadata[];
/** As the real one: only sealed, unambiguous artifacts, with paths removed from titles. */
const published = vi.fn(() => rows.filter(item => item.versions.length && rows.filter(other => other.artifactId === item.artifactId).length === 1)
  .map(item => ({ identity: item, summary: { title: item.title.replace('/private/x', 'x') } })));
const manager = {
  list: () => rows, published,
  snapshots: { versions: (item: AgentArtifactMetadata) => item.versions.map(version => ({ ...item, version, title: `v${version} of ${item.artifactId}` }) as unknown as AgentArtifactVersion) },
} as unknown as AgentArtifactManager;
const ids = async () => (await listDispatcherArtifacts(manager, 'chat')).map(item => item.artifactId);

beforeEach(() => {
  h.enabled = true;
  h.connected = new Set(['lead', 'release', 'helper']);
  h.agents = {
    '/p/web': [{ id: 'lead', name: 'webapp-lead' }, { id: 'loner', name: 'loner' }, { id: 'helper', name: 'helper', parentAgentId: 'lead' }],
    '/p/apps': [{ id: 'release', name: 'release-lead' }],
  };
  h.cards.mockReset(); published.mockClear();
  h.readAgents.mockReset().mockImplementation(async (projectPath: string) => h.agents[projectPath] ?? []);
  rows = [row('chat', DISPATCHER_PROJECT_ID, 'plan', 2), row('lead', 'web', 'report', 3), row('release', 'apps', 'notes', 1), row('loner', 'web', 'secret', 4)];
});

describe('what the Dispatcher may open', () => {
  it('is its own and connected agents\' artifacts, newest first, each credited to its owner', async () => {
    const listed = await listDispatcherArtifacts(manager, 'chat');
    expect(listed.map(item => item.artifactId)).toEqual(['report', 'plan', 'notes']);
    expect(listed[0]).toEqual({ ...rows[1], shared: true, ownerName: 'webapp-lead', projectName: 'web' });
    expect(listed[1]).toBe(rows[0]);
    // Only projects with artifacts are read, and no agent's card.
    expect(h.readAgents.mock.calls.map(([projectPath]) => projectPath)).toEqual(['/p/web', '/p/apps']);
    expect(h.cards).not.toHaveBeenCalled();
  });

  it('follows the connection as it is now, and is only its own while the Dispatcher is off', async () => {
    h.connected.delete('lead');
    expect(await ids()).toEqual(['plan', 'notes']);
    h.connected.add('loner');
    expect(await ids()).toEqual(['secret', 'plan', 'notes']);
    h.enabled = false;
    expect(await ids()).toEqual(['plan']);
  });

  it('leaves out helpers, removed agents, a project that cannot be read, and an agent recorded under another project', async () => {
    rows = [row('helper', 'web', 'draft', 1), row('gone', 'web', 'old', 1), row('release', 'web', 'moved', 1), row('lead', 'web', 'report', 1)];
    expect(await ids()).toEqual(['report']);
    h.readAgents.mockRejectedValue(new Error('unreadable'));
    expect(await ids()).toEqual([]);
  });

  it('leaves out unpublished snapshots and ambiguous ids, and removes paths from shared titles', async () => {
    rows = [row('lead', 'web', 'empty', 1, { versions: [], latestVersion: 0 }), row('lead', 'web', 'twice', 1), row('loner', 'web', 'twice', 1),
      row('lead', 'web', 'report', 1, { title: 'Built in /private/x' })];
    expect((await listDispatcherArtifacts(manager, 'chat')).map(item => item.title)).toEqual(['Built in x']);
  });

  it('does not list an artifact deleted while connections were read', async () => {
    h.readAgents.mockImplementation(async (projectPath: string) => { rows = rows.filter(item => item.artifactId !== 'report'); return h.agents[projectPath] ?? []; });
    expect(await ids()).toEqual(['plan', 'notes']);
  });
});

describe('one artifact to hand over', () => {
  it('resolves the asked version, or the latest, with its owner', async () => {
    expect(await findDispatcherArtifact(manager, 'chat', 'report')).toEqual({ artifactId: 'report', version: 2, title: 'v2 of report', ownerAgentId: 'lead', ownerName: 'webapp-lead' });
    expect(await findDispatcherArtifact(manager, 'chat', 'report', 1)).toMatchObject({ version: 1, title: 'v1 of report' });
    expect(await findDispatcherArtifact(manager, 'chat', 'plan')).toEqual({ artifactId: 'plan', version: 2, title: 'v2 of plan', ownerAgentId: 'chat' });
  });

  it('finds nothing for an unconnected agent, an unknown id or a version never published', async () => {
    expect(await findDispatcherArtifact(manager, 'chat', 'secret')).toBeUndefined();
    expect(await findDispatcherArtifact(manager, 'chat', 'missing')).toBeUndefined();
    expect(await findDispatcherArtifact(manager, 'chat', 'report', 3)).toBeUndefined();
  });
});
