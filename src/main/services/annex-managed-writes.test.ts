import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup } from '../../shared/managed-agents-types';

const realEnv = vi.hoisted(() => ({
  userData: '',
  stateDir: '',
  service: null as unknown as import('./managed-agents/service').ManagedAgentsService,
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => realEnv.userData || os.tmpdir(),
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./git-exclude-manager', () => ({ addExclusions: vi.fn(async () => {}), replaceExclusions: vi.fn(async () => {}) }));
vi.mock('./agent-system', () => ({
  resolveOrchestrator: async (_projectPath: string, cli?: string) => ({
    id: cli ?? 'claude-code',
    displayName: 'Claude Code',
    checkAvailability: async () => ({ available: true }),
    conventions: {
      configDir: '.claude',
      skillsDir: 'skills',
      mcpConfigFile: '.mcp.json',
      legacyInstructionsFile: 'CLAUDE.md',
      settingsFormat: 'json',
    },
    getContextWindowOptions: vi.fn(async () => ({ configurable: false, choices: [] })),
    readInstructions: async (worktree: string) => {
      const file = path.join(worktree, 'CLAUDE.md');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    },
    writeInstructions: vi.fn(async () => {}),
  }),
}));
vi.mock('./managed-agents/index', () => ({
  managedAgents: () => realEnv.service,
}));
vi.mock('./managed-agents/state-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./managed-agents/state-store')>()),
  managedStateDir: () => realEnv.stateDir,
}));

import * as agentConfig from './agent-config';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { carriedAgentGrants, templateLayerGrants } from './agent-grants-service';
import { createAssetCatalogStore } from './asset-catalog/store';
import { applyManagedSettings, convertToManaged, createManagedAgent, prepareManagedAgentCreation } from './managed-agents/agents';
import { withSwitchLock } from './managed-agents/auto-migrate';
import projectManagerText from './managed-agents/legacy-persona-text/project-manager.md';
import { previewSwitchToPlain, switchToPlain, type PlainDeps } from './managed-agents/plain';
import { createManagedAgentsService, ManagedError, ManagedPartCreationError, type ManagedAgentsService } from './managed-agents/service';
import { createManagedStateStore } from './managed-agents/state-store';
import { withSettingsSurface } from './settings-audit';
import {
  createAnnexManagedWritesHost,
  MANAGED_PARITY_COMMITTED_ERROR,
  mapManagedWriteError,
  sanitizeManagedErrorMessage,
} from './annex-managed-writes';
import {
  addRemoteProjectPart,
  addRemoteProjectTemplate,
  applyRemoteManagedSettings,
  convertRemoteAgentToManaged,
  createRemoteManagedAgent,
  createRemoteManagedPart,
  createRemoteTemplateFromAgent,
  deleteRemoteManagedPart,
  deleteRemoteManagedTemplate,
  forkRemoteManagedPart,
  keepRemoteProjectPart,
  keepRemoteProjectTemplate,
  removeRemotePersonaCopies,
  restoreRemotePartRevision,
  reviewRemoteProjectPart,
  reviewRemoteProjectTemplate,
  setRemoteClubhouseFeatures,
  unmanageRemoteAgent,
  updateRemoteManagedPart,
  updateRemoteProjectPart,
  updateRemoteProjectTemplate,
  type ManagedWritesTransport,
} from './annex-managed-writes-client';

function makeAgent(id: string, name: string, projectPath: string, managed?: ManagedAgentSetup): DurableAgentConfig {
  return {
    id,
    name,
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    worktreePath: path.join(projectPath, '.clubhouse', 'agents', id),
    ...(managed && { managed }),
  };
}

describe('annex-managed-writes host & client (PR 1: library & template writes, #4662)', () => {
  let tmpDir: string;
  let projectPath: string;
  let projects: Project[];
  let agents: Map<string, DurableAgentConfig>;
  let service: ManagedAgentsService;
  let changedCalls: number;
  let host: ReturnType<typeof createAnnexManagedWritesHost>;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-managed-writes-'));
    projectPath = path.join(tmpDir, 'repo-alpha');
    await fsp.mkdir(projectPath, { recursive: true });
    projects = [{ id: 'proj-1', name: 'Alpha', path: projectPath }];
    agents = new Map();
    changedCalls = 0;

    const catalog = createAssetCatalogStore({ dir: path.join(tmpDir, 'catalog') });
    const state = createManagedStateStore(path.join(tmpDir, 'state'));
    service = createManagedAgentsService({
      catalog,
      state,
      listProjects: async () => projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
      listAgents: async (pp) => (pp === projectPath ? [...agents.values()] : []),
      getAgent: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      setManagedSetup: async (pp, id, setup) => {
        if (pp !== projectPath) throw new Error('Unknown project');
        const current = agents.get(id);
        if (!current) throw new AgentNotFoundError();
        if (setup) current.managed = structuredClone(setup);
        else delete current.managed;
      },
      isRunning: () => false,
      onChanged: () => { changedCalls += 1; },
    });

    host = createAnnexManagedWritesHost({
      getService: async () => service,
      listProjects: async () => projects,
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
    });
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const asRemoteHuman = <T>(fn: () => Promise<T>) => withSettingsSurface('annex_desktop', 'peer-fp-1', fn);

  it('creates, updates, forks, restores revisions and deletes parts against the real service with verbatim text and projectId-mapped consumers', async () => {
    const createRes = await asRemoteHuman(() => host.createPart({
      name: 'House Style',
      description: 'Keep prose crisp — preserve verbatim symbols <> & "quotes".',
      content: { kind: 'block', content: 'Always verify exact head SHA.' },
    }, () => true));
    expect(createRes.status).toBe(200);
    const created = (createRes.body as { part: { id: string; name: string; description: string; revision: number; usedBy: unknown[] } }).part;
    expect(created.name).toBe('House Style');
    expect(created.description).toBe('Keep prose crisp — preserve verbatim symbols <> & "quotes".');
    expect(created.revision).toBe(1);

    // Attach the part to an agent so usedBy maps projectPath -> projectId (never leaking projectPath)
    agents.set('agent-1', makeAgent('agent-1', 'Ada', projectPath, {
      version: 1,
      blocks: [created.id],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
    }));

    // Update content -> rev 2
    const updateRes = await asRemoteHuman(() => host.updatePart(created.id, {
      expectedRevision: 1,
      expectedName: 'House Style',
      expectedDescription: 'Keep prose crisp — preserve verbatim symbols <> & "quotes".',
      description: 'Updated description',
      content: { kind: 'block', content: 'Revision two content.' },
    }, () => true));
    expect(updateRes.status).toBe(200);
    const updated = (updateRes.body as { part: { revision: number; usedBy: Array<Record<string, unknown>> } }).part;
    expect(updated.revision).toBe(2);
    expect(updated.usedBy).toEqual([expect.objectContaining({ projectId: 'proj-1', agentId: 'agent-1', agentName: 'Ada' })]);
    expect(updated.usedBy[0]).not.toHaveProperty('projectPath');

    // Stale expectedRevision -> 409 stale
    const staleRes = await asRemoteHuman(() => host.updatePart(created.id, {
      expectedRevision: 1,
      description: 'Stale edit',
    }, () => true));
    expect(staleRes.status).toBe(409);
    expect((staleRes.body as { error: string }).error).toBe('stale');

    // Restore revision 1 over revision 2 -> rev 3
    const restoreRes = await asRemoteHuman(() => host.restorePartRevision(created.id, {
      revision: 1,
      expectedRevision: 2,
    }, () => true));
    expect(restoreRes.status).toBe(200);
    expect((restoreRes.body as { part: { revision: number } }).part.revision).toBe(3);
    expect((await service.getPart(created.id)).content).toEqual({ kind: 'block', content: 'Always verify exact head SHA.' });

    // Library-only fork with custom name
    const forkLibRes = await asRemoteHuman(() => host.forkPart(created.id, { name: 'Custom Fork' }, () => true));
    expect(forkLibRes.status).toBe(200);
    const forkedLib = (forkLibRes.body as { part: { id: string; name: string; forkedFrom?: string } }).part;
    expect(forkedLib.name).toBe('Custom Fork');
    expect(forkedLib.forkedFrom).toBe(created.id);

    // Agent-attached fork switches agent-1's setup to the new copy
    const forkAgentRes = await asRemoteHuman(() => host.forkPart(created.id, {
      agent: { projectId: 'proj-1', agentId: 'agent-1' },
    }, () => true));
    expect(forkAgentRes.status).toBe(200);
    const forkedForAgent = (forkAgentRes.body as { part: { id: string } }).part;
    expect(agents.get('agent-1')?.managed?.blocks).toEqual([forkedForAgent.id]);

    // Re-attach original to agent-1 and delete with mode 'copy'
    agents.get('agent-1')!.managed!.blocks = [created.id];
    const deleteRes = await asRemoteHuman(() => host.deletePart(created.id, { expectedRevision: 3, mode: 'copy' }, () => true));
    expect(deleteRes).toEqual({ status: 200, body: { deleted: true } });
    // Agent received its own copy instead of the deleted part
    const copyId = agents.get('agent-1')?.managed?.blocks[0];
    expect(copyId).toBeTruthy();
    expect(copyId).not.toBe(created.id);
    await expect(service.getPart(created.id)).rejects.toThrow();
  });

  it('tells a remote caller what a part-way delete left, in the words a local one gets (#5393)', async () => {
    const part = await asRemoteHuman(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'text' } }));
    // Listed under another key, so the setup write finds no such agent and fails.
    agents.set('listed-only', makeAgent('agent-1', 'Ada', projectPath, { version: 1, blocks: [part.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }));
    const dispatch: ManagedWritesTransport = async (_fp, _method, urlPath, body) => {
      const id = urlPath.slice('/api/v1/app/managed-library/parts/'.length, -'/delete'.length);
      const reply = await asRemoteHuman(() => host.deletePart(id, body, () => true));
      expect(reply).toMatchObject({ status: 500, body: { error: 'failed' } });
      return { status: reply.status, body: Buffer.from(JSON.stringify(reply.body)) };
    };

    await expect(deleteRemoteManagedPart(dispatch, 'fp-1', part.id, { expectedRevision: part.revision, mode: 'remove' }))
      .rejects.toThrow(new Error('Rules was deleted from the library, but the cleanup didn\'t finish. Not updated: Ada. It\'s skipped when they start.'));
  });

  it('maps a ManagedError and its subclasses whatever the build names the classes (#5393)', () => {
    const subclass = new ManagedPartCreationError({ partId: 'asset-1', revision: 1, catalog: 'committed', metadata: 'not_saved', unfinishedStage: 'metadata', recovery: 'Read it by id.' });
    expect(mapManagedWriteError(subclass)).toEqual({ status: 500, body: { error: 'failed', message: subclass.message } });

    const name = Object.getOwnPropertyDescriptor(ManagedError, 'name')!;
    Object.defineProperty(ManagedError, 'name', { value: 'a', configurable: true });
    try {
      expect(mapManagedWriteError(new ManagedError('stale'))).toEqual({ status: 409, body: { error: 'stale' } });
    } finally {
      Object.defineProperty(ManagedError, 'name', name);
    }
    expect(mapManagedWriteError(Object.assign(new Error('disk full'), { code: 'failed' }))).toBeNull();
  });

  it('creates a template from a managed agent and deletes custom templates while refusing built-ins and non-managed agents', async () => {
    agents.set('agent-plain', makeAgent('agent-plain', 'Plain', projectPath));
    agents.set('agent-managed', makeAgent('agent-managed', 'Managed', projectPath, {
      version: 1,
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
    }));
    agents.set('agent-disposed', {
      ...makeAgent('agent-disposed', 'Gone', projectPath, { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }),
      disposedAt: '2026-01-02T00:00:00.000Z',
    });

    // Plain agent -> 400 not_managed
    const plainRes = await asRemoteHuman(() => host.templateFromAgent('proj-1', 'agent-plain', { name: 'Nope' }, () => true));
    expect(plainRes.status).toBe(400);
    expect((plainRes.body as { error: string }).error).toBe('not_managed');

    // Disposed agent -> 404 agent_not_found
    const disposedRes = await asRemoteHuman(() => host.templateFromAgent('proj-1', 'agent-disposed', { name: 'Nope' }, () => true));
    expect(disposedRes).toEqual({ status: 404, body: { error: 'agent_not_found' } });

    // Managed agent -> 200 template
    const tplRes = await asRemoteHuman(() => host.templateFromAgent('proj-1', 'agent-managed', {
      name: 'Release Helper',
      description: 'Saved from Ada',
    }, () => true));
    expect(tplRes.status).toBe(200);
    const tpl = (tplRes.body as { template: { id: string; name: string; description: string } }).template;
    expect(tpl.name).toBe('Release Helper');
    expect(tpl.description).toBe('Saved from Ada');

    // Reject non-empty body on deleteTemplate
    const badDel = await asRemoteHuman(() => host.deleteTemplate(tpl.id, { extra: true }, () => true));
    expect(badDel).toEqual({ status: 400, body: { error: 'invalid_body' } });

    // Built-in template delete -> 403 builtin_read_only
    const builtinDel = await asRemoteHuman(() => host.deleteTemplate('builtin-template-helper', undefined, () => true));
    expect(builtinDel.status).toBe(403);
    expect((builtinDel.body as { error: string }).error).toBe('builtin_read_only');

    // Custom template delete -> 200
    const delRes = await asRemoteHuman(() => host.deleteTemplate(tpl.id, undefined, () => true));
    expect(delRes).toEqual({ status: 200, body: { deleted: true } });
    await expect(service.getTemplate(tpl.id)).rejects.toThrow();
  });

  it('rejects unknown keys, remote-supplied actor/source, invalid IDs, and secret values', async () => {
    // Rejects remote-supplied actor
    expect(await asRemoteHuman(() => host.createPart({
      name: 'Spoofed',
      actor: 'Dispatcher',
      content: { kind: 'block', content: 'hi' },
    }, () => true))).toEqual({ status: 400, body: { error: 'invalid_body' } });

    // Rejects remote-supplied source/projectHash
    expect(await asRemoteHuman(() => host.createPart({
      name: 'Spoofed',
      source: { kind: 'project', projectId: 'proj-1', key: 'block:x' },
      content: { kind: 'block', content: 'hi' },
    }, () => true))).toEqual({ status: 400, body: { error: 'invalid_body' } });

    // Rejects invalid part ID traversal
    expect(await asRemoteHuman(() => host.updatePart('../etc', { expectedRevision: 1 }, () => true)))
      .toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await asRemoteHuman(() => host.deleteTemplate('../etc', undefined, () => true)))
      .toEqual({ status: 400, body: { error: 'invalid_id' } });

    // Rejects MCP literal env values (same gate as local catalog)
    const mcpSecretRes = await asRemoteHuman(() => host.createPart({
      name: 'Bad MCP',
      content: {
        kind: 'mcp',
        serverKey: 'bad-srv',
        transport: 'stdio',
        command: 'node',
        env: { API_TOKEN: 'secret-value' },
      },
    }, () => true));
    expect(mcpSecretRes.status).toBe(400);
    expect((mcpSecretRes.body as { error: string }).error).toBe('invalid');
  });

  it('enforces revocation BEFORE write, MID-AWAIT before commit (no writes), and AFTER commit (409 committed with completed follow-through)', async () => {
    // 1. Revoked BEFORE write -> 403, zero writes
    expect(await asRemoteHuman(() => host.createPart({
      name: 'Never Written',
      content: { kind: 'block', content: 'x' },
    }, () => false))).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(await service.listParts('block')).toEqual([]);

    // 2. Revoked MID-AWAIT before catalog commit (during listProjects / before commitIndex) -> 403, zero writes
    let allowed = true;
    const midAwaitHost = createAnnexManagedWritesHost({
      getService: async () => service,
      listProjects: async () => {
        allowed = false;
        return projects;
      },
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
    });
    const midRes = await asRemoteHuman(() => midAwaitHost.createPart({
      name: 'Mid Await Revoked',
      content: { kind: 'block', content: 'should not persist' },
    }, () => allowed));
    expect(midRes).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(await service.listParts('block')).toEqual([]);

    // 3. Revoked AFTER commit on createPart: follow-through (metadata + changed()) completes, response is 409 committed
    let postAllowed = true;
    const origCreatePart = service.createPart.bind(service);
    const wrappedService: ManagedAgentsService = {
      ...service,
      createPart: async (input, beforeCommit, precondition) => {
        const wrappedPrecondition = precondition ? {
          ...precondition,
          catalog: precondition.catalog ? {
            ...precondition.catalog,
            committed: (entry: Parameters<NonNullable<NonNullable<typeof precondition.catalog>['committed']>>[0]) => {
              precondition.catalog?.committed?.(entry);
              // Connection drops immediately after the catalog index rename succeeds.
              postAllowed = false;
            },
          } : undefined,
        } : undefined;
        return origCreatePart(input, beforeCommit, wrappedPrecondition);
      },
    };
    const postCommitHost = createAnnexManagedWritesHost({
      getService: async () => wrappedService,
      listProjects: async () => projects,
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
    });
    const beforeChanged = changedCalls;
    const postRes = await asRemoteHuman(() => postCommitHost.createPart({
      name: 'Committed Before Drop',
      description: 'Metadata must still be saved',
      content: { kind: 'block', content: 'persisted' },
    }, () => postAllowed));
    expect(postRes).toEqual({
      status: 409,
      body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true },
    });
    expect(changedCalls).toBeGreaterThan(beforeChanged);
    const listed = await service.listParts('block');
    expect(listed).toHaveLength(1);
    expect(listed[0].name).toBe('Committed Before Drop');
    expect(listed[0].description).toBe('Metadata must still be saved');

    // 4. Ordinary error combined with !authorized() AFTER commit -> 409 committed (never 403)
    let errAllowed = true;
    const errAfterCommitHost = createAnnexManagedWritesHost({
      getService: async () => ({
        ...service,
        deleteTemplate: async (_id, precondition) => {
          precondition?.check();
          precondition?.atomicCommitted?.('{}');
          errAllowed = false;
          throw new Error('audit flush failed');
        },
      }),
      listProjects: async () => projects,
      getDurableConfig: async () => null,
    });
    const errRes = await asRemoteHuman(() => errAfterCommitHost.deleteTemplate('tpl-1', undefined, () => errAllowed));
    expect(errRes).toEqual({
      status: 409,
      body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true },
    });
  });

  it('redacts host paths and secrets in ManagedError messages and enforces reply byte cap', async () => {
    const clean = sanitizeManagedErrorMessage('Failed at /Users/alice/private/secret.txt with token ghp_123456789012345678901234567890123456');
    expect(clean).not.toContain('/Users/alice');
    expect(clean).not.toContain('ghp_1234567890');
    expect(clean).toContain('.../secret.txt');
    expect(clean).toContain('<redacted>');

    const errorHost = createAnnexManagedWritesHost({
      getService: async () => ({
        ...service,
        deleteTemplate: async () => {
          throw new ManagedError('invalid', 'Bad file at /Users/alice/repo/secret.md with sk-ant-api03-secretvalue12345678901234567890');
        },
      }),
      listProjects: async () => projects,
      getDurableConfig: async () => null,
    });
    const errReply = await asRemoteHuman(() => errorHost.deleteTemplate('tpl-1', undefined, () => true));
    expect(errReply.status).toBe(400);
    const body = errReply.body as { error: string; message: string };
    expect(body.error).toBe('invalid');
    expect(body.message).not.toContain('/Users/alice');
    expect(body.message).not.toContain('sk-ant-api03');

    // Reply byte cap -> 413 response_too_large
    const tinyHost = createAnnexManagedWritesHost({
      getService: async () => service,
      listProjects: async () => projects,
      getDurableConfig: async () => null,
      maxResponseBytes: 32,
    });
    const capped = await asRemoteHuman(() => tinyHost.createPart({
      name: 'Big Reply',
      content: { kind: 'block', content: 'hello' },
    }, () => true));
    expect(capped).toEqual({ status: 413, body: { error: 'response_too_large' } });
  });

  it('validates client responses, surfaces 409 committed and rejects leaked projectPath or invalid IDs', async () => {
    const dispatch: ManagedWritesTransport = async (_fp, method, urlPath, body) => {
      let reply;
      if (method === 'POST' && urlPath === '/api/v1/app/managed-library/parts') {
        reply = await asRemoteHuman(() => host.createPart(body, () => true));
      } else if (method === 'PATCH' && urlPath.startsWith('/api/v1/app/managed-library/parts/')) {
        const id = urlPath.slice('/api/v1/app/managed-library/parts/'.length);
        reply = await asRemoteHuman(() => host.updatePart(id, body, () => true));
      } else if (method === 'POST' && urlPath.endsWith('/fork')) {
        const id = urlPath.slice('/api/v1/app/managed-library/parts/'.length, -'/fork'.length);
        reply = await asRemoteHuman(() => host.forkPart(id, body, () => true));
      } else if (method === 'POST' && urlPath.endsWith('/restore-revision')) {
        const id = urlPath.slice('/api/v1/app/managed-library/parts/'.length, -'/restore-revision'.length);
        reply = await asRemoteHuman(() => host.restorePartRevision(id, body, () => true));
      } else if (method === 'POST' && urlPath.endsWith('/delete')) {
        const id = urlPath.slice('/api/v1/app/managed-library/parts/'.length, -'/delete'.length);
        reply = await asRemoteHuman(() => host.deletePart(id, body, () => true));
      } else if (method === 'DELETE' && urlPath.startsWith('/api/v1/app/managed-library/templates/')) {
        const id = urlPath.slice('/api/v1/app/managed-library/templates/'.length);
        reply = await asRemoteHuman(() => host.deleteTemplate(id, body, () => true));
      } else if (method === 'POST' && urlPath.endsWith('/managed/template-from-agent')) {
        const m = /^\/api\/v1\/projects\/([^/]+)\/agents\/([^/]+)\/managed\/template-from-agent$/.exec(urlPath)!;
        reply = await asRemoteHuman(() => host.templateFromAgent(m[1], m[2], body, () => true));
      } else {
        throw new Error(`Unexpected route ${method} ${urlPath}`);
      }
      return { status: reply.status, body: Buffer.from(JSON.stringify(reply.body)) };
    };

    const part = await createRemoteManagedPart(dispatch, 'fp-1', {
      name: 'Client Block',
      content: { kind: 'block', content: 'v1' },
    });
    const updated = await updateRemoteManagedPart(dispatch, 'fp-1', part.id, {
      expectedRevision: 1,
      content: { kind: 'block', content: 'v2' },
    });
    expect(updated.revision).toBe(2);
    const restored = await restoreRemotePartRevision(dispatch, 'fp-1', part.id, { revision: 1, expectedRevision: 2 });
    expect(restored.revision).toBe(3);
    const forked = await forkRemoteManagedPart(dispatch, 'fp-1', part.id, { name: 'Forked Client' });
    expect(forked.name).toBe('Forked Client');
    await deleteRemoteManagedPart(dispatch, 'fp-1', forked.id, { expectedRevision: 1, mode: 'remove' });

    agents.set('a1', makeAgent('a1', 'Ada', projectPath, { version: 1, blocks: [part.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }));
    const tpl = await createRemoteTemplateFromAgent(dispatch, 'fp-1', 'proj-1', 'a1', { name: 'From Ada' });
    expect(tpl.name).toBe('From Ada');
    await deleteRemoteManagedTemplate(dispatch, 'fp-1', tpl.id);

    // Client rejects invalid IDs before invoking transport
    const spyTransport = vi.fn<ManagedWritesTransport>();
    await expect(updateRemoteManagedPart(spyTransport, 'fp-1', '../bad', { expectedRevision: 1 })).rejects.toThrow('Invalid partId');
    await expect(deleteRemoteManagedTemplate(spyTransport, 'fp-1', '../bad')).rejects.toThrow('Invalid templateId');
    expect(spyTransport).not.toHaveBeenCalled();

    // Client surfaces 409 committed explicitly
    const committedTransport: ManagedWritesTransport = async () => ({
      status: 409,
      body: Buffer.from(JSON.stringify({ error: MANAGED_PARITY_COMMITTED_ERROR, committed: true })),
    });
    await expect(deleteRemoteManagedTemplate(committedTransport, 'fp-1', 'tpl-1'))
      .rejects.toThrow(MANAGED_PARITY_COMMITTED_ERROR);

    // Client rejects response leaking projectPath in usedBy
    const leakyTransport: ManagedWritesTransport = async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({
        part: {
          ...part,
          usedBy: [{ projectId: 'proj-1', projectPath: '/Users/secret', projectName: 'P', agentId: 'a1', agentName: 'A', color: 'blue', running: false }],
        },
      })),
    });
    await expect(createRemoteManagedPart(leakyTransport, 'fp-1', { name: 'X', content: { kind: 'block', content: 'y' } }))
      .rejects.toThrow('Invalid create managed part response');
  });

  it('handles PR 2 agent creation, switching, unmanage, apply-settings (including model:null), clubhouse-features and persona-copies with real hooks, real 403/409 revocation and worktree cleanup', async () => {
    const realRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-managed-real-pr2-'));
    const realUserData = path.join(realRoot, 'userData');
    const realStateDir = path.join(realRoot, 'state');
    const realRepo = path.join(realRoot, 'git-repo');
    await fsp.mkdir(realUserData, { recursive: true });
    await fsp.mkdir(realStateDir, { recursive: true });
    await fsp.mkdir(realRepo, { recursive: true });
    realEnv.userData = realUserData;
    realEnv.stateDir = realStateDir;

    // Initialize a real git repository so createDurable runs real git worktree add + cleanup.
    execFileSync('git', ['init', '-b', 'main'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepo, stdio: 'ignore' });
    await fsp.writeFile(path.join(realRepo, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepo, stdio: 'ignore' });

    const realProjects: Project[] = [{ id: 'proj-real', name: 'RealRepo', path: realRepo }];
    let realBroadcasts = 0;
    let onServiceChanged: (() => void) | undefined;

    const realCatalog = createAssetCatalogStore({ dir: path.join(realRoot, 'catalog') });
    const realState = createManagedStateStore(realStateDir);
    const realService = createManagedAgentsService({
      catalog: realCatalog,
      state: realState,
      listProjects: async () => realProjects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
      listAgents: (pp) => agentConfig.listDurable(pp),
      getAgent: (pp, id) => agentConfig.getDurableConfig(pp, id),
      setManagedSetup: (pp, id, setup, precondition) => (
        precondition
          ? agentConfig.setManagedSetup(pp, id, setup, precondition)
          : agentConfig.setManagedSetup(pp, id, setup)
      ),
      isRunning: () => false,
      onChanged: () => { onServiceChanged?.(); },
    });
    realEnv.service = realService;
    await realService.ensureBuiltins();

    const plainDeps: PlainDeps = {
      service: realService,
      getAgent: (pp, id) => agentConfig.getDurableConfig(pp, id),
      providerFor: async () => ({
        id: 'claude-code',
        displayName: 'Claude Code',
        conventions: {
          configDir: '.claude',
          skillsDir: 'skills',
          mcpConfigFile: '.mcp.json',
          legacyInstructionsFile: 'CLAUDE.md',
          settingsFormat: 'json',
        },
        readInstructions: async (wt: string) => {
          const file = path.join(wt, 'CLAUDE.md');
          return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        },
      }) as never,
      deliveredInstructions: () => undefined,
    };

    let clockMs = 1_700_000_000_000;
    const pr2Host = createAnnexManagedWritesHost({
      getService: async () => realService,
      listProjects: async () => realProjects,
      getDurableConfig: (pp, id) => agentConfig.getDurableConfig(pp, id),
      prepareManagedAgentCreation: (pp, input) => prepareManagedAgentCreation(pp, input),
      createManagedAgent: (pp, input, prepared, commitHooks) => createManagedAgent(pp, input, undefined, prepared, commitHooks),
      withSwitchLock: (id, fn) => withSwitchLock(id, fn),
      convertToManaged: (pp, id, opts, commitHooks) => convertToManaged(pp, id, opts, commitHooks),
      switchPlain: (pp, id, choice, pre) => switchToPlain(plainDeps, pp, id, choice, pre),
      applyManagedSettings: (pp, id, settings, pre, agentPre) => applyManagedSettings(pp, id, settings, pre, agentPre),
      setClubhouseFeatures: (pp, id, on, pre) => agentConfig.setClubhouseFeatures(pp, id, on, pre),
      broadcastManagedChanged: async () => { realBroadcasts += 1; },
      now: () => clockMs,
    });

    try {
      // 1a. createAgent: creates real durable agent with object-target grants & worktree, strips worktreePath, honors peer-scoped creationRequestId with conflict detection & TTL
      const createRes = await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'Nova',
        color: 'cyan',
        creationRequestId: 'req-create-1',
        settings: {
          model: 'claude-sonnet-4-6',
          effort: 'high',
          grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }],
        },
      }, () => true, 'peer-a'));
      expect(createRes.status).toBe(200);
      const nova = (createRes.body as { agent: DurableAgentConfig }).agent;
      expect(nova.name).toBe('Nova');
      expect(nova).not.toHaveProperty('worktreePath');
      expect(nova.managed?.version).toBe(1);
      expect(templateLayerGrants(nova.id)).toEqual([
        expect.objectContaining({ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }),
      ]);

      // Retrying from the same peer with identical body returns the same agent without creating a second one
      const retryRes = await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'Nova',
        color: 'cyan',
        creationRequestId: 'req-create-1',
        settings: {
          effort: 'high',
          model: 'claude-sonnet-4-6',
          grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }],
        },
      }, () => true, 'peer-a'));
      expect(retryRes.status).toBe(200);
      expect((retryRes.body as { agent: DurableAgentConfig }).agent.id).toBe(nova.id);
      expect((await agentConfig.listDurable(realRepo)).filter((a) => a.name === 'Nova')).toHaveLength(1);

      // Replaying the same creationRequestId from the same peer with differing name, color, or templateId returns 409
      expect(await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'DifferentName',
        color: 'cyan',
        creationRequestId: 'req-create-1',
        settings: { model: 'claude-sonnet-4-6', effort: 'high', grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] },
      }, () => true, 'peer-a'))).toEqual({ status: 409, body: { error: 'creation_request_conflict' } });
      expect(await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'Nova',
        color: 'rose',
        creationRequestId: 'req-create-1',
        settings: { model: 'claude-sonnet-4-6', effort: 'high', grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] },
      }, () => true, 'peer-a'))).toEqual({ status: 409, body: { error: 'creation_request_conflict' } });
      expect(await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'Nova',
        color: 'cyan',
        templateId: 'builtin-template-helper',
        creationRequestId: 'req-create-1',
        settings: { model: 'claude-sonnet-4-6', effort: 'high', grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] },
      }, () => true, 'peer-a'))).toEqual({ status: 409, body: { error: 'creation_request_conflict' } });

      // Different peer fingerprint using the same creationRequestId does NOT collide with peer-a
      const peerBRes = await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'PeerBAgent',
        color: 'teal',
        creationRequestId: 'req-create-1',
      }, () => true, 'peer-b'));
      expect(peerBRes.status).toBe(200);
      expect((peerBRes.body as { agent: DurableAgentConfig }).agent.id).not.toBe(nova.id);

      // After the 10-minute TTL expires, peer-a can reuse the same creationRequestId for a fresh creation
      clockMs += 10 * 60 * 1000;
      const afterTtlRes = await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'NovaAfterTtl',
        color: 'cyan',
        creationRequestId: 'req-create-1',
      }, () => true, 'peer-a'));
      expect(afterTtlRes.status).toBe(200);
      expect((afterTtlRes.body as { agent: DurableAgentConfig }).agent.id).not.toBe(nova.id);

      // Rejects unknown keys, >128 char creationRequestId, and malformed string grant targets
      expect((await asRemoteHuman(() => pr2Host.createAgent('proj-real', { name: 'X', color: 'cyan', managed: false }, () => true, 'peer-a'))).status).toBe(400);
      expect((await asRemoteHuman(() => pr2Host.createAgent('proj-real', { name: 'X', color: 'cyan', creationRequestId: 'r'.repeat(129) }, () => true, 'peer-a'))).status).toBe(400);
      expect((await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
        name: 'BadGrant',
        color: 'cyan',
        settings: { grants: [{ action: 'agent.read', target: 'connected', mode: 'allow' }] },
      }, () => true, 'peer-a'))).status).toBe(400);

      // 1b. createAgent real 403 mid-create (revoked right after git worktree add, before final ready commit): cleans up worktree + record
      let create403Allowed = true;
      let revokedWorktreePath: string | undefined;
      let worktreeExistedBeforeRevoke = false;
      const unsub403 = agentConfig.onDurableCreationEvent((ev) => {
        if (ev.stage === 'worktree_added' && ev.config?.name === 'RevokedMidWorktree') {
          revokedWorktreePath = ev.config.worktreePath;
          worktreeExistedBeforeRevoke = !!revokedWorktreePath && fs.existsSync(revokedWorktreePath);
          create403Allowed = false;
        }
      });
      try {
        const create403Res = await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
          name: 'RevokedMidWorktree',
          color: 'rose',
          creationRequestId: 'req-revoke-mid',
        }, () => create403Allowed));
        expect(create403Res).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      } finally {
        unsub403();
      }
      expect(revokedWorktreePath).toBeTruthy();
      expect(worktreeExistedBeforeRevoke).toBe(true);
      expect(fs.existsSync(revokedWorktreePath!)).toBe(false);
      expect((await agentConfig.listDurable(realRepo)).some((a) => a.name === 'RevokedMidWorktree')).toBe(false);

      // 1c. createAgent real 409 post-commit (revoked right after durable ready commit, before saveSetup): finishes setup & returns 409 committed
      let create409Allowed = true;
      const unsub409 = agentConfig.onAgentConfigChanged(() => {
        const snap = agentConfig.peekCachedDurableConfigs(realRepo);
        if (snap.state !== 'loaded') return;
        const created = snap.agents.find((a) => a.name === 'RevokedAfterCommit');
        if (created && !created.creation && !created.managed) {
          create409Allowed = false;
        }
      });
      try {
        const create409Res = await asRemoteHuman(() => pr2Host.createAgent('proj-real', {
          name: 'RevokedAfterCommit',
          color: 'amber',
        }, () => create409Allowed));
        expect(create409Res).toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
      } finally {
        unsub409();
      }
      const postCommitAgent = (await agentConfig.listDurable(realRepo)).find((a) => a.name === 'RevokedAfterCommit');
      expect(postCommitAgent).toBeDefined();
      expect(postCommitAgent?.managed?.version).toBe(1);

      // 2a. convertAgent real 403 (revoked at saveSetup commit precondition): stays unmanaged & cleans up made parts
      const plainOne = await asRemoteHuman(() => agentConfig.createDurable(realRepo, 'PlainOne', 'emerald', undefined, true, 'claude-code'));
      await fsp.writeFile(path.join(plainOne.worktreePath!, 'CLAUDE.md'), '# PlainOne instructions\n', 'utf8');
      const partsBeforeConvert403 = (await realService.listParts('block')).length;
      let convert403Allowed = true;
      const origSaveSetup = realService.saveSetup.bind(realService);
      const saveSetupSpy = vi.spyOn(realService, 'saveSetup').mockImplementationOnce(async (pp, id, setup, opts) => {
        convert403Allowed = false;
        return origSaveSetup(pp, id, setup, opts);
      });
      try {
        const convert403Res = await asRemoteHuman(() => pr2Host.convertAgent('proj-real', plainOne.id, { keep: true }, () => convert403Allowed));
        expect(convert403Res).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      } finally {
        saveSetupSpy.mockRestore();
      }
      expect((await agentConfig.getDurableConfig(realRepo, plainOne.id))?.managed).toBeUndefined();
      expect((await realService.listParts('block')).length).toBe(partsBeforeConvert403);

      // 2b. convertAgent real 409 post-commit (revoked right after saveSetup commits to agents.json): finishes follow-through & returns 409 committed
      let convert409Allowed = true;
      const unsubConvert409 = agentConfig.onAgentConfigChanged(() => {
        const current = agentConfig.peekCachedDurableConfig(realRepo, plainOne.id);
        if (current?.managed) convert409Allowed = false;
      });
      try {
        const convert409Res = await asRemoteHuman(() => pr2Host.convertAgent('proj-real', plainOne.id, { keep: true }, () => convert409Allowed));
        expect(convert409Res).toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
      } finally {
        unsubConvert409();
      }
      expect((await agentConfig.getDurableConfig(realRepo, plainOne.id))?.managed?.version).toBe(1);

      // 2c. convertAgent normal 200
      const plainTwo = await asRemoteHuman(() => agentConfig.createDurable(realRepo, 'PlainTwo', 'violet', undefined, true, 'claude-code'));
      expect((await asRemoteHuman(() => pr2Host.convertAgent('proj-real', plainTwo.id, { keep: true }, () => true))).status).toBe(200);
      expect((await agentConfig.getDurableConfig(realRepo, plainTwo.id))?.managed?.version).toBe(1);

      // 3. unmanageAgent: real 403 before commit + real 409 after commit + 200
      expect((await asRemoteHuman(() => pr2Host.unmanageAgent('proj-real', plainTwo.id, { restoreInstructions: true }, () => true))).status).toBe(400);
      const preview403 = await previewSwitchToPlain(plainDeps, realRepo, plainTwo.id);
      let unmanage403Allowed = true;
      const unmanageHost403 = createAnnexManagedWritesHost({
        getService: async () => realService,
        listProjects: async () => realProjects,
        getDurableConfig: async (pp, id) => {
          const found = await agentConfig.getDurableConfig(pp, id);
          unmanage403Allowed = false;
          return found;
        },
        switchPlain: (pp, id, choice, pre) => switchToPlain(plainDeps, pp, id, choice, pre),
      });
      expect(await asRemoteHuman(() => unmanageHost403.unmanageAgent('proj-real', plainTwo.id, { token: preview403.token }, () => unmanage403Allowed)))
        .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      // Also revoke INSIDE switchToPlain right before setManagedSetup commit
      let unmanageCommit403Allowed = true;
      const origUnmanage = realService.unmanage.bind(realService);
      const unmanageSpy = vi.spyOn(realService, 'unmanage').mockImplementationOnce(async (pp, id, pre) => {
        unmanageCommit403Allowed = false;
        return origUnmanage(pp, id, pre);
      });
      try {
        expect(await asRemoteHuman(() => pr2Host.unmanageAgent('proj-real', plainTwo.id, { token: preview403.token }, () => unmanageCommit403Allowed)))
          .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      } finally {
        unmanageSpy.mockRestore();
      }
      expect((await agentConfig.getDurableConfig(realRepo, plainTwo.id))?.managed?.version).toBe(1);

      const preview409 = await previewSwitchToPlain(plainDeps, realRepo, plainTwo.id);
      let unmanage409Allowed = true;
      const unsubUnmanage409 = agentConfig.onAgentConfigChanged(() => {
        const current = agentConfig.peekCachedDurableConfig(realRepo, plainTwo.id);
        if (current && !current.managed) unmanage409Allowed = false;
      });
      try {
        expect(await asRemoteHuman(() => pr2Host.unmanageAgent('proj-real', plainTwo.id, { token: preview409.token }, () => unmanage409Allowed)))
          .toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
      } finally {
        unsubUnmanage409();
      }
      expect((await agentConfig.getDurableConfig(realRepo, plainTwo.id))?.managed).toBeUndefined();

      // 4. applySettings: real model:null + effort:null reset matching local IPC, plus real 403 & 409
      expect((await agentConfig.getDurableConfig(realRepo, nova.id))?.model).toBe('claude-sonnet-4-6');
      expect((await agentConfig.getDurableConfig(realRepo, nova.id))?.effort).toBe('high');
      expect(await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, {
        settings: { model: null, effort: null, idleSleep: null, helperTemplateId: null },
      }, () => true))).toEqual({ status: 200, body: { applied: true } });
      const novaAfterReset = await agentConfig.getDurableConfig(realRepo, nova.id);
      expect(novaAfterReset?.model).toBeUndefined();
      expect(novaAfterReset?.effort).toBeUndefined();
      // Object-target grant & null-mode grant reset through applySettings (rejects string targets)
      expect(await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, {
        settings: {
          grants: [
            { action: 'project.read', target: { kind: 'project', project: 'own' }, mode: 'allow' },
            { action: 'agent.read', target: { kind: 'connected' }, mode: null },
          ],
        },
      }, () => true))).toEqual({ status: 200, body: { applied: true } });
      expect(templateLayerGrants(nova.id)).toEqual([
        expect.objectContaining({ action: 'project.read', target: { kind: 'project', project: 'own' }, mode: 'allow' }),
      ]);
      expect((await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, {
        settings: { grants: [{ action: 'project.read', target: 'own_project', mode: 'allow' }] },
      }, () => true))).status).toBe(400);
      expect((await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, { settings: { unknownField: 1 } }, () => true))).status).toBe(400);

      // Older partial writes retain explicit view rows; unreviewed null removals refuse whole.
      const view = { action: 'connection.read', target: { kind: 'self' }, mode: 'off' } as const;
      expect((await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, { settings: { grants: [view] } }, () => true))).status).toBe(200);
      for (const settings of [
        { idleSleep: null },
        { grants: [] },
        { grants: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' }] },
        { grants: [{ action: 'connection.manage', target: { kind: 'self' }, mode: null }] },
      ]) {
        expect((await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, { settings }, () => true))).status).toBe(200);
        expect(templateLayerGrants(nova.id)).toContainEqual(view);
      }
      const beforeViewRemoval = templateLayerGrants(nova.id);
      expect(await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, { settings: { model: 'should-not-save', grants: [{ ...view, mode: null }] } }, () => true))).toEqual({ status: 400, body: { error: 'invalid_body', message: 'Update Clubhouse on the other computer to change who can view connections.' } });
      expect(templateLayerGrants(nova.id)).toEqual(beforeViewRemoval);
      expect((await agentConfig.getDurableConfig(realRepo, nova.id))?.model).toBeUndefined();

      let apply403Allowed = true;
      const apply403Host = createAnnexManagedWritesHost({
        listProjects: async () => realProjects,
        getDurableConfig: (pp, id) => agentConfig.getDurableConfig(pp, id),
        applyManagedSettings: async (pp, id, settings, pre, agentPre) => {
          apply403Allowed = false;
          return applyManagedSettings(pp, id, settings, pre, agentPre);
        },
      });
      expect(await asRemoteHuman(() => apply403Host.applySettings('proj-real', nova.id, { settings: { effort: 'low' } }, () => apply403Allowed)))
        .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      expect((await agentConfig.getDurableConfig(realRepo, nova.id))?.effort).toBeUndefined();

      let apply409Allowed = true;
      const unsubApply409 = agentConfig.onAgentConfigChanged(() => {
        const current = agentConfig.peekCachedDurableConfig(realRepo, nova.id);
        if (current?.effort === 'medium') apply409Allowed = false;
      });
      try {
        expect(await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, { settings: { effort: 'medium' } }, () => apply409Allowed)))
          .toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
      } finally {
        unsubApply409();
      }
      expect((await agentConfig.getDurableConfig(realRepo, nova.id))?.effort).toBe('medium');

      // 5. setClubhouseFeatures: refuses managed (400), succeeds on plain (200), finishes broadcast on real 409 post-commit
      expect((await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-real', nova.id, { on: false }, () => true))).status).toBe(400);
      expect(await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-real', plainTwo.id, { on: false }, () => true)))
        .toEqual({ status: 200, body: { on: false } });
      expect(realBroadcasts).toBe(1);

      let cf409Allowed = true;
      const unsubCf409 = agentConfig.onAgentConfigChanged(() => {
        const current = agentConfig.peekCachedDurableConfig(realRepo, plainTwo.id);
        if (current && current.clubhouseFeatures !== false) cf409Allowed = false;
      });
      try {
        expect(await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-real', plainTwo.id, { on: true }, () => cf409Allowed)))
          .toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
      } finally {
        unsubCf409();
      }
      expect(realBroadcasts).toBe(2);

      // 6. removePersonaCopies: real 403 before catalog commit + real 409 after catalog commit
      const dupBlock = await asRemoteHuman(() => realService.createPart({
        name: 'Repeated Persona',
        description: 'Has two copies',
        content: { kind: 'block', content: `Intro\n\n${projectManagerText}\n\n${projectManagerText}` },
      }));
      await asRemoteHuman(() => realService.saveSetup(realRepo, nova.id, {
        blocks: [dupBlock.id],
        skills: [],
        mcps: [CLUBHOUSE_MCP_PART_ID],
      }));
      const copies = await realService.personaCopies(realRepo, nova.id);
      expect(copies).toHaveLength(1);
      const expectedRemoved = copies[0].personas.reduce((sum, p) => sum + (p.copies - (p.keep === 'one' ? 1 : 0)), 0);
      expect(expectedRemoved).toBeGreaterThanOrEqual(1);

      let rem403Allowed = true;
      const origRemoveCopies = realService.removePersonaCopies.bind(realService);
      const remSpy = vi.spyOn(realService, 'removePersonaCopies').mockImplementationOnce(async (input, pre) => {
        rem403Allowed = false;
        return origRemoveCopies(input, pre);
      });
      try {
        expect(await asRemoteHuman(() => pr2Host.removePersonaCopies('proj-real', nova.id, {
          id: dupBlock.id, expectedRevision: dupBlock.revision, expectedRemoved,
        }, () => rem403Allowed))).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
      } finally {
        remSpy.mockRestore();
      }
      expect((await realService.getPart(dupBlock.id)).revision).toBe(dupBlock.revision);

      let rem409Allowed = true;
      onServiceChanged = () => { rem409Allowed = false; };
      try {
        expect(await asRemoteHuman(() => pr2Host.removePersonaCopies('proj-real', nova.id, {
          id: dupBlock.id, expectedRevision: dupBlock.revision, expectedRemoved,
        }, () => rem409Allowed))).toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
      } finally {
        onServiceChanged = undefined;
      }
      expect((await realService.getPart(dupBlock.id)).revision).toBe(dupBlock.revision + 1);
      expect(await realService.personaCopies(realRepo, nova.id)).toEqual([]);

      // 7. Client round-trip and shape checks against the real PR 2 host
      const plainThree = await asRemoteHuman(() => agentConfig.createDurable(realRepo, 'PlainThree', 'teal', undefined, true, 'claude-code'));
      const dupBlock2 = await asRemoteHuman(() => realService.createPart({
        name: 'Repeated Persona 2',
        description: 'Has two copies',
        content: { kind: 'block', content: `Intro\n\n${projectManagerText}\n\n${projectManagerText}` },
      }));
      const dispatchPr2: ManagedWritesTransport = async (_fp, method, urlPath, body) => {
        let reply;
        if (method === 'POST' && urlPath === '/api/v1/projects/proj-real/managed/agents') {
          reply = await asRemoteHuman(() => pr2Host.createAgent('proj-real', body, () => true));
        } else if (method === 'POST' && urlPath === `/api/v1/projects/proj-real/agents/${plainThree.id}/managed/convert`) {
          reply = await asRemoteHuman(() => pr2Host.convertAgent('proj-real', plainThree.id, body, () => true));
        } else if (method === 'POST' && urlPath === `/api/v1/projects/proj-real/agents/${plainThree.id}/managed/unmanage`) {
          reply = await asRemoteHuman(() => pr2Host.unmanageAgent('proj-real', plainThree.id, body, () => true));
        } else if (method === 'POST' && urlPath === `/api/v1/projects/proj-real/agents/${nova.id}/managed/settings`) {
          reply = await asRemoteHuman(() => pr2Host.applySettings('proj-real', nova.id, body, () => true));
        } else if (method === 'PATCH' && urlPath === `/api/v1/projects/proj-real/agents/${plainThree.id}/managed/clubhouse-features`) {
          reply = await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-real', plainThree.id, body, () => true));
        } else if (method === 'POST' && urlPath === `/api/v1/projects/proj-real/agents/${nova.id}/managed/persona-copies/remove`) {
          reply = await asRemoteHuman(() => pr2Host.removePersonaCopies('proj-real', nova.id, body, () => true));
        } else {
          throw new Error(`Unexpected PR 2 route ${method} ${urlPath}`);
        }
        return { status: reply.status, body: Buffer.from(JSON.stringify(reply.body)) };
      };

      const clientCreated = await createRemoteManagedAgent(dispatchPr2, 'fp-1', 'proj-real', { name: 'ClientNova', color: 'cyan', creationRequestId: 'client-req-1' });
      expect(clientCreated.name).toBe('ClientNova');
      const clientSetup = await convertRemoteAgentToManaged(dispatchPr2, 'fp-1', 'proj-real', plainThree.id, { keep: true });
      expect(clientSetup.version).toBe(1);
      const plainThreePreview = await previewSwitchToPlain(plainDeps, realRepo, plainThree.id);
      await unmanageRemoteAgent(dispatchPr2, 'fp-1', 'proj-real', plainThree.id, { token: plainThreePreview.token });
      await applyRemoteManagedSettings(dispatchPr2, 'fp-1', 'proj-real', nova.id, { settings: { model: null, effort: null } });
      expect(await setRemoteClubhouseFeatures(dispatchPr2, 'fp-1', 'proj-real', plainThree.id, { on: false })).toBe(false);
      await asRemoteHuman(() => realService.saveSetup(realRepo, nova.id, { blocks: [dupBlock2.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }));
      const clientRemoval = await removeRemotePersonaCopies(dispatchPr2, 'fp-1', 'proj-real', nova.id, {
        id: dupBlock2.id, expectedRevision: dupBlock2.revision, expectedRemoved,
      });
      expect(clientRemoval.removed).toBe(expectedRemoved);
      // The old desktop's ordinary payloads keep an explicit row on this updated host.
      const viewChoice = { action: 'connection.read', target: { kind: 'self' }, mode: 'off' } as const;
      const source = await createRemoteManagedAgent(dispatchPr2, 'fp-1', 'proj-real', { name: 'ViewChoiceSource', color: 'cyan', settings: { grants: [viewChoice] } });
      expect(carriedAgentGrants(source.id)).toEqual([viewChoice]);
      const asTemplate = await asRemoteHuman(() => pr2Host.templateFromAgent('proj-real', source.id, { name: 'Saved view choice' }, () => true));
      expect(asTemplate.status).toBe(200);
      expect((asTemplate.body as { template: { settings: { grants: unknown[] } } }).template.settings.grants).toEqual([viewChoice]);
      const copied = await createRemoteManagedAgent(dispatchPr2, 'fp-1', 'proj-real', { name: 'ViewChoiceCopy', color: 'cyan', settings: { grants: carriedAgentGrants(source.id) } });
      expect(templateLayerGrants(copied.id)).toEqual([viewChoice]);
    } finally {
      await agentConfig.flushAllAgentConfigs().catch(() => {});
      await fsp.rm(realRoot, { recursive: true, force: true });
    }

    // Client rejects worktreePath leak on createRemoteManagedAgent
    const leakyAgentTransport: ManagedWritesTransport = async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ agent: makeAgent('agent-leaky', 'Leaky', projectPath) })),
    });
    await expect(createRemoteManagedAgent(leakyAgentTransport, 'fp-1', 'proj-1', { name: 'Nova', color: 'cyan' }))
      .rejects.toThrow('Invalid create managed agent response');
  }, 30_000);

  it('handles PR 3 repository parts & templates review, add, update and keep against real .clubhouse/parts files with path stripping and commit-time revocation', async () => {
    const projectStore = await import('./project-store');
    const storeSpy = vi.spyOn(projectStore, 'list').mockResolvedValue(projects);
    try {
      // Seed real checked-in repository part + template under .clubhouse/parts
      const instrDir = path.join(projectPath, '.clubhouse', 'parts', 'instructions');
      const tplDir = path.join(projectPath, '.clubhouse', 'parts', 'templates');
      await fsp.mkdir(instrDir, { recursive: true });
      await fsp.mkdir(tplDir, { recursive: true });
      await fsp.writeFile(path.join(instrDir, 'guide.md'), 'Always keep changes minimal.\n', 'utf8');
      await fsp.writeFile(path.join(tplDir, 'starter.json'), JSON.stringify({
        id: 'starter',
        name: 'Repo Starter',
        description: 'Checked-in template',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: { model: 'sonnet', access: 'auto_edit' },
      }), 'utf8');

      const repoHost = createAnnexManagedWritesHost({
        getService: async () => service,
        listProjects: async () => projects,
        getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      });

      // 1. Review project part -> returns verbatim content & content hash
      const partReviewRes = await asRemoteHuman(() => repoHost.reviewProjectPart('proj-1', { key: 'block:guide' }, () => true));
      expect(partReviewRes.status).toBe(200);
      const partReview = (partReviewRes.body as { review: { item: { key: string; hash: string }; content: { content: string } } }).review;
      expect(partReview.item.key).toBe('block:guide');
      expect(partReview.content.content).toBe('Always keep changes minimal.\n');
      const hashV1 = partReview.item.hash;

      // Stale hash refused on add
      expect((await asRemoteHuman(() => repoHost.addProjectPart('proj-1', {
        key: 'block:guide', hash: 'wrong-hash', choice: { mode: 'copy', name: 'Repo Guide' },
      }, () => true))).status).toBe(409);

      // Add project part with exact reviewed hash
      const addPartRes = await asRemoteHuman(() => repoHost.addProjectPart('proj-1', {
        key: 'block:guide', hash: hashV1, choice: { mode: 'copy', name: 'Repo Guide' },
      }, () => true));
      expect(addPartRes.status).toBe(200);
      const addedPart = (addPartRes.body as { part: { id: string; revision: number } }).part;

      // Update repository part file -> review -> updateProjectPart
      await fsp.writeFile(path.join(instrDir, 'guide.md'), 'Version two rules.\n', 'utf8');
      const partReviewV2 = ((await asRemoteHuman(() => repoHost.reviewProjectPart('proj-1', { key: 'block:guide' }, () => true))).body as { review: { item: { hash: string } } }).review;
      const updPartRes = await asRemoteHuman(() => repoHost.updateProjectPart('proj-1', addedPart.id, {
        expectedRevision: addedPart.revision, hash: partReviewV2.item.hash,
      }, () => true));
      expect(updPartRes.status).toBe(200);
      expect((updPartRes.body as { part: { revision: number } }).part.revision).toBe(2);

      // Modify again -> keepProjectPart
      await fsp.writeFile(path.join(instrDir, 'guide.md'), 'Version three ignored.\n', 'utf8');
      const partReviewV3 = ((await asRemoteHuman(() => repoHost.reviewProjectPart('proj-1', { key: 'block:guide' }, () => true))).body as { review: { item: { hash: string } } }).review;
      expect(await asRemoteHuman(() => repoHost.keepProjectPart('proj-1', addedPart.id, { hash: partReviewV3.item.hash }, () => true)))
        .toEqual({ status: 200, body: { kept: true } });

      // 2. Review & add project template (without approving permissions -> access omitted)
      const tplReviewRes = await asRemoteHuman(() => repoHost.reviewProjectTemplate('proj-1', { key: 'starter', approvePermissions: false }, () => true));
      expect(tplReviewRes.status).toBe(200);
      const tplReview = (tplReviewRes.body as { review: { item: { hash: string }; permissions: unknown[] } }).review;
      expect(tplReview.permissions.length).toBeGreaterThan(0);

      const addTplRes = await asRemoteHuman(() => repoHost.addProjectTemplate('proj-1', {
        key: 'starter', hash: tplReview.item.hash, choice: { name: 'Repo Starter', approvePermissions: false },
      }, () => true));
      expect(addTplRes.status).toBe(200);
      const addedTpl = (addTplRes.body as { template: { id: string; settings: Record<string, unknown> } }).template;
      expect(addedTpl.settings.access).toBeUndefined();

      // Attach an agent to the template, change the repo template, review -> push targets mapped to projectId (no projectPath!)
      agents.set('agent-t1', makeAgent('agent-t1', 'T1', projectPath, {
        version: 1, blocks: [addedPart.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], templateId: addedTpl.id,
      }));
      await fsp.writeFile(path.join(tplDir, 'starter.json'), JSON.stringify({
        id: 'starter',
        name: 'Repo Starter',
        description: 'Updated template',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: { model: 'opus', access: 'auto_edit' },
      }), 'utf8');

      const tplReviewV2Res = await asRemoteHuman(() => repoHost.reviewProjectTemplate('proj-1', { key: 'starter', approvePermissions: false }, () => true));
      expect(tplReviewV2Res.status).toBe(200);
      expect(JSON.stringify(tplReviewV2Res.body)).not.toContain(projectPath);
      const tplReviewV2 = (tplReviewV2Res.body as { review: { item: { hash: string }; push?: { targets: Array<Record<string, unknown>> } } }).review;
      expect(tplReviewV2.push?.targets).toEqual([expect.objectContaining({ projectId: 'proj-1', agentId: 'agent-t1' })]);
      expect(tplReviewV2.push?.targets[0]).not.toHaveProperty('projectPath');

      // updateProjectTemplate rejects remote-supplied projectPath in target (400) and unknown projectId (404)
      expect((await asRemoteHuman(() => repoHost.updateProjectTemplate('proj-1', addedTpl.id, {
        hash: tplReviewV2.item.hash,
        choice: { approvePermissions: false, targets: [{ projectPath, agentId: 'agent-t1' }] },
      }, () => true))).status).toBe(400);
      expect((await asRemoteHuman(() => repoHost.updateProjectTemplate('proj-1', addedTpl.id, {
        hash: tplReviewV2.item.hash,
        choice: { approvePermissions: false, targets: [{ projectId: 'unknown-proj', agentId: 'agent-t1' }] },
      }, () => true))).status).toBe(404);

      // keepProjectTemplate
      expect(await asRemoteHuman(() => repoHost.keepProjectTemplate('proj-1', addedTpl.id, { hash: tplReviewV2.item.hash }, () => true)))
        .toEqual({ status: 200, body: { kept: true } });

      // Mid-await revocation BEFORE commit on keepProjectTemplate -> 403, zero writes
      let keepAllowed = true;
      const midRevokeRepoHost = createAnnexManagedWritesHost({
        getService: async () => service,
        listProjects: async () => projects,
        keepProjectTemplate: async (_s, _pp, _id, _h, pre) => {
          keepAllowed = false;
          pre.check();
        },
      });
      expect(await asRemoteHuman(() => midRevokeRepoHost.keepProjectTemplate('proj-1', addedTpl.id, { hash: tplReviewV2.item.hash }, () => keepAllowed)))
        .toEqual({ status: 403, body: { error: 'authorization_revoked' } });

      // Post-commit revocation on real updateProjectTemplate -> 409 committed
      let postAllowed = true;
      const realPostCatalog = createAssetCatalogStore({ dir: path.join(tmpDir, 'catalog-pr3-post') });
      const realPostState = createManagedStateStore(path.join(tmpDir, 'state-pr3-post'));
      let flipOnPostChange = false;
      const realPostService = createManagedAgentsService({
        catalog: realPostCatalog,
        state: realPostState,
        listProjects: async () => projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
        listAgents: async (pp) => (pp === projectPath ? [...agents.values()] : []),
        getAgent: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
        setManagedSetup: async (pp, id, setup) => {
          if (pp !== projectPath) throw new Error('Unknown project');
          const current = agents.get(id);
          if (!current) throw new AgentNotFoundError();
          if (setup) current.managed = structuredClone(setup);
          else delete current.managed;
        },
        isRunning: () => false,
        onChanged: () => { if (flipOnPostChange) postAllowed = false; },
      });
      const postRevokeRepoHost = createAnnexManagedWritesHost({
        getService: async () => realPostService,
        listProjects: async () => projects,
        getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      });
      await realPostService.ensureBuiltins();
      const postPartRev = await asRemoteHuman(() => postRevokeRepoHost.reviewProjectPart('proj-1', { key: 'block:guide' }, () => true));
      expect(postPartRev.status).toBe(200);
      const postPartHash = (postPartRev.body as { review: { item: { hash: string } } }).review.item.hash;
      expect((await asRemoteHuman(() => postRevokeRepoHost.addProjectPart('proj-1', {
        key: 'block:guide', hash: postPartHash, choice: { mode: 'copy', name: 'Guide Post' },
      }, () => true))).status).toBe(200);
      await fsp.writeFile(path.join(tplDir, 'starter-post.json'), JSON.stringify({
        id: 'starter-post',
        name: 'Starter Post',
        description: 'Post-commit revocation template v1',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: { model: 'sonnet', access: 'auto_edit' },
      }), 'utf8');
      const postTplRev = await asRemoteHuman(() => postRevokeRepoHost.reviewProjectTemplate('proj-1', { key: 'starter-post', approvePermissions: false }, () => true));
      const postTplAdded = (await asRemoteHuman(() => postRevokeRepoHost.addProjectTemplate('proj-1', {
        key: 'starter-post',
        hash: (postTplRev.body as { review: { item: { hash: string } } }).review.item.hash,
        choice: { name: 'Starter Post', approvePermissions: false },
      }, () => true))).body as { template: { id: string } };
      await fsp.writeFile(path.join(tplDir, 'starter-post.json'), JSON.stringify({
        id: 'starter-post',
        name: 'Starter Post v2',
        description: 'Post-commit revocation template v2',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: { model: 'opus', access: 'auto_edit' },
      }), 'utf8');
      const postTplRevV3 = await asRemoteHuman(() => postRevokeRepoHost.reviewProjectTemplate('proj-1', { key: 'starter-post', approvePermissions: false }, () => true));
      const postTplHashV3 = (postTplRevV3.body as { review: { item: { hash: string } } }).review.item.hash;
      flipOnPostChange = true;
      expect(await asRemoteHuman(() => postRevokeRepoHost.updateProjectTemplate('proj-1', postTplAdded.template.id, {
        hash: postTplHashV3,
        choice: { approvePermissions: false, targets: [] },
      }, () => postAllowed))).toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });

      // Real approvePermissions:true add (keeps template access/orchestration/grants)
      await fsp.writeFile(path.join(tplDir, 'privileged.json'), JSON.stringify({
        id: 'privileged',
        name: 'Privileged Reviewer',
        description: 'Requires explicit permission approval',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: {
          model: 'opus',
          access: 'full_access',
          orchestration: { orchestrate: true, maxHelpers: 4 },
          grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }],
        },
      }), 'utf8');
      const privReviewRes = await asRemoteHuman(() => repoHost.reviewProjectTemplate('proj-1', { key: 'privileged', approvePermissions: true }, () => true));
      expect(privReviewRes.status).toBe(200);
      const privHash = (privReviewRes.body as { review: { item: { hash: string } } }).review.item.hash;
      const privAddRes = await asRemoteHuman(() => repoHost.addProjectTemplate('proj-1', {
        key: 'privileged',
        hash: privHash,
        choice: { name: 'Privileged Reviewer', approvePermissions: true },
      }, () => true));
      expect(privAddRes.status).toBe(200);
      const privTpl = (privAddRes.body as { template: { settings: Record<string, unknown> } }).template;
      expect(privTpl.settings).toMatchObject({
        model: 'opus',
        access: 'full_access',
        orchestration: { orchestrate: true, maxHelpers: 4 },
        grants: [{ action: 'agent.read', mode: 'allow' }],
      });

      // Approval mismatch: review -> repo file changes on disk -> add with stale hash is refused (409 stale) and imports nothing
      await fsp.writeFile(path.join(instrDir, 'mutable.md'), 'Version one instructions.\n', 'utf8');
      const mutPartRev = await asRemoteHuman(() => repoHost.reviewProjectPart('proj-1', { key: 'block:mutable' }, () => true));
      expect(mutPartRev.status).toBe(200);
      const stalePartHash = (mutPartRev.body as { review: { item: { hash: string } } }).review.item.hash;
      await fsp.writeFile(path.join(instrDir, 'mutable.md'), 'Tampered version two instructions.\n', 'utf8');
      const stalePartAdd = await asRemoteHuman(() => repoHost.addProjectPart('proj-1', {
        key: 'block:mutable', hash: stalePartHash, choice: { mode: 'copy', name: 'Mutable' },
      }, () => true));
      expect(stalePartAdd.status).toBe(409);
      expect((stalePartAdd.body as { error: string }).error).toBe('stale');
      expect((await service.listParts('block')).some((p) => p.name === 'Mutable')).toBe(false);

      await fsp.writeFile(path.join(tplDir, 'mutable-tpl.json'), JSON.stringify({
        id: 'mutable-tpl',
        name: 'Mutable Template',
        description: 'Before edit',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: { model: 'sonnet' },
      }), 'utf8');
      const mutTplRev = await asRemoteHuman(() => repoHost.reviewProjectTemplate('proj-1', { key: 'mutable-tpl', approvePermissions: false }, () => true));
      expect(mutTplRev.status).toBe(200);
      const staleTplHash = (mutTplRev.body as { review: { item: { hash: string } } }).review.item.hash;
      await fsp.writeFile(path.join(tplDir, 'mutable-tpl.json'), JSON.stringify({
        id: 'mutable-tpl',
        name: 'Mutable Template',
        description: 'Tampered after review',
        setup: { blocks: ['block:guide'], skills: [], mcps: [] },
        settings: { model: 'opus', access: 'full_access' },
      }), 'utf8');
      const staleTplAdd = await asRemoteHuman(() => repoHost.addProjectTemplate('proj-1', {
        key: 'mutable-tpl', hash: staleTplHash, choice: { name: 'Mutable Template', approvePermissions: false },
      }, () => true));
      expect(staleTplAdd.status).toBe(409);
      expect((staleTplAdd.body as { error: string }).error).toBe('stale');
      expect((await service.listTemplates()).some((t) => t.name === 'Mutable Template')).toBe(false);

      // Remote symlink refusal for repo parts (never follows symlink or leaks target path/secret)
      const outsideSecretPath = path.join(tmpDir, 'outside-secret.txt');
      await fsp.writeFile(outsideSecretPath, 'TOP_SECRET_DO_NOT_DISCLOSE\n', 'utf8');
      await fsp.symlink(outsideSecretPath, path.join(instrDir, 'escape.md'));
      const symlinkRevRes = await asRemoteHuman(() => repoHost.reviewProjectPart('proj-1', { key: 'block:escape' }, () => true));
      expect(symlinkRevRes.status).toBe(400);
      expect(JSON.stringify(symlinkRevRes.body)).not.toContain('TOP_SECRET_DO_NOT_DISCLOSE');
      expect(JSON.stringify(symlinkRevRes.body)).not.toContain(outsideSecretPath);
      const symlinkAddRes = await asRemoteHuman(() => repoHost.addProjectPart('proj-1', {
        key: 'block:escape', hash: 'a'.repeat(64), choice: { mode: 'copy', name: 'Escape' },
      }, () => true));
      expect(symlinkAddRes.status).toBe(400);
      expect(JSON.stringify(symlinkAddRes.body)).not.toContain('TOP_SECRET_DO_NOT_DISCLOSE');
      expect(JSON.stringify(symlinkAddRes.body)).not.toContain(outsideSecretPath);

      // Client round-trip + shape checks (including rejecting leaked projectPath in push.targets)
      const dispatchPr3: ManagedWritesTransport = async (_fp, _method, urlPath, body) => {
        let reply;
        if (urlPath === '/api/v1/projects/proj-1/managed/parts/review') reply = await asRemoteHuman(() => repoHost.reviewProjectPart('proj-1', body, () => true));
        else if (urlPath === '/api/v1/projects/proj-1/managed/parts/add') reply = await asRemoteHuman(() => repoHost.addProjectPart('proj-1', body, () => true));
        else if (urlPath.endsWith('/update') && urlPath.includes('/managed/parts/')) reply = await asRemoteHuman(() => repoHost.updateProjectPart('proj-1', addedPart.id, body, () => true));
        else if (urlPath.endsWith('/keep') && urlPath.includes('/managed/parts/')) reply = await asRemoteHuman(() => repoHost.keepProjectPart('proj-1', addedPart.id, body, () => true));
        else if (urlPath === '/api/v1/projects/proj-1/managed/templates/review') reply = await asRemoteHuman(() => repoHost.reviewProjectTemplate('proj-1', body, () => true));
        else if (urlPath === '/api/v1/projects/proj-1/managed/templates/add') reply = await asRemoteHuman(() => repoHost.addProjectTemplate('proj-1', body, () => true));
        else if (urlPath.endsWith('/update') && urlPath.includes('/managed/templates/')) reply = await asRemoteHuman(() => repoHost.updateProjectTemplate('proj-1', addedTpl.id, body, () => true));
        else if (urlPath.endsWith('/keep') && urlPath.includes('/managed/templates/')) reply = await asRemoteHuman(() => repoHost.keepProjectTemplate('proj-1', addedTpl.id, body, () => true));
        else throw new Error(`Unexpected PR 3 route ${urlPath}`);
        return { status: reply.status, body: Buffer.from(JSON.stringify(reply.body)) };
      };

      const revPart = await reviewRemoteProjectPart(dispatchPr3, 'fp-1', 'proj-1', { key: 'block:guide' });
      expect(revPart.item.key).toBe('block:guide');
      const revTpl = await reviewRemoteProjectTemplate(dispatchPr3, 'fp-1', 'proj-1', { key: 'starter', approvePermissions: false });
      expect(revTpl.item.key).toBe('starter');
      await keepRemoteProjectPart(dispatchPr3, 'fp-1', 'proj-1', addedPart.id, { hash: partReviewV3.item.hash });
      await keepRemoteProjectTemplate(dispatchPr3, 'fp-1', 'proj-1', addedTpl.id, { hash: tplReviewV2.item.hash });

      // Client also exercises add/update wrappers against mock transport & rejects projectPath leak
      const okSummaryTransport: ManagedWritesTransport = async () => ({ status: 200, body: Buffer.from(JSON.stringify(addPartRes.body)) });
      expect((await addRemoteProjectPart(okSummaryTransport, 'fp-1', 'proj-1', { key: 'block:guide', hash: hashV1, choice: { mode: 'copy', name: 'X' } })).id).toBe(addedPart.id);
      expect((await updateRemoteProjectPart(okSummaryTransport, 'fp-1', 'proj-1', addedPart.id, { expectedRevision: 1, hash: hashV1 })).id).toBe(addedPart.id);
      const okTplTransport: ManagedWritesTransport = async () => ({ status: 200, body: Buffer.from(JSON.stringify(addTplRes.body)) });
      expect((await addRemoteProjectTemplate(okTplTransport, 'fp-1', 'proj-1', { key: 'starter', hash: tplReview.item.hash, choice: { name: 'X', approvePermissions: false } })).id).toBe(addedTpl.id);
      const okUpdateTplTransport: ManagedWritesTransport = async () => ({ status: 200, body: Buffer.from(JSON.stringify({ failed: [] })) });
      expect(await updateRemoteProjectTemplate(okUpdateTplTransport, 'fp-1', 'proj-1', addedTpl.id, { hash: tplReviewV2.item.hash, choice: { approvePermissions: false, targets: [] } })).toEqual({ failed: [] });

      const leakyTplReviewTransport: ManagedWritesTransport = async () => ({
        status: 200,
        body: Buffer.from(JSON.stringify({
          review: {
            ...revTpl,
            push: { changes: [], targets: [{ projectId: 'proj-1', projectPath: '/Users/secret', agentId: 'a1', agentName: 'A', color: 'blue', running: false, applicable: 1, total: 1 }] },
          },
        })),
      });
      await expect(reviewRemoteProjectTemplate(leakyTplReviewTransport, 'fp-1', 'proj-1', { key: 'starter', approvePermissions: false }))
        .rejects.toThrow('Invalid review project template response');
    } finally {
      storeSpy.mockRestore();
    }
  });

  it('classifies AgentNotFoundError and ManagedAgentClubhouseFeaturesError by error class, not plain Error message text (#4524)', async () => {
    agents.set('agent-1', makeAgent('agent-1', 'Ada', projectPath));
    const setClubhouseFeaturesMock = vi.fn();
    const typedErrHost = createAnnexManagedWritesHost({
      getService: async () => service,
      listProjects: async () => projects,
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      setClubhouseFeatures: setClubhouseFeaturesMock,
      broadcastManagedChanged: async () => {},
    });

    setClubhouseFeaturesMock.mockRejectedValueOnce(new AgentNotFoundError());
    expect(await asRemoteHuman(() => typedErrHost.setClubhouseFeatures('proj-1', 'agent-1', { on: false }, () => true)))
      .toEqual({ status: 404, body: { error: 'agent_not_found' } });

    setClubhouseFeaturesMock.mockRejectedValueOnce(new ManagedAgentClubhouseFeaturesError());
    expect(await asRemoteHuman(() => typedErrHost.setClubhouseFeatures('proj-1', 'agent-1', { on: false }, () => true)))
      .toEqual({ status: 400, body: { error: 'invalid', message: "Clubhouse features are part of a managed agent's setup" } });

    setClubhouseFeaturesMock.mockRejectedValueOnce(new Error('Agent not found'));
    await expect(asRemoteHuman(() => typedErrHost.setClubhouseFeatures('proj-1', 'agent-1', { on: false }, () => true)))
      .rejects.toThrow('Agent not found');

    setClubhouseFeaturesMock.mockRejectedValueOnce(new Error("Clubhouse features are part of a managed agent's setup"));
    await expect(asRemoteHuman(() => typedErrHost.setClubhouseFeatures('proj-1', 'agent-1', { on: false }, () => true)))
      .rejects.toThrow("Clubhouse features are part of a managed agent's setup");
  });
});
