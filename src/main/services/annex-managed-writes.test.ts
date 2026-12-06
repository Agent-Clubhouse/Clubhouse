import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup } from '../../shared/managed-agents-types';
import { createAssetCatalogStore } from './asset-catalog/store';
import { createManagedAgentsService, ManagedError, type ManagedAgentsService } from './managed-agents/service';
import { createManagedStateStore } from './managed-agents/state-store';
import { withSettingsSurface } from './settings-audit';
import {
  createAnnexManagedWritesHost,
  MANAGED_PARITY_COMMITTED_ERROR,
  sanitizeManagedErrorMessage,
  type AnnexManagedWritesDeps,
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
        if (!current) throw new Error('Agent not found');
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

  it('handles PR 2 agent creation, switching, unmanage, apply-settings (including null resets), clubhouse-features and persona-copies removal with commit-time revocation', async () => {
    const plainAgent = makeAgent('agent-plain', 'Plain', projectPath);
    const managedAgent = makeAgent('agent-managed', 'Ada', projectPath, {
      version: 1,
      blocks: ['block-dup'],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
    });
    agents.set(plainAgent.id, plainAgent);
    agents.set(managedAgent.id, managedAgent);

    let broadcastCount = 0;
    const appliedCalls: unknown[] = [];
    const createdConfig = makeAgent('agent-new', 'Nova', projectPath, {
      version: 1,
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
    });

    const pr2Host = createAnnexManagedWritesHost({
      getService: async () => ({
        ...service,
        removePersonaCopies: async (input, pre) => {
          pre?.catalog?.check();
          pre?.catalog?.committed?.({ id: input.id } as never);
          return { blockId: input.id, fromRevision: input.expectedRevision, revision: input.expectedRevision + 1, removed: input.expectedRemoved, bytesSaved: 120 };
        },
      }),
      listProjects: async () => projects,
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      prepareManagedAgentCreation: async (_pp, input) => ({
        settings: input.settings ?? {},
        setup: input.setup ?? { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
      }),
      createManagedAgent: async (_pp, _input, _prepared, hooks) => {
        hooks.assertBeforeWrite?.();
        hooks.onCommitted?.();
        return createdConfig;
      },
      withHandoffControlAuthority: async (_current, work) => work(),
      withSwitchLock: async (_id, fn) => fn(),
      convertToManaged: async (_pp, _id, _opts, hooks) => {
        hooks.assertBeforeWrite?.();
        hooks.onCommitted?.();
        return { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };
      },
      switchPlain: async (_pp, _id, _choice, pre) => {
        await pre.prepare();
        pre.check(managedAgent);
        pre.accepted?.(managedAgent);
      },
      applyManagedSettings: async (_pp, _id, settings, pre, agentPre) => {
        await agentPre.prepare();
        agentPre.check(managedAgent);
        appliedCalls.push(settings);
        agentPre.accepted?.(managedAgent);
        await pre.prepare();
        pre.check();
      },
      setClubhouseFeatures: async (_pp, id, _on, pre) => {
        const a = agents.get(id);
        if (!a) throw new Error('Agent not found');
        if (a.managed) throw new Error('Clubhouse features are part of a managed agent\'s setup');
        await pre.prepare();
        pre.check(a);
        pre.accepted?.(a);
      },
      broadcastManagedChanged: async () => { broadcastCount += 1; },
    });

    // 1. createAgent strips worktreePath and rejects unknown keys (e.g. creationRequestId, managed)
    const createRes = await asRemoteHuman(() => pr2Host.createAgent('proj-1', {
      name: 'Nova',
      color: 'cyan',
      settings: { effort: 'high' },
    }, () => true));
    expect(createRes.status).toBe(200);
    expect((createRes.body as { agent: Record<string, unknown> }).agent).toMatchObject({ id: 'agent-new', name: 'Nova' });
    expect((createRes.body as { agent: Record<string, unknown> }).agent).not.toHaveProperty('worktreePath');
    expect((await asRemoteHuman(() => pr2Host.createAgent('proj-1', { name: 'X', color: 'cyan', managed: false }, () => true))).status).toBe(400);

    // 2. convertAgent succeeds and enforces revocation before write (mid-await) and after commit
    expect((await asRemoteHuman(() => pr2Host.convertAgent('proj-1', 'agent-plain', { keep: true }, () => true))).status).toBe(200);
    let convertAllowed = true;
    const convertRevokedHost = createAnnexManagedWritesHost({
      listProjects: async () => projects,
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      withSwitchLock: async (_id, fn) => { convertAllowed = false; return fn(); },
      convertToManaged: async (_pp, _id, _opts, hooks) => { hooks.assertBeforeWrite?.(); return { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }; },
    });
    expect(await asRemoteHuman(() => convertRevokedHost.convertAgent('proj-1', 'agent-plain', { keep: true }, () => convertAllowed)))
      .toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    // 3. unmanageAgent requires token and passes precondition
    expect((await asRemoteHuman(() => pr2Host.unmanageAgent('proj-1', 'agent-managed', { restoreInstructions: true }, () => true))).status).toBe(400);
    expect(await asRemoteHuman(() => pr2Host.unmanageAgent('proj-1', 'agent-managed', { token: 'tok-123', restoreInstructions: false }, () => true)))
      .toEqual({ status: 200, body: { unmanaged: true } });

    // 4. applySettings preserves explicit null resets and rejects unknown keys
    expect(await asRemoteHuman(() => pr2Host.applySettings('proj-1', 'agent-managed', {
      settings: { effort: null, idleSleep: null, helperTemplateId: null, contextWindow: null },
    }, () => true))).toEqual({ status: 200, body: { applied: true } });
    expect(appliedCalls[0]).toEqual({ effort: null, idleSleep: null, helperTemplateId: null, contextWindow: null });
    expect((await asRemoteHuman(() => pr2Host.applySettings('proj-1', 'agent-managed', {
      settings: { unknownField: 1 },
    }, () => true))).status).toBe(400);

    // 5. setClubhouseFeatures refuses managed agents (400), succeeds on plain agents and finishes broadcast even on post-commit revocation (409 committed)
    expect((await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-1', 'agent-managed', { on: false }, () => true))).status).toBe(400);
    expect(await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-1', 'agent-plain', { on: false }, () => true)))
      .toEqual({ status: 200, body: { on: false } });
    expect(broadcastCount).toBe(1);

    let cfAllowed = true;
    let cfBroadcasts = 0;
    const cfPostRevokeHost = createAnnexManagedWritesHost({
      listProjects: async () => projects,
      getDurableConfig: async (pp, id) => (pp === projectPath ? agents.get(id) ?? null : null),
      setClubhouseFeatures: async (_pp, _id, _on, pre) => {
        await pre.prepare();
        pre.check(plainAgent);
        pre.accepted?.(plainAgent);
        cfAllowed = false;
      },
      broadcastManagedChanged: async () => { cfBroadcasts += 1; },
    });
    expect(await asRemoteHuman(() => cfPostRevokeHost.setClubhouseFeatures('proj-1', 'agent-plain', { on: true }, () => cfAllowed)))
      .toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });
    expect(cfBroadcasts).toBe(1);

    // 6. removePersonaCopies
    const remRes = await asRemoteHuman(() => pr2Host.removePersonaCopies('proj-1', 'agent-managed', {
      id: 'block-dup', expectedRevision: 2, expectedRemoved: 3,
    }, () => true));
    expect(remRes).toEqual({
      status: 200,
      body: { removal: { blockId: 'block-dup', fromRevision: 2, revision: 3, removed: 3, bytesSaved: 120 } },
    });

    // 7. Client round-trip and shape checks for all 6 PR 2 wrappers
    const dispatchPr2: ManagedWritesTransport = async (_fp, method, urlPath, body) => {
      let reply;
      if (method === 'POST' && urlPath === '/api/v1/projects/proj-1/managed/agents') {
        reply = await asRemoteHuman(() => pr2Host.createAgent('proj-1', body, () => true));
      } else if (method === 'POST' && urlPath === '/api/v1/projects/proj-1/agents/agent-plain/managed/convert') {
        reply = await asRemoteHuman(() => pr2Host.convertAgent('proj-1', 'agent-plain', body, () => true));
      } else if (method === 'POST' && urlPath === '/api/v1/projects/proj-1/agents/agent-managed/managed/unmanage') {
        reply = await asRemoteHuman(() => pr2Host.unmanageAgent('proj-1', 'agent-managed', body, () => true));
      } else if (method === 'POST' && urlPath === '/api/v1/projects/proj-1/agents/agent-managed/managed/settings') {
        reply = await asRemoteHuman(() => pr2Host.applySettings('proj-1', 'agent-managed', body, () => true));
      } else if (method === 'PATCH' && urlPath === '/api/v1/projects/proj-1/agents/agent-plain/managed/clubhouse-features') {
        reply = await asRemoteHuman(() => pr2Host.setClubhouseFeatures('proj-1', 'agent-plain', body, () => true));
      } else if (method === 'POST' && urlPath === '/api/v1/projects/proj-1/agents/agent-managed/managed/persona-copies/remove') {
        reply = await asRemoteHuman(() => pr2Host.removePersonaCopies('proj-1', 'agent-managed', body, () => true));
      } else {
        throw new Error(`Unexpected PR 2 route ${method} ${urlPath}`);
      }
      return { status: reply.status, body: Buffer.from(JSON.stringify(reply.body)) };
    };

    const clientCreated = await createRemoteManagedAgent(dispatchPr2, 'fp-1', 'proj-1', { name: 'Nova', color: 'cyan' });
    expect(clientCreated.id).toBe('agent-new');
    const clientSetup = await convertRemoteAgentToManaged(dispatchPr2, 'fp-1', 'proj-1', 'agent-plain', { keep: true });
    expect(clientSetup.version).toBe(1);
    await unmanageRemoteAgent(dispatchPr2, 'fp-1', 'proj-1', 'agent-managed', { token: 'tok-123' });
    await applyRemoteManagedSettings(dispatchPr2, 'fp-1', 'proj-1', 'agent-managed', { settings: { effort: null } });
    expect(await setRemoteClubhouseFeatures(dispatchPr2, 'fp-1', 'proj-1', 'agent-plain', { on: true })).toBe(true);
    const clientRemoval = await removeRemotePersonaCopies(dispatchPr2, 'fp-1', 'proj-1', 'agent-managed', { id: 'block-dup', expectedRevision: 2, expectedRemoved: 3 });
    expect(clientRemoval.removed).toBe(3);

    // Client rejects worktreePath leak on createRemoteManagedAgent
    const leakyAgentTransport: ManagedWritesTransport = async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ agent: createdConfig })),
    });
    await expect(createRemoteManagedAgent(leakyAgentTransport, 'fp-1', 'proj-1', { name: 'Nova', color: 'cyan' }))
      .rejects.toThrow('Invalid create managed agent response');
  });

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

      // Post-commit revocation on updateProjectTemplate -> 409 committed
      let postAllowed = true;
      const postRevokeRepoHost = createAnnexManagedWritesHost({
        getService: async () => service,
        listProjects: async () => projects,
        updateProjectTemplate: async (_s, _pp, _id, _h, _c, pre) => {
          pre.templatePrecondition.check();
          pre.templatePrecondition.atomicCommitted?.('{}');
          postAllowed = false;
          return { failed: [] };
        },
      });
      expect(await asRemoteHuman(() => postRevokeRepoHost.updateProjectTemplate('proj-1', addedTpl.id, {
        hash: tplReviewV2.item.hash,
        choice: { approvePermissions: false, targets: [] },
      }, () => postAllowed))).toEqual({ status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } });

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
});
