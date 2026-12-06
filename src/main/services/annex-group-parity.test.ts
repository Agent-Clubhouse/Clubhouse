import { describe, expect, it, vi } from 'vitest';
import type { GroupProjectRosterView } from '../../shared/group-project-roster';
import type { AutoJoinPreview, GroupProject, GroupProjectCoverage, GroupProjectMembershipView, GroupProjectOperations } from '../../shared/group-project-types';
import { createAnnexGroupParityHost, createDefaultAnnexGroupParityHost, type AnnexGroupParityDeps } from './annex-group-parity';

const FAKE_TOKEN = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890';

function makeProject(overrides: Partial<GroupProject> = {}): GroupProject {
  return {
    id: 'gp_1',
    name: 'Squad /opt/team',
    description: 'Coord in /Users/alice/private/repo',
    instructions: `Keep /usr/local/bin/tool and ${FAKE_TOKEN} verbatim`,
    createdAt: '2026-12-06T00:00:00.000Z',
    host: { machine: 'fp_host' },
    hostName: `Studio /Users/alice/host ${FAKE_TOKEN}`,
    seq: 7,
    network: {
      role: 'host',
      state: 'online',
      waitingWrites: 0,
      refusals: [{ id: 'r1', groupProjectId: 'gp_1', op: 'update', reason: `Denied at /opt/secret/file.json ${FAKE_TOKEN}`, at: '2026-12-06T00:00:00.000Z', author: { label: 'user' } }],
    },
    metadata: { maxPerTopic: 2_500_000, maxTotal: 5_000_000, legacyCustom: 'keep-me' },
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AnnexGroupParityDeps> = {}) {
  const gp = makeProject();
  const deps: AnnexGroupParityDeps = {
    listGroups: vi.fn(async () => [gp, makeProject({ id: 'gp_2', name: 'Ops' })]),
    getGroup: vi.fn(async (id) => (id === 'gp_1' ? gp : null)),
    getRegistryGroup: vi.fn(async (id) => (id === 'gp_1' ? gp : null)),
    scopeOptions: vi.fn(async () => ({ network: { available: true } })),
    operations: vi.fn(async (): Promise<GroupProjectOperations> => ({
      operations: [{ id: 'op1', groupProjectId: 'gp_1', op: 'update', section: 'details', author: { label: 'user' }, since: '2026-12-06T00:00:00.000Z', outcome: { status: 'refused', reason: `Failed ${FAKE_TOKEN} in /etc/private/cfg` } }],
      omittedQueued: 0,
    })),
    estimateTrim: vi.fn(async () => 42),
    describeMembership: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
      groupProjectId: 'gp_1',
      managed: true,
      autoJoin: true,
      includeLinkedComputers: false,
      members: [{ agentId: 'a1', name: `Builder ${FAKE_TOKEN}`, kind: 'durable', via: 'auto', projectId: 'p1', projectName: 'Repo' }],
      excluded: [{ agentId: 'a2', name: 'Old', excludedAt: '2026-12-06T00:00:00.000Z' }],
    })),
    previewAutoJoin: vi.fn(async (): Promise<AutoJoinPreview> => ({
      coverage: { groupProjectId: 'preview', scoped: true, copies: [], localUnknown: false, complete: true, repositoryMatches: [] },
      lastSeen: [],
      wouldJoin: [{ agentId: 'a1', name: 'Builder', kind: 'durable', via: 'auto', projectId: 'p1', projectName: 'Repo' }],
      unreadableProjects: [{ projectId: 'p2', name: 'Broken', reason: `Unreadable /Users/alice/secret/repo ${FAKE_TOKEN}` }],
    })),
    listCoverage: vi.fn(async (): Promise<GroupProjectCoverage[]> => ([
      { groupProjectId: 'gp_1', scoped: true, copies: [], localUnknown: false, complete: true, repositoryMatches: [] },
      { groupProjectId: 'gp_2', scoped: false, copies: [], localUnknown: false, complete: true, repositoryMatches: [] },
    ])),
    describeRoster: vi.fn(async (): Promise<GroupProjectRosterView> => ({
      groupProjectId: 'gp_1',
      status: 'available',
      source: 'host',
      hostName: 'Studio',
      fetchedAt: '2026-12-06T00:00:00.000Z',
      members: [],
      copies: [],
      hostInventory: 'complete',
      truncated: false,
      copiesCut: false,
      complete: true,
    })),
    ...overrides,
  };
  return { deps, host: createAnnexGroupParityHost(deps) };
}

describe('annex-group-parity (PR 1: read-only group-project routes)', () => {
  it('constructs default host lazily without invoking groupProjectHost until a read runs', async () => {
    const hostMod = await import('./group-project-host');
    const listSpy = vi.spyOn(hostMod.groupProjectHost, 'list');
    try {
      const defaultHost = createDefaultAnnexGroupParityHost();
      expect(listSpy).not.toHaveBeenCalled();
      expect((await defaultHost.listGroups(new URLSearchParams('limit=0'), () => true)).status).toBe(400);
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('preserves user-authored fields verbatim while sanitizing host-derived hostName and refusal reasons', async () => {
    const { host } = makeDeps();
    const listed = await host.listGroups(new URLSearchParams('offset=0&limit=1'), () => true);
    expect(listed.status).toBe(200);
    const listBody = listed.body as { projects: GroupProject[]; total: number; offset: number; next: number | null };
    expect(listBody).toMatchObject({ total: 2, offset: 0, next: 1 });
    expect(listBody.projects[0]).toMatchObject({
      id: 'gp_1',
      name: 'Squad /opt/team',
      description: 'Coord in /Users/alice/private/repo',
      instructions: `Keep /usr/local/bin/tool and ${FAKE_TOKEN} verbatim`,
      seq: 7,
    });
    expect(listBody.projects[0].metadata).toEqual({ maxPerTopic: 2_500_000, maxTotal: 5_000_000, legacyCustom: 'keep-me' });
    expect(listBody.projects[0].hostName).not.toContain('/Users/alice/host');
    expect(listBody.projects[0].hostName).not.toContain(FAKE_TOKEN);
    expect(listBody.projects[0].network?.refusals[0].reason).not.toContain('/opt/secret');
    expect(listBody.projects[0].network?.refusals[0].reason).not.toContain(FAKE_TOKEN);

    const one = await host.getGroup('gp_1', () => true);
    expect(one.status).toBe(200);
    expect((one.body as { project: GroupProject }).project.instructions).toBe(`Keep /usr/local/bin/tool and ${FAKE_TOKEN} verbatim`);
    expect((await host.getGroup('missing', () => true)).status).toBe(404);
    expect((await host.getGroup('__proto__', () => true)).status).toBe(400);

    // Offset accepts safe integers beyond 8 digits (matching annex-client).
    const bigOffset = await host.listGroups(new URLSearchParams('offset=100000000&limit=10'), () => true);
    expect(bigOffset).toEqual({ status: 200, body: { projects: [], total: 2, offset: 100_000_000, next: null } });
  });

  it('returns unclamped saved retention limits, local defaults for missing projects, and estimates trim for arbitrary positive limits', async () => {
    const { host, deps } = makeDeps();
    expect(await host.getRetention('gp_1', () => true)).toEqual({
      status: 200,
      body: { maxPerTopic: 2_500_000, maxTotal: 5_000_000 },
    });
    expect(await host.getRetention('missing', () => true)).toEqual({
      status: 200,
      body: { maxPerTopic: 500, maxTotal: 2500 },
    });
    expect(await host.estimateTrim('gp_1', new URLSearchParams('maxPerTopic=2500000&maxTotal=5000000'), () => true)).toEqual({
      status: 200,
      body: { wouldRemove: 42 },
    });
    expect(deps.estimateTrim).toHaveBeenCalledWith('gp_1', 2_500_000, 5_000_000);
    expect((await host.estimateTrim('gp_1', new URLSearchParams('maxPerTopic=0&maxTotal=10'), () => true)).status).toBe(400);

    // Maps domain errors by err.name (not constructor name).
    const hostErr = Object.assign(new Error('not found'), { name: 'GroupProjectHostError', code: 'not_found' });
    vi.mocked(deps.estimateTrim).mockRejectedValueOnce(hostErr);
    expect(await host.estimateTrim('gp_1', new URLSearchParams('maxPerTopic=10&maxTotal=20'), () => true)).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
  });

  it('reads scope-options, operations, members, preview-auto-join, coverage and roster with sanitization and size caps', async () => {
    const { host, deps } = makeDeps();
    expect(await host.scopeOptions(() => true)).toEqual({ status: 200, body: { options: { network: { available: true } } } });

    const ops = await host.operations('gp_1', () => true);
    expect(ops.status).toBe(200);
    expect(JSON.stringify(ops.body)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(ops.body)).not.toContain('/etc/private');

    const members = await host.listMembers('gp_1', () => true);
    expect(members.status).toBe(200);
    expect(JSON.stringify(members.body)).not.toContain(FAKE_TOKEN);

    const preview = await host.previewAutoJoin({ scope: { level: 'project', projectId: 'p1', reach: 'local' } }, () => true);
    expect(preview.status).toBe(200);
    expect(deps.previewAutoJoin).toHaveBeenCalledWith({ level: 'project', projectId: 'p1', reach: 'local' });
    expect(JSON.stringify(preview.body)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(preview.body)).not.toContain('/Users/alice/secret');
    expect((await host.previewAutoJoin({ scope: { level: 'project', projectId: '__proto__', reach: 'local' } }, () => true)).status).toBe(400);

    const cov = await host.getCoverage(new URLSearchParams('offset=0&limit=1'), () => true);
    expect(cov.status).toBe(200);
    expect(cov.body).toMatchObject({ total: 2, offset: 0, next: 1 });
    expect(deps.listCoverage).toHaveBeenCalledWith();

    const roster = await host.getRoster('gp_1', () => true);
    expect(roster.status).toBe(200);

    const capped = createAnnexGroupParityHost({ ...deps, maxResponseBytes: 32 });
    expect(await capped.getGroup('gp_1', () => true)).toEqual({ status: 413, body: { error: 'response_too_large' } });
  });

  it('fails closed with 403 when authorization is revoked before or during async reads', async () => {
    let ok = false;
    const { host, deps } = makeDeps();
    expect((await host.listGroups(new URLSearchParams(), () => ok)).status).toBe(403);
    ok = true;
    vi.mocked(deps.getGroup).mockImplementationOnce(async () => { ok = false; return makeProject(); });
    expect(await host.getGroup('gp_1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });
});
