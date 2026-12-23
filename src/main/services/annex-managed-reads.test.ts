import { describe, expect, it, vi } from 'vitest';
import type {
  ManagedConvertPreview,
  ManagedPart,
  ManagedPartSummary,
  ManagedPersonaCopies,
  ManagedPlainPreview,
  ManagedPreview,
  ProjectPartsInventory,
  ProjectTemplatesInventory,
} from '../../shared/managed-agents-types';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { REDACTED } from '../telemetry/diag-redaction';
import { createAnnexManagedReadsHost, createDefaultAnnexManagedReadsHost, type AnnexManagedReadsDeps } from './annex-managed-reads';
import { ManagedError, type ManagedAgentsService } from './managed-agents/service';

const PROJECT: Project = { id: 'proj-1', name: 'Clubhouse', path: '/Users/alice/source/clubhouse' };
const AGENT: DurableAgentConfig = { id: 'agent-1', name: 'Builder', color: 'indigo', createdAt: '2026-12-06T00:00:00.000Z', orchestrator: 'claude-code' };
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
    personaCopies: vi.fn(async (): Promise<ManagedPersonaCopies[]> => ([
      { blockId: 'b1', blockName: `Persona ${FAKE_TOKEN}`, revision: 2, personas: [{ name: 'Reviewer', copies: 2, keep: 'one' }], removed: 1, bytesSaved: 42 },
    ])),
  } as unknown as ManagedAgentsService;

  const deps: AnnexManagedReadsDeps = {
    getService: async () => service,
    listProjects: vi.fn(async () => [PROJECT]),
    getDurableConfig: vi.fn(async (_p, id) => (id === AGENT.id ? AGENT : null)),
    getProvider: vi.fn(async (id) => (id === 'claude-code' ? ({ id: 'claude-code', listModels: listModelsSpy } as never) : undefined)),
    resolveOrchestrator: vi.fn(async () => ({ id: 'claude-code' } as never)),
    peekModelList: vi.fn(() => ({
      models: [
        { id: 'opus', isDefault: true, efforts: ['low', 'medium', 'high'] },
        { id: 'haiku', efforts: [] },
      ],
    })),
    previewManagedSetup: vi.fn(async (): Promise<ManagedPreview> => ({
      instructions: `Use ${FAKE_TOKEN}`,
      rawInstructions: `Raw ${FAKE_TOKEN}`,
      blocks: [{ id: 'b1', name: 'Intro', builtin: false, usedBy: 1, startLine: 1, endLine: 2 }],
      skills: [],
      mcps: [],
      missing: [],
      notRead: ['/etc/secret/CLAUDE.md', '~/CLAUDE.md'],
      alsoRead: ['subdir/CLAUDE.md'],
    })),
    runningSnapshotFor: vi.fn(async () => ({
      deliveredAt: '2026-12-06T00:00:00.000Z',
      instructions: `Live ${FAKE_TOKEN}`,
      rawInstructions: `LiveRaw ${FAKE_TOKEN}`,
      skills: [],
      mcps: [],
      settings: [{ key: 'model', label: 'Model', value: 'opus' }],
      changes: [`Changed ${FAKE_TOKEN} in /Users/alice/private/repo/CLAUDE.md`],
    })),
    previewPlain: vi.fn(async (): Promise<ManagedPlainPreview> => ({
      instructions: {
        file: 'CLAUDE.md',
        exists: true,
        changedSince: false,
        addedLines: 0,
        before: { copy: '/opt/private/backup/CLAUDE.md', result: `Restored ${FAKE_TOKEN}` },
        note: `Check ${FAKE_TOKEN}. It is kept at /opt/private/backup/CLAUDE.md.`,
      },
      mcp: { file: '.mcp.json', exists: true, servers: ['playwright'], added: [], before: null },
      skills: [],
      excludesAdded: 1,
      token: 'a'.repeat(32),
    })),
    previewConvert: vi.fn(async (): Promise<ManagedConvertPreview> => ({
      blocks: [`Agent ${FAKE_TOKEN}`],
      skills: ['review'],
      mcps: ['playwright'],
      notes: [`Skipped ${FAKE_TOKEN} at /Users/alice/private/file.md`],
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
    checkTemplateSettings: vi.fn(async (raw) => (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}) as never),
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

  it('maps a ManagedError whose class name isn\'t ManagedError, as in the packaged build (#5393)', async () => {
    const { host, service } = makeDeps();
    class a extends ManagedError {}
    vi.mocked(service.getPart).mockRejectedValueOnce(new a('not_found'));
    expect(await host.getPart('missing-1', () => true)).toEqual({ status: 404, body: { error: 'not_found' } });
    vi.mocked(service.getPart).mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'not_found' }));
    await expect(host.getPart('missing-1', () => true)).rejects.toThrow('disk full');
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

describe('annex-managed-reads (PR 2: agent preview & persona reads)', () => {
  it('renders agent preview with redacted secrets, sanitized running.changes/notRead paths, and deduped setup', async () => {
    const { host, deps } = makeDeps();
    const savedReply = await host.preview('proj-1', 'agent-1', {}, () => true);
    expect(savedReply.status).toBe(200);
    const savedBody = savedReply.body as { preview: ManagedPreview };
    expect(savedBody.preview.running).toBeDefined();
    expect(savedBody.preview.notRead).toEqual(['.../CLAUDE.md', '~/CLAUDE.md']);
    expect(savedBody.preview.running?.changes[0]).toContain('.../CLAUDE.md');
    expect(JSON.stringify(savedBody)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(savedBody)).not.toContain('/etc/secret');
    expect(JSON.stringify(savedBody)).not.toContain('/Users/alice/private');

    vi.mocked(deps.runningSnapshotFor).mockClear();
    const draftReply = await host.preview('proj-1', 'agent-1', { setup: { blocks: ['b1', 'b1'], skills: [], mcps: [] } }, () => true);
    expect(draftReply.status).toBe(200);
    expect(deps.runningSnapshotFor).not.toHaveBeenCalled();
    expect(deps.previewManagedSetup).toHaveBeenLastCalledWith(expect.objectContaining({
      setup: { version: 1, blocks: ['b1'], skills: [], mcps: [] },
    }));
    expect((draftReply.body as { preview: ManagedPreview }).preview.running).toBeUndefined();

    expect((await host.preview('proj-1', 'agent-1', { extra: 1 }, () => true)).status).toBe(400);
    vi.mocked(deps.getDurableConfig).mockResolvedValueOnce({ ...AGENT, disposedAt: '2026-12-06T00:00:00.000Z' });
    expect((await host.preview('proj-1', 'agent-1', {}, () => true)).status).toBe(404);
  });

  it('rejects prototype-trap ids, invalid part ids, and setups exceeding 100 parts in parseSetupInput', async () => {
    const { host } = makeDeps();
    expect((await host.preview('proj-1', 'agent-1', { setup: { blocks: ['__proto__'], skills: [], mcps: [] } }, () => true)).status).toBe(400);
    expect((await host.preview('proj-1', 'agent-1', { setup: { blocks: ['constructor'], skills: [], mcps: [] } }, () => true)).status).toBe(400);
    expect((await host.preview('proj-1', 'agent-1', { setup: { blocks: ['../escape'], skills: [], mcps: [] } }, () => true)).status).toBe(400);
    expect((await host.preview('proj-1', 'agent-1', { setup: { blocks: [], skills: [], mcps: [], templateId: '__proto__' } }, () => true)).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => `part-${i}`);
    expect((await host.preview('proj-1', 'agent-1', { setup: { blocks: tooMany, skills: [], mcps: [] } }, () => true)).status).toBe(400);
    expect((await host.previewDraft('proj-1', { name: 'Over', setup: { blocks: tooMany, skills: [], mcps: [] } }, () => true)).status).toBe(400);
  });

  it('validates and renders preview-draft with checkTemplateSettings and provider checks', async () => {
    const { host, deps } = makeDeps();
    const ok = await host.previewDraft('proj-1', {
      name: 'New Helper',
      setup: { blocks: ['b1'], skills: [], mcps: [] },
      settings: { orchestrator: 'claude-code', model: 'opus' },
    }, () => true);
    expect(ok.status).toBe(200);
    expect(deps.previewManagedSetup).toHaveBeenCalledWith(expect.objectContaining({ projectOwnFrom: PROJECT.path }));
    expect(JSON.stringify(ok.body)).not.toContain(FAKE_TOKEN);

    expect((await host.previewDraft('proj-1', { name: '', setup: { blocks: [], skills: [], mcps: [] } }, () => true)).status).toBe(400);
    expect((await host.previewDraft('proj-1', { name: 'Bad', setup: { blocks: [], skills: [], mcps: [] }, settings: { orchestrator: 'unknown' } }, () => true)).status).toBe(400);
  });

  it('reads preview-unmanage, preview-convert and persona-copies with secret/path sanitization and ManagedError mapping', async () => {
    const { host, deps } = makeDeps();
    const unmanage = await host.previewUnmanage('proj-1', 'agent-1', () => true);
    expect(unmanage.status).toBe(200);
    const plain = (unmanage.body as { preview: ManagedPlainPreview }).preview;
    expect(plain.instructions.before?.copy).toBe('.../CLAUDE.md');
    expect(plain.instructions.note).toContain('.../CLAUDE.md.');
    expect(JSON.stringify(unmanage.body)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(unmanage.body)).not.toContain('/opt/private/backup');

    vi.mocked(deps.previewPlain).mockRejectedValueOnce(new ManagedError('not_managed'));
    expect(await host.previewUnmanage('proj-1', 'agent-1', () => true)).toEqual({ status: 400, body: { error: 'not_managed' } });

    const convert = await host.previewConvert('proj-1', 'agent-1', () => true);
    expect(convert.status).toBe(200);
    expect(JSON.stringify(convert.body)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(convert.body)).not.toContain('/Users/alice/private');

    const copies = await host.personaCopies('proj-1', 'agent-1', () => true);
    expect(copies.status).toBe(200);
    expect(JSON.stringify(copies.body)).not.toContain(FAKE_TOKEN);
  });
});

describe('annex-managed-reads: every route', () => {
  type Host = ReturnType<typeof makeDeps>['host'];
  type Ask = (host: Host, authorized: () => boolean, projectId?: string, agentId?: string) => Promise<{ status: number; body: unknown }>;
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const DRAFT = { name: 'New', setup: { blocks: ['b1'], skills: [], mcps: [] }, settings: { orchestrator: 'claude-code' } };
  const RENDER = ['resolveOrchestrator', 'getService', 'previewManagedSetup'];
  const AGENT_ROUTES: Array<[string, string[], Ask]> = [
    ['preview', ['listProjects', 'getDurableConfig', ...RENDER, 'runningSnapshotFor'], (h, ok, p = PROJECT.id, a = AGENT.id) => h.preview(p, a, undefined, ok)],
    ['previewUnmanage', ['listProjects', 'getDurableConfig', 'previewPlain'], (h, ok, p = PROJECT.id, a = AGENT.id) => h.previewUnmanage(p, a, ok)],
    ['previewConvert', ['listProjects', 'getDurableConfig', 'previewConvert'], (h, ok, p = PROJECT.id, a = AGENT.id) => h.previewConvert(p, a, ok)],
    ['personaCopies', ['listProjects', 'getDurableConfig', 'getService', 'personaCopies'], (h, ok, p = PROJECT.id, a = AGENT.id) => h.personaCopies(p, a, ok)],
  ];
  const PROJECT_ROUTES: typeof AGENT_ROUTES = [
    ...AGENT_ROUTES,
    ['projectGitExcludes', ['listProjects', 'managedRootExcludesInEffect'], (h, ok, p = PROJECT.id) => h.projectGitExcludes(p, ok)],
    ['projectParts', ['listProjects', 'getService', 'projectPartsInventory'], (h, ok, p = PROJECT.id) => h.projectParts(p, ok)],
    ['previewDraft', ['checkTemplateSettings', 'getProvider', 'listProjects', ...RENDER], (h, ok, p = PROJECT.id) => h.previewDraft(p, DRAFT, ok)],
  ];
  const ROUTES: typeof AGENT_ROUTES = [
    ...PROJECT_ROUTES,
    ['listParts', ['getService', 'listProjects', 'listParts'], (h, ok) => h.listParts(new URLSearchParams('kind=block'), ok)],
    ['getPart', ['getService', 'listProjects', 'getPart'], (h, ok) => h.getPart('b1', ok)],
    ['consumers', ['getService', 'listProjects', 'consumers'], (h, ok) => h.consumers('b1', ok)],
    ['modelEfforts', ['getProvider'], (h, ok) => h.modelEfforts(new URLSearchParams('cli=claude-code'), ok)],
    ['projectTemplates', ['getService', 'allProjectTemplates'], (h, ok) => h.projectTemplates(ok)],
  ];

  /** A host that notes each service asked, and calls `during` while it answers. */
  function traced(during: (count: number) => void = () => {}) {
    const asked: string[] = [];
    const note = <T extends object>(services: T): T => new Proxy(services, {
      get: (target, name: string) => {
        const service = target[name as keyof T];
        if (typeof service !== 'function' || name === 'peekModelList') return service;
        return (...args: unknown[]) => { asked.push(name); during(asked.length); return service(...args); };
      },
    });
    const { deps, service } = makeDeps();
    return { asked, host: createAnnexManagedReadsHost(note({ ...deps, getService: async () => note(service) })) };
  }

  it.each(ROUTES)('%s asks its services in order, and stops at whichever access ends in', async (_name, services, ask) => {
    const paired = traced();
    expect((await ask(paired.host, () => true)).status).toBe(200);
    expect(paired.asked).toEqual(services);
    for (let last = 0; last <= services.length; last++) {
      let still = last > 0;
      const { host, asked } = traced((count) => { if (count === last) still = false; });
      expect(await ask(host, () => still)).toEqual(REVOKED);
      // The library and the projects are asked for at the same time.
      const together = services[last - 1] === 'getService' && services[last] === 'listProjects' ? 1 : 0;
      expect(asked).toEqual(services.slice(0, last + together));
    }
  });

  it.each(PROJECT_ROUTES)('%s refuses a project it cannot read or does not have', async (_name, _services, ask) => {
    for (const bad of ['..%2Fetc', '%E0%A4%A', '']) expect(await ask(makeDeps().host, () => true, bad)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await ask(makeDeps().host, () => true, 'proj_gone')).toEqual({ status: 404, body: { error: 'project_not_found' } });
  });

  it.each(AGENT_ROUTES)('%s refuses an agent it cannot read, does not have, or that is deleted', async (_name, _services, ask) => {
    for (const bad of ['..%2Fetc', '%E0%A4%A', '']) expect(await ask(makeDeps().host, () => true, undefined, bad)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    const missing = { status: 404, body: { error: 'agent_not_found' } };
    expect(await ask(makeDeps().host, () => true, undefined, 'agent_gone')).toEqual(missing);
    const deleted = makeDeps({ getDurableConfig: vi.fn(async () => ({ ...AGENT, disposedAt: '2026-12-01T00:00:00.000Z' })) });
    expect(await ask(deleted.host, () => true)).toEqual(missing);
  });

  it('previews without the provider or the running copy when those cannot be found', async () => {
    const lost = vi.fn(async () => { throw new Error('gone'); });
    const { host, deps } = makeDeps({ resolveOrchestrator: lost, runningSnapshotFor: lost });
    const { status, body } = await host.preview(PROJECT.id, AGENT.id, {}, () => true);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('preview.running');
    expect(vi.mocked(deps.previewManagedSetup).mock.calls[0][0]).toMatchObject({ projectPath: PROJECT.path, provider: undefined });
  });

  it('does not add the running copy to a preview of another setup', async () => {
    const { host, deps } = makeDeps();
    expect((await host.preview(PROJECT.id, AGENT.id, { setup: DRAFT.setup }, () => true)).body).not.toHaveProperty('preview.running');
    expect(deps.runningSnapshotFor).not.toHaveBeenCalled();
    expect(vi.mocked(deps.previewManagedSetup).mock.calls[0][0]).not.toHaveProperty('projectOwnFrom');
  });

  it.each([
    [null], [{ setup: null }], [{ setup: DRAFT.setup, name: 'x' }], [{ setup: { blocks: ['b1'], skills: [] } }], [{ setup: { ...DRAFT.setup, blocks: 'b1' } }],
    [{ setup: { ...DRAFT.setup, blocks: ['../b'] } }], [{ setup: { ...DRAFT.setup, templateId: '../t' } }], [{ setup: { ...DRAFT.setup, extra: [] } }],
    [{ setup: { ...DRAFT.setup, blocks: Array(201).fill('b1') } }],
  ])('refuses the setup %j before asking anything', async (body) => {
    const { host, asked } = traced();
    expect(await host.preview(PROJECT.id, AGENT.id, body, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    if (body?.setup !== DRAFT.setup) expect(await host.previewDraft(PROJECT.id, { ...DRAFT, setup: body?.setup }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(asked).toEqual([]);
  });

  it('pages through parts, and says when there are no more', async () => {
    const { host } = makeDeps();
    const next = async (query: string) => ((await host.listParts(new URLSearchParams(`kind=block&${query}`), () => true)).body as { next: number | null }).next;
    const { total } = (await host.listParts(new URLSearchParams('kind=block'), () => true)).body as { total: number };
    expect(await next(`offset=0&limit=${total}`)).toBeNull();
    expect(await next(`offset=${total}`)).toBeNull();
    expect(await next('offset=99999999')).toBeNull();
    for (const query of ['offset=01', 'offset=9007199254740993', 'offset=-1', 'offset=', 'limit=1.5']) {
      expect(await host.listParts(new URLSearchParams(`kind=block&${query}`), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
    }
  });

  it.each(['getPart', 'consumers'] as const)('%s refuses a part id that is a trap, broken or missing', async (route) => {
    const { host, asked } = traced();
    for (const id of ['constructor', 'a..b', '%E0%A4%A', '']) expect(await host[route](id, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(asked).toEqual([]);
  });

  it('previews with the CLI the agent uses', async () => {
    const { host, deps } = makeDeps({ getDurableConfig: vi.fn(async () => ({ ...AGENT, orchestrator: 'codex-cli' })) });
    await host.preview(PROJECT.id, AGENT.id, undefined, () => true);
    expect(deps.resolveOrchestrator).toHaveBeenCalledWith(PROJECT.path, 'codex-cli');
  });

  it('refuses a draft without a usable name, or whose CLI is not here', async () => {
    for (const name of [undefined, '', 5, 'x'.repeat(201)]) {
      expect(await makeDeps().host.previewDraft(PROJECT.id, { ...DRAFT, name }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(await makeDeps().host.previewDraft(PROJECT.id, { ...DRAFT, settings: { orchestrator: 'codex-cli' } }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    const { host, deps } = makeDeps();
    expect((await host.previewDraft(PROJECT.id, { ...DRAFT, name: '  ', settings: { model: 'default', effort: 'high' } }, () => true)).status).toBe(200);
    const [{ agent, projectOwnFrom }] = vi.mocked(deps.previewManagedSetup).mock.calls[0];
    expect(agent).toMatchObject({ id: 'new-agent', name: 'new-agent', effort: 'high' });
    expect(agent).not.toHaveProperty('model');
    expect(projectOwnFrom).toBe(PROJECT.path);
  });

  it('throws on a failure that is not the library\'s own', async () => {
    const lost = vi.fn(async () => { throw new Error('EACCES'); });
    await expect(makeDeps({ projectPartsInventory: lost }).host.projectParts(PROJECT.id, () => true)).rejects.toThrow('EACCES');
    expect(await makeDeps({ checkTemplateSettings: lost }).host.previewDraft(PROJECT.id, DRAFT, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });
});
