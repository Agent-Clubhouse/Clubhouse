import { describe, expect, it, vi } from 'vitest';
import type { DeliveryRuntime } from './deliver-to-agent';
import type { ContentBlock, RuntimeSendOptions } from '../../shared/chat';
import { ChatNonAdmissionError } from '../../shared/chat/runtime';
import type { GroupProjectRosterView } from '../../shared/group-project-roster';
import { GROUP_PARITY_MAX_MESSAGE_BYTES } from '../../shared/remote-group-parity';
import { GROUP_CREATE_REQUEST_MISSING_MESSAGE } from '../../shared/group-project-types';
import type {
  AutoJoinPreview,
  GroupProject,
  GroupProjectCoverage,
  GroupProjectCreateHost,
  GroupProjectMembershipView,
  GroupProjectOperations,
  GroupProjectRolesView,
  RemoteCreateOutcome,
} from '../../shared/group-project-types';
import { withGroupWriteScope, assertGroupWriteCurrent, beforeGroupWriteEffect } from './group-project-write-authority';
import { GroupProjectError } from './group-project-errors';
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
    touchRegistry: vi.fn(async () => undefined),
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
    dismissRefusals: vi.fn(async () => undefined),
    setRetention: vi.fn(async () => 7),
    answerAutoJoinOffer: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
      groupProjectId: 'gp_1',
      managed: true,
      autoJoin: true,
      includeLinkedComputers: false,
      autoJoinOffer: { state: 'accepted', wouldJoin: [] },
      members: [{ agentId: 'a1', name: `Builder ${FAKE_TOKEN}`, kind: 'durable', via: 'auto' }],
      excluded: [],
    })),
    addMember: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
      groupProjectId: 'gp_1',
      managed: true,
      autoJoin: true,
      includeLinkedComputers: false,
      members: [{ agentId: 'a1', name: `Builder\u202E\u0007 ${FAKE_TOKEN}`, kind: 'durable', via: 'explicit', projectId: 'p1', projectName: 'Repo /Users/alice/repo' }],
      excluded: [],
    })),
    excludeMember: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
      groupProjectId: 'gp_1',
      managed: true,
      autoJoin: true,
      includeLinkedComputers: false,
      members: [],
      excluded: [{ agentId: 'a1', name: 'Old\u2066\uFEFF', excludedAt: '2026-12-06T00:00:00.000Z' }],
    })),
    confirmUnlinkedMembers: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
      groupProjectId: 'gp_1',
      managed: true,
      autoJoin: true,
      includeLinkedComputers: true,
      coverageLeaving: [],
      members: [],
      excluded: [],
    })),
    setAutomaticMembership: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
      groupProjectId: 'gp_1',
      managed: true,
      autoJoin: false,
      includeLinkedComputers: false,
      automaticMembership: { scope: { level: 'project', projectId: 'p1', reach: 'network' }, projectName: 'Alpha\u202E', editable: true },
      members: [],
      excluded: [],
    })),
    listCreateHosts: vi.fn(async (): Promise<GroupProjectCreateHost[]> => ([
      { machine: null, name: 'This computer', state: 'online' },
      { machine: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99', name: `Studio\u202E\u0000 ${FAKE_TOKEN}`, state: 'offline', reason: `Studio\u202E is offline at /Users/alice/secret ${FAKE_TOKEN}` },
    ])),
    createOnHost: vi.fn(async (_host, _name, _options, _retryOf, commitGuard): Promise<RemoteCreateOutcome> => {
      commitGuard.assertAuthorized();
      commitGuard.onCommitted();
      return {
        requestId: 'rc_abc123',
        host: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
        hostName: `Studio\u202E ${FAKE_TOKEN}`,
        status: 'created',
        groupProjectId: 'gp_remote_1',
        project: makeProject({ id: 'gp_remote_1' }),
      };
    }),
    reconcileMembership: vi.fn(async () => undefined),
    setOwnGrant: vi.fn(async () => undefined),
    describeRoles: vi.fn(async (): Promise<GroupProjectRolesView> => ({
      groupProjectId: 'gp_1',
      own: { deliver: 'allow', wake: 'off', actions: 'off' },
      holders: [],
    })),
    getAgentRegistration: vi.fn(async (agentId) => (agentId === 'a1' || agentId === 'a2' ? { orchestrator: 'claude-code', runtime: 'pty' } : null)),
    getAgentRuntime: vi.fn(async (agentId: string): Promise<DeliveryRuntime | null> => {
      if (agentId === 'a1') return { agentId, isRunning: () => true, getState: () => 'idle' as const, kind: 'pty' as const, sendMessage: vi.fn(async () => ({ delivery: 'prompt' as const })) };
      if (agentId === 'a2') return { agentId, isRunning: () => true, getState: () => 'idle' as const, kind: 'chat' as const, sendMessage: vi.fn(async () => ({ delivery: 'prompt' as const })) };
      return null;
    }),
    getPasteSubmitTiming: vi.fn(async () => ({ initialDelayMs: 100, retryDelayMs: 50, finalCheckDelayMs: 50, chunkSize: 256, chunkDelayMs: 10 })),
    injectPtyText: vi.fn(async (_agentId, _message, _timing, beforeInput) => { beforeInput?.(); }),
    exclusive: async (_id, fn) => fn(),
    withGroupWriteScope,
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

describe('annex-group-parity (PR 2: guarded write routes)', () => {
  it('dismisses refusals and saves arbitrary positive integer retention limits without clamping', async () => {
    const { host, deps } = makeDeps();
    expect(await host.dismissRefusals('gp_1', {}, () => true)).toEqual({ status: 200, body: { dismissed: true } });
    expect(deps.dismissRefusals).toHaveBeenCalledWith('gp_1');
    expect((await host.dismissRefusals('gp_1', { author: 'spoof' }, () => true)).status).toBe(400);

    expect(await host.saveRetention('gp_1', { maxPerTopic: 2_500_000, maxTotal: 5_000_000 }, () => true)).toEqual({
      status: 200,
      body: { saved: true, trimmed: 7 },
    });
    expect(deps.setRetention).toHaveBeenCalledWith('gp_1', 2_500_000, 5_000_000, { withinExclusive: true });
    expect(deps.touchRegistry).toHaveBeenCalledTimes(1);
    expect((await host.saveRetention('gp_1', { maxPerTopic: 0, maxTotal: 10 }, () => true)).status).toBe(400);
    expect((await host.saveRetention('gp_1', { maxPerTopic: 10, maxTotal: 10, extra: true }, () => true)).status).toBe(400);
  });

  it.each(['stopping', 'ordinary'] as const)('propagates injection failure: %s', async mode => {
    const error = mode === 'stopping' ? Object.assign(new Error('stopping'), { code: 'agent_stopping' }) : new Error('ordinary');
    const { host } = makeDeps({ getAgentRuntime: vi.fn(async (): Promise<DeliveryRuntime> => ({
      agentId: 'a2', kind: 'chat' as const, isRunning: () => true, getState: () => 'idle' as const,
      sendMessage: vi.fn(async () => { throw error; }),
    })) });
    await expect(host.injectMessage({ agentId: 'a2', message: 'hello' }, () => true)).rejects.toBe(error);
  });

  it('says why a terminal took nothing, and that text already typed may still be there', async () => {
    const { AgentWaitingError, TypedNotSubmittedError } = await import('./agent-runtime/terminal-input-guard');
    const send = (error: Error) => makeDeps({ injectPtyText: vi.fn(async () => { throw error; }) }).host
      .injectMessage({ agentId: 'a1', message: 'hello' }, () => true);
    const waiting = await send(new AgentWaitingError('a1'));
    expect(waiting).toEqual({ status: 409, body: { error: 'agent_waiting_for_answer', message: expect.stringContaining('waiting for an answer in its terminal') } });
    expect(await send(new TypedNotSubmittedError('a1'))).toEqual({ status: 409, body: { error: 'group_write_outcome_unknown', committed: true }, committed: true });
  });

  it('injects messages with provider PTY paste timing or hardcoded group_project source and rejects empty/spoofed inputs', async () => {
    const sendMessage = vi.fn(async (_msg: string | ContentBlock[], opts?: RuntimeSendOptions) => {
      opts?.beforeInput?.();
      return { delivery: 'prompt' as const };
    });
    const { host, deps } = makeDeps({
      getAgentRuntime: vi.fn(async (agentId: string): Promise<DeliveryRuntime | null> => {
        if (agentId === 'a1') return { agentId, isRunning: () => true, getState: () => 'idle' as const, kind: 'pty' as const, sendMessage };
        if (agentId === 'a2') return { agentId, isRunning: () => true, getState: () => 'idle' as const, kind: 'chat' as const, sendMessage };
        return null;
      }),
    });

    expect(await host.injectMessage({ agentId: 'a1', message: 'hello pty' }, () => true)).toEqual({ status: 200, body: { injected: true }, committed: true });
    expect(deps.injectPtyText).toHaveBeenCalledWith(
      'a1',
      'hello pty',
      { initialDelayMs: 100, retryDelayMs: 50, finalCheckDelayMs: 50, chunkSize: 256, chunkDelayMs: 10 },
      expect.any(Function),
    );

    expect(await host.injectMessage({ agentId: 'a2', message: 'hello structured' }, () => true)).toEqual({ status: 200, body: { injected: true }, committed: true });
    expect(sendMessage).toHaveBeenCalledWith('hello structured', { source: 'group_project', beforeInput: expect.any(Function) });

    expect((await host.injectMessage({ agentId: 'a1', message: '' }, () => true)).status).toBe(400);
    expect((await host.injectMessage({ agentId: 'a2', message: 'spoof', source: 'user' }, () => true)).status).toBe(400);
    expect((await host.injectMessage({ agentId: 'missing', message: 'hi' }, () => true)).status).toBe(404);
  });

  it('aborts mid-paste PTY injection and chat sendMessage when authorization is revoked inside beforeInput', async () => {
    let ok = true;
    const written: string[] = [];
    const { host } = makeDeps({
      injectPtyText: vi.fn(async (_agentId, message, _timing, beforeInput) => {
        for (const chunk of message.split('\n')) {
          beforeInput?.();
          written.push(chunk);
          ok = false; // revoke after first chunk
        }
        beforeInput?.();
        written.push('\r');
      }),
    });
    expect(await host.injectMessage({ agentId: 'a1', message: 'first\nsecond' }, () => ok)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(written).toEqual(['first']);

    let chatOk = true;
    const chatSent: string[] = [];
    const { host: chatHost } = makeDeps({
      getAgentRuntime: vi.fn(async (): Promise<DeliveryRuntime> => ({
        agentId: 'a2', isRunning: () => true, getState: () => 'idle' as const, kind: 'chat' as const,
        sendMessage: vi.fn(async (msg: string | ContentBlock[], opts?: RuntimeSendOptions) => {
          chatOk = false;
          opts?.beforeInput?.();
          if (typeof msg !== 'string') throw new Error('Expected a text injection');
          chatSent.push(msg);
          return { delivery: 'prompt' as const };
        }),
      })),
    });
    expect(await chatHost.injectMessage({ agentId: 'a2', message: 'blocked chat' }, () => chatOk)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(chatSent).toEqual([]);

    // Drivers wrap beforeInput throws in ChatNonAdmissionError with the revocation error in cause.
    let wrappedOk = true;
    const { host: wrappedChatHost } = makeDeps({
      getAgentRuntime: vi.fn(async (): Promise<DeliveryRuntime> => ({
        agentId: 'a2', isRunning: () => true, getState: () => 'idle' as const, kind: 'chat' as const,
        sendMessage: vi.fn(async (msg: string | ContentBlock[], opts?: RuntimeSendOptions) => {
          wrappedOk = false;
          try {
            opts?.beforeInput?.();
          } catch (err) {
            throw new ChatNonAdmissionError(err instanceof Error ? err.message : String(err), {
              stage: 'before_write',
              code: 'before_input_refused',
              attemptId: 'att-revoked',
              cause: err,
            });
          }
          if (typeof msg !== 'string') throw new Error('Expected a text injection');
          chatSent.push(msg);
          return { delivery: 'prompt' as const };
        }),
      })),
    });
    expect(await wrappedChatHost.injectMessage({ agentId: 'a2', message: 'wrapped revoked chat' }, () => wrappedOk)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(chatSent).toEqual([]);
  });

  it('aborts retention, own-grant, auto-join-offer and dismiss-refusals with no commit when revoked during awaited host I/O', async () => {
    let committed = false;
    let ok = true;
    const { host, deps } = makeDeps({
      setRetention: vi.fn(async (id) => {
        await Promise.resolve();
        ok = false;
        assertGroupWriteCurrent(id);
        committed = true;
        return 1;
      }),
      setOwnGrant: vi.fn(async (id) => {
        await Promise.resolve();
        ok = false;
        assertGroupWriteCurrent(id);
        committed = true;
      }),
      answerAutoJoinOffer: vi.fn(async (id) => {
        await Promise.resolve();
        ok = false;
        assertGroupWriteCurrent(id);
        committed = true;
        return { groupProjectId: id, managed: true, autoJoin: true, includeLinkedComputers: false, members: [], excluded: [] };
      }),
      dismissRefusals: vi.fn(async (id) => {
        await Promise.resolve();
        ok = false;
        assertGroupWriteCurrent(id);
        committed = true;
      }),
    });

    ok = true;
    expect(await host.saveRetention('gp_1', { maxPerTopic: 10, maxTotal: 20 }, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.touchRegistry).not.toHaveBeenCalled();

    ok = true;
    expect(await host.setOwnGrant('gp_1', { grant: 'deliver', mode: 'allow' }, { label: 'user' }, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.describeRoles).not.toHaveBeenCalled();

    ok = true;
    expect(await host.answerAutoJoinOffer('gp_1', { accept: true }, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    ok = true;
    expect(await host.dismissRefusals('gp_1', {}, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(committed).toBe(false);
  });

  it('reports 409 group_write_outcome_unknown (not 403) when revoked after a partial commit (setRetention at trim, dismissRefusals after write)', async () => {
    let ok = true;
    const { host } = makeDeps({
      setRetention: vi.fn(async (id) => {
        beforeGroupWriteEffect(id, 'sequence');
        ok = false; // revoked after sequence/metadata commit, before trim finishes
        assertGroupWriteCurrent(id);
        return 1;
      }),
      dismissRefusals: vi.fn(async (id) => {
        beforeGroupWriteEffect(id, 'refusals');
        ok = false; // revoked after refusals file commit
      }),
    });

    ok = true;
    expect(await host.saveRetention('gp_1', { maxPerTopic: 10, maxTotal: 20 }, () => ok)).toEqual({
      status: 409,
      body: { error: 'group_write_outcome_unknown', committed: true },
      committed: true,
    });

    ok = true;
    expect(await host.dismissRefusals('gp_1', {}, () => ok)).toEqual({
      status: 409,
      body: { error: 'group_write_outcome_unknown', committed: true },
      committed: true,
    });
  });

  it('answers auto-join offers and sets own grants with sanitized responses and strict validation', async () => {
    const { host, deps } = makeDeps();
    const offer = await host.answerAutoJoinOffer('gp_1', { accept: true }, () => true);
    expect(offer.status).toBe(200);
    expect(deps.answerAutoJoinOffer).toHaveBeenCalledWith('gp_1', true, { withinExclusive: true, skipReconcile: true });
    expect(deps.reconcileMembership).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(offer.body)).not.toContain(FAKE_TOKEN);
    expect((await host.answerAutoJoinOffer('gp_1', { accept: 'yes' }, () => true)).status).toBe(400);

    const grant = await host.setOwnGrant('gp_1', { grant: 'deliver', mode: 'allow' }, { label: 'user' }, () => true);
    expect(grant.status).toBe(200);
    expect(deps.setOwnGrant).toHaveBeenCalledWith('gp_1', 'deliver', 'allow', { author: { label: 'user' }, withinExclusive: true });
    expect(deps.describeRoles).toHaveBeenCalledWith('gp_1');
    expect((await host.setOwnGrant('gp_1', { grant: 'admin', mode: 'allow' }, { label: 'user' }, () => true)).status).toBe(400);
    expect((await host.setOwnGrant('gp_1', { grant: 'deliver', mode: 'ask' }, { label: 'user' }, () => true)).status).toBe(400);
  });

  it('rechecks authorization immediately before every write side effect', async () => {
    let ok = true;
    const { host, deps } = makeDeps({
      getAgentRegistration: vi.fn(async () => { ok = false; return { orchestrator: 'claude-code', runtime: 'pty' }; }),
    });
    expect(await host.injectMessage({ agentId: 'a1', message: 'blocked' }, () => ok)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(deps.injectPtyText).not.toHaveBeenCalled();

    expect(await host.dismissRefusals('gp_1', {}, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.dismissRefusals).not.toHaveBeenCalled();

    expect(await host.saveRetention('gp_1', { maxPerTopic: 10, maxTotal: 20 }, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.setRetention).not.toHaveBeenCalled();

    expect(await host.answerAutoJoinOffer('gp_1', { accept: true }, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.answerAutoJoinOffer).not.toHaveBeenCalled();

    expect(await host.setOwnGrant('gp_1', { grant: 'wake', mode: 'allow' }, { label: 'user' }, () => false)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(deps.setOwnGrant).not.toHaveBeenCalled();
  });
});

describe('annex-group-parity (PR 3: membership writes and cross-host creation #4677)', () => {
  const REMOTE_FP = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';

  it('handles add-member, exclude-member, confirm-unlinked-members and set-automatic-membership with strict validation and #4916 name sanitization', async () => {
    const { host, deps } = makeDeps({
      describeMembership: vi.fn(async (): Promise<GroupProjectMembershipView> => ({
        groupProjectId: 'gp_1',
        managed: true,
        autoJoin: false,
        includeLinkedComputers: false,
        automaticMembership: { scope: { level: 'project', projectId: 'p1', reach: 'network' }, projectName: 'Alpha\u202E\u0007', editable: true },
        members: [{ agentId: 'a1', name: `Builder\u202E\u0007 ${FAKE_TOKEN}`, kind: 'durable', via: 'explicit', projectId: 'p1', projectName: 'Repo /Users/alice/secret' }],
        excluded: [{ agentId: 'a2', name: 'Old\u2066\uFEFF', excludedAt: '2026-12-06T00:00:00.000Z' }],
      })),
    });

    const added = await host.addMember('gp_1', { agentId: `remote_1@${REMOTE_FP}` }, () => true);
    expect(added.status).toBe(200);
    expect(deps.addMember).toHaveBeenCalledWith('gp_1', `remote_1@${REMOTE_FP}`, { withinExclusive: true, skipReconcile: true });
    expect(deps.reconcileMembership).toHaveBeenCalledTimes(1);
    const addedBody = JSON.stringify(added.body);
    expect(addedBody).not.toContain(FAKE_TOKEN);
    expect(addedBody).not.toContain('/Users/alice/secret');
    expect(addedBody).not.toContain('\u0007');
    expect(addedBody).not.toMatch(/[\u202E\u2066\uFEFF]/);

    const excluded = await host.excludeMember('gp_1', { agentId: 'a1' }, () => true);
    expect(excluded.status).toBe(200);
    expect(deps.excludeMember).toHaveBeenCalledWith('gp_1', 'a1', { withinExclusive: true, skipReconcile: true });

    const confirmed = await host.confirmUnlinkedMembers('gp_1', { confirmLeaving: [`remote_1@${REMOTE_FP}`] }, () => true);
    expect(confirmed.status).toBe(200);
    expect(deps.confirmUnlinkedMembers).toHaveBeenCalledWith('gp_1', [`remote_1@${REMOTE_FP}`], { withinExclusive: true, skipReconcile: true });

    const auto = await host.setAutomaticMembership('gp_1', { autoJoin: false, includeLinkedComputers: true }, () => true);
    expect(auto.status).toBe(200);
    expect(deps.setAutomaticMembership).toHaveBeenCalledWith('gp_1', { autoJoin: false, includeLinkedComputers: true }, { withinExclusive: true, skipReconcile: true });

    // Strict keys, no default confirm, invalid addresses rejected.
    expect((await host.addMember('gp_1', { agentId: 'a1', author: { label: 'user' } }, () => true)).status).toBe(400);
    expect((await host.addMember('gp_1', { agentId: '../escape' }, () => true)).status).toBe(400);
    expect((await host.addMember('gp_1', { agentId: 'a1@not-a-fingerprint' }, () => true)).status).toBe(400);
    expect((await host.excludeMember('gp_1', {}, () => true)).status).toBe(400);
    expect((await host.confirmUnlinkedMembers('gp_1', {}, () => true)).status).toBe(400);
    expect((await host.confirmUnlinkedMembers('gp_1', { confirmLeaving: ['../bad'] }, () => true)).status).toBe(400);
    expect((await host.setAutomaticMembership('gp_1', { autoJoin: true, includeLinkedComputers: false, excluded: ['a1'] }, () => true)).status).toBe(400);
    expect((await host.setAutomaticMembership('gp_1', { autoJoin: true }, () => true)).status).toBe(400);
  });

  it('aborts membership writes with 403 before commit and returns 409 committed after partial commit', async () => {
    let ok = true;
    const { host } = makeDeps({
      addMember: vi.fn(async (id) => {
        await Promise.resolve();
        ok = false;
        assertGroupWriteCurrent(id);
        return { groupProjectId: id, managed: true, autoJoin: false, members: [], excluded: [] };
      }),
      excludeMember: vi.fn(async (id) => {
        beforeGroupWriteEffect(id, 'membership');
        ok = false;
        assertGroupWriteCurrent(id);
        return { groupProjectId: id, managed: true, autoJoin: false, members: [], excluded: [] };
      }),
      confirmUnlinkedMembers: vi.fn(async (id) => {
        beforeGroupWriteEffect(id, 'membership');
        ok = false;
        return { groupProjectId: id, managed: true, autoJoin: false, members: [], excluded: [] };
      }),
      setAutomaticMembership: vi.fn(async (id) => {
        await Promise.resolve();
        ok = false;
        assertGroupWriteCurrent(id);
        return { groupProjectId: id, managed: true, autoJoin: false, members: [], excluded: [] };
      }),
    });

    ok = true;
    expect(await host.addMember('gp_1', { agentId: 'a1' }, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.setAutomaticMembership('gp_1', { autoJoin: false, includeLinkedComputers: false }, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.excludeMember('gp_1', { agentId: 'a1' }, () => ok)).toEqual({
      status: 409,
      body: { error: 'group_write_outcome_unknown', committed: true },
      committed: true,
    });
    ok = true;
    expect(await host.confirmUnlinkedMembers('gp_1', { confirmLeaving: ['a1'] }, () => ok)).toEqual({
      status: 409,
      body: { error: 'group_write_outcome_unknown', committed: true },
      committed: true,
    });
  });

  it('lists sanitized create hosts and validates/fences create-on-host without trusting paths or remote author', async () => {
    const { host, deps } = makeDeps();
    const hostsReply = await host.listCreateHosts(() => true);
    expect(hostsReply.status).toBe(200);
    const hostsText = JSON.stringify(hostsReply.body);
    expect(hostsText).not.toContain(FAKE_TOKEN);
    expect(hostsText).not.toContain('/Users/alice/secret');
    expect(hostsText).not.toContain('\u0000');
    expect(hostsText).not.toContain('\u202E');

    let readOk = true;
    vi.mocked(deps.listCreateHosts).mockImplementationOnce(async () => { readOk = false; return []; });
    expect(await host.listCreateHosts(() => readOk)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    const created = await host.createOnHost({
      host: REMOTE_FP,
      name: 'Release Crew',
      options: { scope: { level: 'project', projectId: 'proj_1', reach: 'network' }, membership: { autoJoin: true, includeLinkedComputers: true, excluded: ['a1'] } },
    }, () => true);
    expect(created.status).toBe(200);
    expect(created.committed).toBe(true);
    const createdText = JSON.stringify(created.body);
    expect(createdText).not.toContain('\u202E');
    expect((created.body as { outcome: RemoteCreateOutcome }).outcome.hostName).not.toContain(FAKE_TOKEN);

    // Retry without options succeeds.
    const retried = await host.createOnHost({ host: REMOTE_FP, name: 'Release Crew', retryOf: 'rc_abc123' }, () => true);
    expect(retried.status).toBe(200);

    // Rejects remote author, arbitrary paths, local reach, forbidden #4916 name chars, non-fingerprint host.
    expect((await host.createOnHost({ host: REMOTE_FP, name: 'Crew', options: { scope: { level: 'app', reach: 'network' } }, author: { kind: 'person' } }, () => true)).status).toBe(400);
    expect((await host.createOnHost({ host: REMOTE_FP, name: 'Crew', options: { scope: { level: 'project', projectId: '/Users/alice/repo', reach: 'network' } } }, () => true)).status).toBe(400);
    expect((await host.createOnHost({ host: REMOTE_FP, name: 'Crew', options: { scope: { level: 'app', reach: 'local' } } }, () => true)).status).toBe(400);
    expect((await host.createOnHost({ host: REMOTE_FP, name: 'Bad\u202EName', options: { scope: { level: 'app', reach: 'network' } } }, () => true)).status).toBe(400);
    expect((await host.createOnHost({ host: 'not-a-fp', name: 'Crew', options: { scope: { level: 'app', reach: 'network' } } }, () => true)).status).toBe(400);

    // Pre-commit revocation -> 403; post-commit revocation -> 409 committed.
    let writeOk = true;
    vi.mocked(deps.createOnHost).mockImplementationOnce(async (_h, _n, _o, _r, guard) => {
      writeOk = false;
      guard.assertAuthorized();
      throw new Error('unreachable');
    });
    expect(await host.createOnHost({
      host: REMOTE_FP,
      name: 'Blocked',
      options: { scope: { level: 'app', reach: 'network' } },
    }, () => writeOk)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });

    writeOk = true;
    vi.mocked(deps.createOnHost).mockImplementationOnce(async (_h, _n, _o, _r, guard) => {
      guard.assertAuthorized();
      guard.onCommitted();
      writeOk = false;
      return { requestId: 'rc_2', host: REMOTE_FP, hostName: 'Studio', status: 'created', groupProjectId: 'gp_2', project: null };
    });
    expect(await host.createOnHost({
      host: REMOTE_FP,
      name: 'CommittedThenRevoked',
      options: { scope: { level: 'app', reach: 'network' } },
    }, () => writeOk)).toEqual({
      status: 409,
      body: { error: 'group_write_outcome_unknown', committed: true },
      committed: true,
    });
  });

  it('maps typed GroupProjectError codes to bounded HTTP refusals and does not classify plain Errors by message text', async () => {
    const { host, deps } = makeDeps();

    vi.mocked(deps.addMember).mockRejectedValueOnce(new GroupProjectError('agent_not_found', 'That agent does not exist here.'));
    expect(await host.addMember('gp_1', { agentId: 'a1' }, () => true)).toEqual({
      status: 404,
      body: { error: 'agent_not_found' },
    });

    vi.mocked(deps.addMember).mockRejectedValueOnce(new GroupProjectError('not_host', 'A quick agent joins a group project only on the machine that hosts it.'));
    expect(await host.addMember('gp_1', { agentId: 'a1' }, () => true)).toEqual({
      status: 409,
      body: { error: 'not_host' },
    });

    vi.mocked(deps.setAutomaticMembership).mockRejectedValueOnce(
      new GroupProjectError('unlinked_members_pending', 'Review who leaves the unlinked project copy before changing automatic membership.'),
    );
    expect(await host.setAutomaticMembership('gp_1', { autoJoin: false, includeLinkedComputers: false }, () => true)).toEqual({
      status: 409,
      body: { error: 'unlinked_members_pending' },
    });

    vi.mocked(deps.setAutomaticMembership).mockRejectedValueOnce(new GroupProjectError('invalid_body', 'Invalid automatic membership options.'));
    expect(await host.setAutomaticMembership('gp_1', { autoJoin: false, includeLinkedComputers: false }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });

    vi.mocked(deps.createOnHost).mockRejectedValueOnce(
      new GroupProjectError('invalid_scope', 'A group project hosted on another computer must be shared with your network.'),
    );
    expect(await host.createOnHost({
      host: REMOTE_FP,
      name: 'ScopeErr',
      options: { scope: { level: 'app', reach: 'network' } },
    }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_scope' },
    });

    vi.mocked(deps.createOnHost).mockRejectedValueOnce(new GroupProjectError('network_unavailable', 'This computer has no Annex Network identity.'));
    expect(await host.createOnHost({
      host: REMOTE_FP,
      name: 'NoNetErr',
      options: { scope: { level: 'app', reach: 'network' } },
    }, () => true)).toEqual({
      status: 409,
      body: { error: 'network_unavailable' },
    });

    // Plain Errors with the same wording fall through to unexpected error (rethrow) rather than typed refusals.
    vi.mocked(deps.addMember).mockRejectedValueOnce(new Error('That agent does not exist here.'));
    await expect(host.addMember('gp_1', { agentId: 'a1' }, () => true)).rejects.toThrow('That agent does not exist here.');

    vi.mocked(deps.setAutomaticMembership).mockRejectedValueOnce(new Error('Invalid automatic membership options.'));
    await expect(host.setAutomaticMembership('gp_1', { autoJoin: false, includeLinkedComputers: false }, () => true)).rejects.toThrow(
      'Invalid automatic membership options.',
    );

    vi.mocked(deps.createOnHost).mockRejectedValueOnce(new Error('This computer has no Annex Network identity.'));
    await expect(host.createOnHost({
      host: REMOTE_FP,
      name: 'PlainNetErr',
      options: { scope: { level: 'app', reach: 'network' } },
    }, () => true)).rejects.toThrow('This computer has no Annex Network identity.');
  });
});

describe('annex-group-parity: every route', () => {
  type Host = ReturnType<typeof makeDeps>['host'];
  type Ask = (host: Host, authorized: () => boolean, id?: string) => Promise<{ status: number; body: unknown }>;
  type Service = Exclude<keyof AnnexGroupParityDeps, 'maxResponseBytes'>;
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const UNKNOWN = { status: 409, body: { error: 'group_write_outcome_unknown', committed: true }, committed: true };
  const refused = (status: number, error: string) => ({ status, body: { error } });
  const yes = () => true;
  const query = (text = '') => new URLSearchParams(text);
  const HOST = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
  const NETWORK = { reach: 'network', level: 'app' };

  const GROUP_READS: Array<[string, Service[], Ask]> = [
    ['getGroup', ['getGroup'], (h, ok, id = 'gp_1') => h.getGroup(id, ok)],
    ['operations', ['operations'], (h, ok, id = 'gp_1') => h.operations(id, ok)],
    ['getRetention', ['getRegistryGroup'], (h, ok, id = 'gp_1') => h.getRetention(id, ok)],
    ['estimateTrim', ['getRegistryGroup', 'estimateTrim'], (h, ok, id = 'gp_1') => h.estimateTrim(id, query('maxPerTopic=1&maxTotal=2'), ok)],
    ['listMembers', ['describeMembership'], (h, ok, id = 'gp_1') => h.listMembers(id, ok)],
    ['getRoster', ['describeRoster'], (h, ok, id = 'gp_1') => h.getRoster(id, ok)],
  ];
  const READS: typeof GROUP_READS = [
    ...GROUP_READS,
    ['listGroups', ['listGroups'], (h, ok) => h.listGroups(query(), ok)],
    ['scopeOptions', ['scopeOptions'], (h, ok) => h.scopeOptions(ok)],
    ['previewAutoJoin', ['previewAutoJoin'], (h, ok) => h.previewAutoJoin({ scope: NETWORK }, ok)],
    ['getCoverage', ['listCoverage'], (h, ok) => h.getCoverage(query(), ok)],
    ['listCreateHosts', ['listCreateHosts'], (h, ok) => h.listCreateHosts(ok)],
  ];
  /** What each change asks: the change itself, then what follows it. */
  const CHANGES: typeof GROUP_READS = [
    ['dismissRefusals', ['dismissRefusals'], (h, ok, id = 'gp_1') => h.dismissRefusals(id, undefined, ok)],
    ['saveRetention', ['setRetention', 'touchRegistry'], (h, ok, id = 'gp_1') => h.saveRetention(id, { maxPerTopic: 1, maxTotal: 2 }, ok)],
    ['setOwnGrant', ['setOwnGrant', 'describeRoles'], (h, ok, id = 'gp_1') => h.setOwnGrant(id, { grant: 'wake', mode: 'off' }, { label: 'user' }, ok)],
    ...([
      ['answerAutoJoinOffer', { accept: true }],
      ['addMember', { agentId: 'a1' }],
      ['excludeMember', { agentId: 'a1' }],
      ['confirmUnlinkedMembers', { confirmLeaving: ['a1'] }],
      ['setAutomaticMembership', { autoJoin: true, includeLinkedComputers: false }],
    ] as const).map(([name, body]): typeof GROUP_READS[number] => (
      [name, [name, 'reconcileMembership', 'describeMembership'], (h, ok, id = 'gp_1') => h[name](id, body, ok)]
    )),
  ];

  /** A host that notes what it asks, and calls `during` while that answers. */
  function traced(during: (count: number, args: unknown[]) => void = () => {}) {
    const asked: string[] = [];
    const { deps } = makeDeps();
    const noted = Object.fromEntries(Object.entries(deps).map(([name, service]) => [name, name === 'withGroupWriteScope' ? service
      : name === 'exclusive' ? async (_id: string, run: () => Promise<unknown>) => { asked.push('lock'); const result = await run(); asked.push('unlock'); return result; }
        : async (...args: unknown[]) => {
          asked.push(name);
          const result = await (service as (...a: unknown[]) => Promise<unknown>)(...args);
          during(asked.filter((step) => !step.endsWith('lock')).length, args);
          return result;
        }])) as unknown as AnnexGroupParityDeps;
    return { asked, host: createAnnexGroupParityHost(noted) };
  }

  it.each(READS)('%s asks its services in order, and stops at whichever access ends in', async (_name, services, ask) => {
    const paired = traced();
    expect((await ask(paired.host, yes)).status).toBe(200);
    expect(paired.asked).toEqual(services);
    for (let last = 0; last <= services.length; last++) {
      let still = last > 0;
      const { host, asked } = traced((count) => { if (count === last) still = false; });
      expect(await ask(host, () => still)).toEqual(REVOKED);
      expect(asked).toEqual(services.slice(0, last));
    }
  });

  it.each(READS)('%s names a failure it knows, and throws on any other', async (_name, services, ask) => {
    for (const service of services) {
      const failing = (error: Error) => makeDeps({ [service]: vi.fn(async () => { throw error; }) }).host;
      expect(await ask(failing(new GroupProjectError('not_host', FAKE_TOKEN)), yes)).toEqual(refused(409, 'not_host'));
      await expect(ask(failing(new Error('EACCES')), yes)).rejects.toThrow('EACCES');
      let paired = true;
      const { host } = makeDeps({ [service]: vi.fn(async () => { paired = false; throw new Error('EACCES'); }) });
      expect(await ask(host, () => paired)).toEqual(REVOKED);
    }
  });

  it.each([...GROUP_READS, ...CHANGES])('%s refuses a group id it cannot read before asking anything', async (_name, _services, ask) => {
    const { host, asked } = traced();
    for (const id of ['..%2Fetc', '%E0%A4%A', '', 'a..b', 'constructor']) expect(await ask(host, yes, id)).toEqual(refused(400, 'invalid_id'));
    expect(asked).toEqual([]);
  });

  it.each(CHANGES)('%s is made under the group\'s lock, and marked as committed', async (name, [change, ...after], ask) => {
    const { host, asked } = traced((count) => { if (count === 1) beforeGroupWriteEffect('gp_1', 'change'); });
    expect(await ask(host, yes)).toMatchObject({ status: 200, committed: true });
    expect(asked).toEqual(name === 'dismissRefusals' ? [change] : ['lock', change, 'unlock', ...after]);
  });

  it.each(CHANGES)('%s changes nothing once access has ended', async (_name, [change], ask) => {
    let still = true;
    const changed = vi.fn();
    const { host } = makeDeps({ [change]: vi.fn(async () => { still = false; beforeGroupWriteEffect('gp_1', 'change'); changed(); }) });
    expect(await ask(host, () => still)).toEqual(REVOKED);
    expect(changed).not.toHaveBeenCalled();
    const { host: never, asked } = traced();
    expect(await ask(never, () => false)).toEqual(REVOKED);
    expect(asked).toEqual([]);
  });

  it.each(CHANGES)('%s names a refusal from before its change, and cannot say how it went after', async (_name, services, ask) => {
    const [change] = services;
    const failing = (at: Service, error: Error, begin: boolean) => makeDeps({
      [change]: vi.fn(async () => { if (begin) beforeGroupWriteEffect('gp_1', 'change'); if (at === change) throw error; }),
      ...(at !== change && { [at]: vi.fn(async () => { throw error; }) }),
    }).host;
    expect(await ask(failing(change, new GroupProjectError('not_host', FAKE_TOKEN), false), yes)).toEqual(refused(409, 'not_host'));
    await expect(ask(failing(change, new Error('EACCES'), false), yes)).rejects.toThrow('EACCES');
    for (const at of services) expect(await ask(failing(at, new GroupProjectError('not_host', FAKE_TOKEN), true), yes)).toEqual(UNKNOWN);
    for (let last = 1; last <= services.length; last++) {
      let still = true;
      const { host } = traced((count) => { if (count === 1) beforeGroupWriteEffect('gp_1', 'change'); if (count === last) still = false; });
      expect(await ask(host, () => still)).toEqual(UNKNOWN);
    }
  });

  it('cannot say how a remote creation went once it was sent', async () => {
    let paired = true;
    const create = (run: (guard: { assertAuthorized: () => void; onCommitted: () => void }) => void) => {
      paired = true;
      return makeDeps({ createOnHost: vi.fn(async (_host, _name, _options, _retryOf, guard): Promise<RemoteCreateOutcome> => {
        run(guard);
        return { requestId: 'rc_1', host: HOST, hostName: 'Studio', status: 'waiting' } as RemoteCreateOutcome;
      }) }).host.createOnHost({ host: HOST, name: 'Squad', options: { scope: NETWORK } }, () => paired);
    };
    expect(await create(() => {})).not.toHaveProperty('committed');
    expect(await create((guard) => { guard.onCommitted(); })).toMatchObject({ status: 200, committed: true });
    expect(await create((guard) => { guard.onCommitted(); throw new Error('lost'); })).toEqual(UNKNOWN);
    expect(await create((guard) => { guard.onCommitted(); paired = false; })).toEqual(UNKNOWN);
    expect(await create((guard) => { paired = false; guard.assertAuthorized(); guard.onCommitted(); })).toEqual(REVOKED);
    expect(await create(() => { throw new GroupProjectError('network_unavailable', FAKE_TOKEN); })).toEqual(refused(409, 'network_unavailable'));
  });

  it.each([
    ['listGroups', (h: Host, q: URLSearchParams) => h.listGroups(q, yes), 'projects'],
    ['getCoverage', (h: Host, q: URLSearchParams) => h.getCoverage(q, yes), 'coverage'],
  ] as const)('%s answers one page at a time', async (_name, ask, list) => {
    const { host } = makeDeps();
    const page = async (text: string) => {
      const { body } = await ask(host, query(text));
      const { [list]: items, ...rest } = body as Record<string, unknown[]>;
      return { count: items.length, ...rest };
    };
    expect(await page('')).toEqual({ count: 2, total: 2, offset: 0, next: null });
    expect(await page('limit=1')).toEqual({ count: 1, total: 2, offset: 0, next: 1 });
    expect(await page('offset=1&limit=1')).toEqual({ count: 1, total: 2, offset: 1, next: null });
    expect(await page('offset=5')).toEqual({ count: 0, total: 2, offset: 5, next: null });
    for (const text of ['limit=0', 'limit=1000000', 'offset=-1', 'offset=01', 'offset=', 'limit=1.5', 'offset=1&offset=1', 'other=1']) {
      expect(await ask(host, query(text))).toEqual(refused(400, 'invalid_query'));
    }
  });

  it('refuses a query or a body it cannot read before asking anything', async () => {
    const { host, asked } = traced();
    for (const text of ['', 'maxPerTopic=1', 'maxPerTopic=0&maxTotal=1', 'maxPerTopic=1&maxTotal=0', 'maxPerTopic=1&maxTotal=1&maxTotal=1', 'maxPerTopic=1&maxTotal=9007199254740993']) {
      expect(await host.estimateTrim('gp_1', query(text), yes)).toEqual(refused(400, 'invalid_query'));
    }
    expect(await host.getCoverage(query('groupProjectId=..'), yes)).toEqual(refused(400, 'invalid_query'));
    for (const body of [null, {}, { scope: NETWORK, options: null }, { scope: NETWORK, extra: 1 }, { scope: { level: 'app' } }]) {
      expect(await host.previewAutoJoin(body, yes)).toEqual(refused(400, 'invalid_body'));
    }
    const target = { host: HOST, name: 'Squad', options: { scope: NETWORK } };
    for (const body of [null, { ...target, name: ' ' }, { ...target, host: 'studio' }, { ...target, options: null }, { ...target, options: undefined }, { ...target, options: { scope: { ...NETWORK, reach: 'local' } } }, { ...target, retryOf: 'a b' }, { ...target, path: '/tmp' }]) {
      expect(await host.createOnHost(body, yes)).toEqual(refused(400, 'invalid_body'));
    }
    const unreadable: unknown[] = [null, [], 'a1', { agentId: 'a1', message: 'hi', source: 'user' }, { accept: true, agentId: 'a1' }, { maxPerTopic: 1, maxTotal: 2, x: 1 }];
    for (const body of unreadable) {
      for (const route of ['dismissRefusals', 'saveRetention', 'answerAutoJoinOffer', 'addMember', 'excludeMember', 'confirmUnlinkedMembers', 'setAutomaticMembership'] as const) {
        expect(await host[route]('gp_1', body, yes)).toEqual(refused(400, 'invalid_body'));
      }
      expect(await host.setOwnGrant('gp_1', body, { label: 'user' }, yes)).toEqual(refused(400, 'invalid_body'));
      expect(await host.injectMessage(body, yes)).toEqual(refused(400, 'invalid_body'));
    }
    expect(asked).toEqual([]);
  });

  it('says a message went out with an unknown outcome only when it was sent', async () => {
    const send = async (kind: 'pty' | 'chat', fails: boolean) => {
      let paired = true;
      const leave = (): void => { paired = false; if (fails) throw new Error('lost'); };
      const { host } = makeDeps({
        injectPtyText: vi.fn(async () => leave()),
        getAgentRuntime: vi.fn(async (agentId: string): Promise<DeliveryRuntime> => ({
          agentId, kind, isRunning: () => true, getState: () => 'idle', sendMessage: vi.fn(async () => { leave(); return { delivery: 'prompt' as const }; }),
        })),
      });
      return host.injectMessage({ agentId: 'a1', message: 'hi' }, () => paired);
    };
    for (const kind of ['pty', 'chat'] as const) {
      expect(await send(kind, false)).toEqual(UNKNOWN);
      expect(await send(kind, true)).toEqual(REVOKED);
    }
  });

  it('sends nothing to an agent it cannot find or reach, or once access has ended', async () => {
    const { host, deps } = makeDeps();
    const send = (agentId: string, message = 'hi', authorized = yes) => host.injectMessage({ agentId, message }, authorized);
    for (const id of ['..', 'a/b', '']) expect(await send(id)).toEqual(refused(400, 'invalid_body'));
    expect(await send('a1', 'é'.repeat(GROUP_PARITY_MAX_MESSAGE_BYTES / 2 + 1))).toEqual(refused(413, 'payload_too_large'));
    expect(deps.getAgentRegistration).not.toHaveBeenCalled();
    expect(await send('gone')).toEqual(refused(404, 'agent_not_found'));
    expect(deps.getAgentRuntime).not.toHaveBeenCalled();
    vi.mocked(deps.getAgentRuntime).mockResolvedValueOnce(null);
    expect(await send('a1')).toEqual(refused(409, 'runtime_unsupported'));

    for (const service of ['getAgentRegistration', 'getAgentRuntime', 'getPasteSubmitTiming'] as const) {
      let paired = true;
      const { host: leaving, asked } = traced(() => { if (asked.at(-1) === service) paired = false; });
      expect(await leaving.injectMessage({ agentId: 'a1', message: 'hi' }, () => paired)).toEqual(REVOKED);
      expect(asked.at(-1)).toBe(service);
    }
    expect(deps.injectPtyText).not.toHaveBeenCalled();
  });

  it('pastes at the usual speed for a CLI without its own', async () => {
    const { host, deps } = makeDeps({ getPasteSubmitTiming: vi.fn(async () => undefined) });
    expect((await host.injectMessage({ agentId: 'a1', message: 'hi' }, yes)).status).toBe(200);
    expect(vi.mocked(deps.injectPtyText).mock.calls[0][2]).toEqual({ initialDelayMs: 350, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 30 });
  });

  it('asks about the group and with the options it was given', async () => {
    const { host, deps } = makeDeps();
    const options = { autoJoin: true, includeLinkedComputers: false };
    await host.previewAutoJoin({ scope: NETWORK, options }, yes);
    await host.previewAutoJoin({ scope: NETWORK }, yes);
    expect(vi.mocked(deps.previewAutoJoin).mock.calls).toEqual([[NETWORK, options], [NETWORK]]);
    await host.getCoverage(query('groupProjectId=gp_1'), yes);
    await host.getCoverage(query(), yes);
    expect(vi.mocked(deps.listCoverage).mock.calls).toEqual([['gp_1'], []]);
  });

  it('takes the host\'s words out of a single group as well, and says when there is none', async () => {
    const { host, deps } = makeDeps();
    expect(JSON.stringify(((await host.getGroup('gp_1', yes)).body as { project: GroupProject }).project.network)).not.toContain(FAKE_TOKEN);
    expect(await host.estimateTrim('gp_none', query('maxPerTopic=1&maxTotal=2'), yes)).toEqual(refused(404, 'group_project_not_found'));
    expect(deps.estimateTrim).not.toHaveBeenCalled();
  });

  it.each([
    { maxPerTopic: 1, maxTotal: 0 }, { maxPerTopic: 0, maxTotal: 1 }, { maxPerTopic: 1, maxTotal: 1.5 }, { maxPerTopic: 1, maxTotal: '2' }, { maxPerTopic: 1 }, { maxPerTopic: 1, maxTotal: 2 ** 53 },
  ])('refuses the limits %j', async (limits) => {
    const { host, deps } = makeDeps();
    expect(await host.saveRetention('gp_1', limits, yes)).toEqual(refused(400, 'invalid_body'));
    expect(deps.setRetention).not.toHaveBeenCalled();
  });

  it.each([
    [Object.assign(new Error('x'), { name: 'GroupProjectNetworkError' }), 400, 'invalid_body'],
    [new Error(GROUP_CREATE_REQUEST_MISSING_MESSAGE), 404, 'request_not_found'],
    [new Error('That group does not exist.'), 404, 'group_project_not_found'],
    [new Error('It could not be verified.'), 409, 'inventory_unavailable'],
  ])('answers "%s" with %i %s', async (error, status, code) => {
    const { host } = makeDeps({ createOnHost: vi.fn(async () => { throw error; }) });
    expect(await host.createOnHost({ host: HOST, name: 'Squad', retryOf: 'rc_1' }, yes)).toEqual(refused(status, code));
  });

  it('answers 413 for a reply larger than the caller will read', async () => {
    for (const [, , ask] of [...READS, ...CHANGES]) expect(await ask(makeDeps({ maxResponseBytes: 5 }).host, yes)).toMatchObject(refused(413, 'response_too_large'));
  });
});
