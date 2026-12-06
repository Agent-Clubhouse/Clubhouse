import { describe, expect, it, vi } from 'vitest';
import type { ManagedPart, ManagedPartSummary, ProjectPartsInventory, ProjectTemplatesInventory } from '../../shared/managed-agents-types';
import type { Project } from '../../shared/types';
import { REDACTED } from '../telemetry/diag-redaction';
import { createAnnexManagedReadsHost, createDefaultAnnexManagedReadsHost, type AnnexManagedReadsDeps } from './annex-managed-reads';
import { ManagedError, type ManagedAgentsService } from './managed-agents/service';

const PROJECT: Project = { id: 'proj-1', name: 'Clubhouse', path: '/Users/alice/source/clubhouse' };
const FAKE_TOKEN = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890';

function makeSummary(overrides: Partial<ManagedPartSummary> = {}): ManagedPartSummary {
  return {
    id: 'part-1',
    kind: 'mcp',
    name: 'Playwright',
    description: `Connect with ${FAKE_TOKEN}`,
    builtin: false,
    revision: 2,
    updatedAt: '2026-12-06T00:00:00.000Z',
    usedBy: [
      { projectPath: PROJECT.path, projectName: 'Clubhouse', agentId: 'agent-1', agentName: 'Builder', color: 'indigo', running: true },
      { projectPath: '/Users/alice/unregistered', projectName: 'Hidden', agentId: 'agent-2', agentName: 'Ghost', color: 'gray', running: false },
    ],
    templates: [{ id: 'tmpl-1', name: 'Default' }],
    preview: `Bearer ${FAKE_TOKEN}`,
    project: { projectId: 'proj-1', projectName: 'Clubhouse' },
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AnnexManagedReadsDeps> = {}) {
  const listModelsSpy = vi.fn(async () => { throw new Error('must never probe CLI'); });
  const service = {
    listParts: vi.fn(async () => [makeSummary()]),
    getPart: vi.fn(async (): Promise<ManagedPart> => ({
      ...makeSummary(),
      content: {
        kind: 'mcp',
        serverKey: 'playwright',
        transport: 'stdio',
        command: `npx --token=${FAKE_TOKEN}`,
        args: ['--api-key=secret-inline', '--password', 'top-secret', '--safe=value', `Bearer ${FAKE_TOKEN}`],
        url: `https://user:pass123@example.com/mcp?api_key=abc&mode=fast&token=${FAKE_TOKEN}`,
        envVars: ['GITHUB_TOKEN'],
        env: { API_KEY: 'raw-key', NODE_ENV: 'production', NOTE: `Bearer ${FAKE_TOKEN}` },
      },
    })),
    consumers: vi.fn(async () => makeSummary().usedBy),
  } as unknown as ManagedAgentsService;

  const deps: AnnexManagedReadsDeps = {
    getService: async () => service,
    listProjects: vi.fn(async () => [PROJECT]),
    getProvider: vi.fn(async (id) => (id === 'claude-code' ? ({ id: 'claude-code', listModels: listModelsSpy } as never) : undefined)),
    peekModelList: vi.fn(() => ({
      models: [
        { id: 'opus', isDefault: true, efforts: ['low', 'medium', 'high'] },
        { id: 'haiku', efforts: [] },
      ],
    })),
    managedRootExcludesInEffect: vi.fn(async () => ['/CLAUDE.md', '/.mcp.json']),
    projectPartsInventory: vi.fn(async (): Promise<ProjectPartsInventory> => ({
      projectId: PROJECT.id,
      projectName: PROJECT.name,
      items: [{ key: 'block:guide', kind: 'block', name: 'guide', state: 'refused', problem: `Token ${FAKE_TOKEN}` }],
      gone: [],
      notes: [`Skipped ${FAKE_TOKEN}`],
    })),
    allProjectTemplates: vi.fn(async (): Promise<ProjectTemplatesInventory[]> => ([{
      projectPath: PROJECT.path,
      projectId: PROJECT.id,
      projectName: PROJECT.name,
      items: [{ key: 'worker', name: 'Worker', state: 'available', problem: `Leak ${FAKE_TOKEN}` }],
      gone: [],
      notes: [],
    }])),
    ...overrides,
  };
  return { deps, service, listModelsSpy, host: createAnnexManagedReadsHost(deps) };
}

describe('annex-managed-reads (PR 1: library & project inventory reads)', () => {
  it('constructs default host lazily without invoking managed-agents or project-store until a read runs', async () => {
    const managedSpy = vi.spyOn(await import('./managed-agents'), 'managedAgents');
    const projectsSpy = vi.spyOn(await import('./project-store'), 'list');
    try {
      const defaultHost = createDefaultAnnexManagedReadsHost();
      expect(managedSpy).not.toHaveBeenCalled();
      expect(projectsSpy).not.toHaveBeenCalled();
      expect((await defaultHost.listParts(new URLSearchParams('kind=invalid'), () => true)).status).toBe(400);
      expect(managedSpy).not.toHaveBeenCalled();
      expect(projectsSpy).not.toHaveBeenCalled();
    } finally {
      managedSpy.mockRestore();
      projectsSpy.mockRestore();
    }
  });

  it('lists parts with usage mapped to projectId, project attribution, pagination, and redacted previews', async () => {
    const { host, service } = makeDeps();
    vi.mocked(service.listParts).mockResolvedValueOnce([
      makeSummary({ id: 'part-1' }),
      makeSummary({ id: 'part-2' }),
      makeSummary({ id: 'part-3' }),
    ]);
    const reply = await host.listParts(new URLSearchParams('kind=mcp&offset=1&limit=1'), () => true);
    expect(reply.status).toBe(200);
    const body = reply.body as { kind: string; total: number; offset: number; next: number | null; parts: Array<Record<string, unknown>> };
    expect(body).toMatchObject({ kind: 'mcp', total: 3, offset: 1, next: 2 });
    expect(body.parts).toHaveLength(1);
    const [part] = body.parts;
    expect(part.id).toBe('part-2');
    expect(part.project).toEqual({ projectId: 'proj-1', projectName: 'Clubhouse' });
    expect(part.usedBy).toEqual([
      { projectId: 'proj-1', projectName: 'Clubhouse', agentId: 'agent-1', agentName: 'Builder', color: 'indigo', running: true },
    ]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(PROJECT.path);
    expect(serialized).not.toContain('/Users/alice/unregistered');
    expect(serialized).not.toContain(FAKE_TOKEN);
  });

  it('rejects invalid list-parts query parameters including out-of-range offset/limit', async () => {
    const { host } = makeDeps();
    expect((await host.listParts(new URLSearchParams('kind=template'), () => true)).status).toBe(400);
    expect((await host.listParts(new URLSearchParams('kind=block&extra=1'), () => true)).status).toBe(400);
    expect((await host.listParts(new URLSearchParams('kind=block&limit=0'), () => true)).status).toBe(400);
    expect((await host.listParts(new URLSearchParams('kind=block&limit=201'), () => true)).status).toBe(400);
    expect((await host.listParts(new URLSearchParams('kind=block&offset=-1'), () => true)).status).toBe(400);
  });

  it('enforces the response size cap with 413 response_too_large', async () => {
    const { host } = makeDeps({ maxResponseBytes: 64 });
    expect(await host.getPart('part-1', () => true)).toEqual({ status: 413, body: { error: 'response_too_large' } });
    expect(await host.listParts(new URLSearchParams('kind=mcp'), () => true)).toEqual({ status: 413, body: { error: 'response_too_large' } });
  });

  it('reads part content with full MCP, block, utf8 skill, and base64 skill redaction and maps ManagedError codes', async () => {
    const { host, service } = makeDeps();
    const mcpReply = await host.getPart('part-1', () => true);
    expect(mcpReply.status).toBe(200);
    const serialized = JSON.stringify(mcpReply.body);
    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(serialized).not.toContain('secret-inline');
    expect(serialized).not.toContain('top-secret');
    expect(serialized).not.toContain('pass123');
    expect(serialized).not.toContain('raw-key');
    expect(serialized).not.toContain(PROJECT.path);
    const mcp = (mcpReply.body as { part: ManagedPart }).part.content;
    if (mcp.kind !== 'mcp') throw new Error('expected mcp');
    expect(mcp.env?.API_KEY).toBe(REDACTED);
    expect(mcp.env?.NODE_ENV).toBe('production');
    expect(mcp.args).toContain(`--api-key=${REDACTED}`);
    expect(mcp.args).toContain('--safe=value');

    vi.mocked(service.getPart).mockResolvedValueOnce({
      ...makeSummary({ kind: 'block' }),
      content: { kind: 'block', content: `Use ${FAKE_TOKEN} carefully` },
    });
    const blockReply = await host.getPart('block-1', () => true);
    expect(JSON.stringify(blockReply.body)).not.toContain(FAKE_TOKEN);

    const secretBase64 = Buffer.from(`secret=${FAKE_TOKEN}`).toString('base64');
    vi.mocked(service.getPart).mockResolvedValueOnce({
      ...makeSummary({ kind: 'skill' }),
      content: {
        kind: 'skill',
        skillName: 'helper',
        files: [
          { path: 'SKILL.md', content: `Key ${FAKE_TOKEN}` },
          { path: 'blob.bin', content: secretBase64, encoding: 'base64' },
        ],
      },
    });
    const skillReply = await host.getPart('skill-1', () => true);
    expect(skillReply.status).toBe(200);
    const skillStr = JSON.stringify(skillReply.body);
    expect(skillStr).not.toContain(FAKE_TOKEN);
    expect(skillStr).not.toContain(secretBase64);
    const skillContent = (skillReply.body as { part: ManagedPart }).part.content;
    if (skillContent.kind !== 'skill') throw new Error('expected skill');
    expect(skillContent.files[1].content).toBe(REDACTED);

    vi.mocked(service.getPart).mockRejectedValueOnce(new ManagedError('not_found'));
    expect(await host.getPart('missing-1', () => true)).toEqual({ status: 404, body: { error: 'not_found' } });
    expect((await host.getPart('..%2Fevil', () => true)).status).toBe(400);
  });

  it('reads consumers without host paths and enforces partId validation', async () => {
    const { host } = makeDeps();
    const reply = await host.consumers('part-1', () => true);
    expect(reply).toEqual({
      status: 200,
      body: {
        partId: 'part-1',
        consumers: [{ projectId: 'proj-1', projectName: 'Clubhouse', agentId: 'agent-1', agentName: 'Builder', color: 'indigo', running: true }],
      },
    });
    expect((await host.consumers('__proto__', () => true)).status).toBe(400);
  });

  it('reads model-efforts from cached provider metadata only without probing CLI on cold cache', async () => {
    const { host, deps, listModelsSpy } = makeDeps();
    expect(await host.modelEfforts(new URLSearchParams('cli=claude-code'), () => true)).toEqual({
      status: 200,
      body: { cli: 'claude-code', efforts: { opus: ['low', 'medium', 'high'], default: ['low', 'medium', 'high'] } },
    });
    expect(listModelsSpy).not.toHaveBeenCalled();

    vi.mocked(deps.peekModelList).mockReturnValueOnce(null);
    expect(await host.modelEfforts(new URLSearchParams('cli=claude-code'), () => true)).toEqual({
      status: 200,
      body: { cli: 'claude-code', efforts: {} },
    });
    expect(listModelsSpy).not.toHaveBeenCalled();

    expect(await host.modelEfforts(new URLSearchParams('cli=unknown-cli'), () => true)).toEqual({
      status: 200,
      body: { cli: 'unknown-cli', efforts: {} },
    });
    expect((await host.modelEfforts(new URLSearchParams('cli=bad/cli'), () => true)).status).toBe(400);
  });

  it('reads project git excludes, project parts and project templates without leaking projectPath or secrets', async () => {
    const { host } = makeDeps();
    expect(await host.projectGitExcludes('proj-1', () => true)).toEqual({
      status: 200,
      body: { projectId: 'proj-1', excludes: ['/CLAUDE.md', '/.mcp.json'] },
    });
    expect((await host.projectGitExcludes('missing', () => true)).status).toBe(404);

    const partsReply = await host.projectParts('proj-1', () => true);
    expect(partsReply.status).toBe(200);
    expect(JSON.stringify(partsReply.body)).not.toContain(FAKE_TOKEN);

    const tmplReply = await host.projectTemplates(() => true);
    expect(tmplReply.status).toBe(200);
    const serialized = JSON.stringify(tmplReply.body);
    expect(serialized).not.toContain('projectPath');
    expect(serialized).not.toContain(PROJECT.path);
    expect(serialized).not.toContain(FAKE_TOKEN);
  });

  it('fails closed with 403 when authorization is revoked before or during async reads', async () => {
    let ok = false;
    const { host, deps } = makeDeps();
    expect((await host.listParts(new URLSearchParams('kind=block'), () => ok)).status).toBe(403);
    expect((await host.projectTemplates(() => ok)).status).toBe(403);

    ok = true;
    vi.mocked(deps.listProjects).mockImplementationOnce(async () => { ok = false; return [PROJECT]; });
    expect(await host.projectGitExcludes('proj-1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });
});
