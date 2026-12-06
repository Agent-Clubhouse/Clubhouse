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
  createRemoteManagedPart,
  createRemoteTemplateFromAgent,
  deleteRemoteManagedPart,
  deleteRemoteManagedTemplate,
  forkRemoteManagedPart,
  restoreRemotePartRevision,
  updateRemoteManagedPart,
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
});
