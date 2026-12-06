import { describe, expect, it, vi } from 'vitest';
import { DISPATCHER_OFF } from '../../shared/dispatcher-types';
import { createAnnexDispatcherParityHost, type AnnexDispatcherParityHostDeps } from './annex-dispatcher-parity';
import {
  checkRemoteDispatcherBehavior,
  completeRemoteDispatcherSetup,
  followRemoteDispatcherLeadAgain,
  listRemoteConnectableAgents,
  queueRemoteMessageForLead,
  readRemoteAgentCard,
  readRemoteDispatcherLead,
  readRemoteDispatcherTeaching,
  saveRemoteAgentCard,
  setRemoteDispatcherLead,
  setRemoteDispatcherSetupStatus,
  takeBackRemoteDispatcherFromLead,
  tryRemoteDispatcherPersonality,
  type DispatcherParityTransport,
} from './annex-dispatcher-parity-client';
import { AGENT_CARDS_UNAVAILABLE } from './dispatcher/dispatcher-agent-card-source';

const SAMPLE_DISPATCHER_STATE = {
  ...DISPATCHER_OFF,
  enabled: true,
  savedOn: true,
  offReason: null,
  agentId: 'disp-work',
  chatAgentId: 'disp-chat',
  path: '/host/secret/path',
  chatPath: '/host/secret/chat-path',
  config: {
    id: 'disp-work',
    name: 'Helper',
    color: 'indigo',
    orchestrator: 'claude-code' as const,
    worktreePath: '/host/secret/wt',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  setup: { status: 'done' as const, upgrade: false },
};

function makeDeps(overrides: Partial<AnnexDispatcherParityHostDeps> = {}): AnnexDispatcherParityHostDeps {
  return {
    listConnectableAgents: vi.fn(async () => [
      {
        projectId: 'p1',
        projectPath: '/Users/dev/secret-repo',
        projectName: 'Repo',
        agentId: 'durable-1',
        name: 'Scout',
        color: 'indigo',
        connected: true,
        purpose: 'Handles API token=sk-secret1234567890123456',
      },
    ]),
    readAgentCardView: vi.fn(async (agentId) => (
      agentId === 'durable-1'
        ? { state: 'ready' as const, card: { purpose: 'Main', contactWhen: 'For ghp_1234567890abcdefghij123456', owns: 'web/' } }
        : null
    )),
    saveAgentCardEdit: vi.fn(async (_agentId, fields) => ({
      state: 'ready' as const,
      card: { purpose: 'Main', ...fields },
    })),
    readDispatcherTeaching: vi.fn(async () => ({
      agents: [{ id: 'durable-1', name: 'Scout', running: true, purpose: 'Uses token=sk-secret1234567890123456' }],
    })),
    checkDispatcherBehavior: vi.fn(async () => ({ ready: true as const })),
    setDispatcherSetupStatus: vi.fn(async (status) => ({
      ...SAMPLE_DISPATCHER_STATE,
      setup: { status, upgrade: false },
    })),
    completeDispatcherSetup: vi.fn(async () => SAMPLE_DISPATCHER_STATE),
    tryDispatcherPersonality: vi.fn(async () => ({ ok: true as const, text: 'Hello sk-secret1234567890123456' })),
    getLeadState: vi.fn(() => ({
      available: true,
      canChoose: true,
      role: 'follower' as const,
      lead: { machine: 'fp-lead', name: 'Studio', self: false, online: false, dispatcherOn: true },
      choices: [
        { machine: 'fp-self', name: 'Laptop', self: true, online: true, dispatcherOn: true },
        { machine: 'fp-lead', name: 'Studio', self: false, online: false, dispatcherOn: true },
      ],
      confirmedBy: ['Studio'],
      waitingOn: [],
      clearedFor: null,
      changedByName: 'Laptop',
      changedAt: '2026-12-06T00:00:00.000Z',
      following: true,
      tookBack: false,
      leadLastSeen: '2026-12-06T00:00:00.000Z',
      outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
      localNews: { count: 0, needsUser: false },
    })),
    leadOutboxState: vi.fn(() => ({
      waiting: 1,
      oldestAt: '2026-12-06T00:00:00.000Z',
      expired: 0,
      failed: null,
      held: [{ id: 'h1', machine: 'fp-old', text: 'Held sk-secret1234567890123456', queuedAt: '2026-12-06T00:00:00.000Z' }],
    })),
    localNewsState: vi.fn(() => ({ count: 1, needsUser: false })),
    chooseLead: vi.fn(async () => ({ v: 1, lead: 'fp-lead', rev: 2, changedAt: '2026-12-06T00:00:00.000Z', by: 'fp-self' })),
    takeBackFromLead: vi.fn(async () => undefined),
    followLeadAgain: vi.fn(async () => undefined),
    queueForLead: vi.fn(async () => ({ id: 'msg-1' })),
    ...overrides,
  };
}

describe('annex-dispatcher-parity host (Slice 1: cards, connectable agents, teaching)', () => {
  it('lists connectable agents without projectPath and redacts secrets', async () => {
    const host = createAnnexDispatcherParityHost(makeDeps());
    const reply = await host.listConnectableAgentsForRemote(() => true);
    expect(reply.status).toBe(200);
    const json = JSON.stringify(reply.body);
    expect(json).not.toContain('/Users/dev/secret-repo');
    expect(json).not.toContain('sk-secret1234567890123456');
    expect(reply.body).toEqual({
      agents: [expect.objectContaining({ projectId: 'p1', projectName: 'Repo', agentId: 'durable-1', connected: true })],
    });
  });

  it('refuses reads when authorization drops before or mid-request', async () => {
    const deps = makeDeps({
      listConnectableAgents: vi.fn(async () => {
        allowed = false;
        return [];
      }),
    });
    const host = createAnnexDispatcherParityHost(deps);
    let allowed = false;
    expect((await host.listConnectableAgentsForRemote(() => allowed)).status).toBe(403);
    expect(deps.listConnectableAgents).not.toHaveBeenCalled();

    allowed = true;
    const mid = await host.listConnectableAgentsForRemote(() => allowed);
    expect(mid.status).toBe(403);
    expect(mid.body).toEqual({ error: 'authorization_revoked' });
  });

  it('validates agentId on read and save, and redacts card secrets', async () => {
    const host = createAnnexDispatcherParityHost(makeDeps());
    expect((await host.readAgentCardForRemote('../bad', () => true)).status).toBe(400);
    expect((await host.readAgentCardForRemote('__proto__', () => true)).status).toBe(400);
    expect((await host.saveAgentCardForRemote('constructor', { owns: 'x' }, () => true)).status).toBe(400);

    const readRes = await host.readAgentCardForRemote('durable-1', () => true);
    expect(readRes.status).toBe(200);
    expect(JSON.stringify(readRes.body)).not.toContain('ghp_1234567890abcdefghij123456');

    const missing = await host.readAgentCardForRemote('missing-1', () => true);
    expect(missing).toEqual({ status: 200, body: { agentId: 'missing-1', view: null } });
  });

  it('validates card edit body, maps refusals, and returns 409 committed on post-commit revocation', async () => {
    const deps = makeDeps();
    const host = createAnnexDispatcherParityHost(deps);

    expect((await host.saveAgentCardForRemote('durable-1', null, () => true)).status).toBe(400);
    expect((await host.saveAgentCardForRemote('durable-1', { unknown: '1' }, () => true)).status).toBe(400);
    expect((await host.saveAgentCardForRemote('durable-1', { owns: 123 }, () => true)).status).toBe(400);

    // Revoked before write -> never calls saveAgentCardEdit
    expect((await host.saveAgentCardForRemote('durable-1', { owns: 'web/' }, () => false)).status).toBe(403);
    expect(deps.saveAgentCardEdit).not.toHaveBeenCalled();

    // Refuses saving the redaction placeholder so read-then-save cannot overwrite a real secret (including past 600 chars before cleanCardEdit slices)
    expect(await host.saveAgentCardForRemote('durable-1', { contactWhen: 'Ask <redacted> team' }, () => true)).toEqual({
      status: 400,
      body: { error: 'card_contains_redacted_placeholder' },
    });
    expect(await host.saveAgentCardForRemote('durable-1', { owns: `${'x'.repeat(605)}<redacted>` }, () => true)).toEqual({
      status: 400,
      body: { error: 'card_contains_redacted_placeholder' },
    });
    expect(deps.saveAgentCardEdit).not.toHaveBeenCalled();

    // Unavailable source -> 409
    vi.mocked(deps.saveAgentCardEdit).mockRejectedValueOnce(new Error(AGENT_CARDS_UNAVAILABLE));
    expect(await host.saveAgentCardForRemote('durable-1', { owns: 'web/' }, () => true)).toEqual({
      status: 409,
      body: { error: 'agent_cards_unavailable' },
    });

    // Post-commit revocation -> 409 committed
    let allowed = true;
    vi.mocked(deps.saveAgentCardEdit).mockImplementationOnce(async (_id, fields) => {
      allowed = false;
      return { state: 'ready', card: fields };
    });
    const postRevoke = await host.saveAgentCardForRemote('durable-1', { owns: 'web/' }, () => allowed);
    expect(postRevoke).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });
  });

  it('redacts secrets in teaching and checks authorization after await', async () => {
    let allowed = true;
    const deps = makeDeps({
      readDispatcherTeaching: vi.fn(async () => ({
        agents: [{ id: 'durable-1', name: 'Scout', running: true, purpose: 'Secret sk-secret1234567890123456' }],
      })),
    });
    const host = createAnnexDispatcherParityHost(deps);
    const ok = await host.readTeachingForRemote(() => allowed);
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain('sk-secret1234567890123456');

    vi.mocked(deps.readDispatcherTeaching).mockImplementationOnce(async () => {
      allowed = false;
      return { agents: [] };
    });
    expect((await host.readTeachingForRemote(() => allowed)).status).toBe(403);
  });

  it('truncates oversized connectable-agents and teaching lists with truncated=true under the 512 KiB limit', async () => {
    const manyConnectable = Array.from({ length: 520 }, (_, idx) => ({
      projectId: 'p1',
      projectPath: '/host/p1',
      projectName: 'Repo',
      agentId: `durable-${idx}`,
      name: `Agent ${idx}`,
      connected: true,
      purpose: 'P'.repeat(400),
    }));
    const manyTeaching = Array.from({ length: 520 }, (_, idx) => ({
      id: `durable-${idx}`,
      name: `Agent ${idx}`,
      running: false,
      purpose: 'T'.repeat(400),
    }));
    const host = createAnnexDispatcherParityHost(makeDeps({
      listConnectableAgents: vi.fn(async () => manyConnectable),
      readDispatcherTeaching: vi.fn(async () => ({ agents: manyTeaching })),
    }));

    const connRes = await host.listConnectableAgentsForRemote(() => true);
    expect(connRes.status).toBe(200);
    expect((connRes.body as { truncated?: boolean; agents: unknown[] }).truncated).toBe(true);
    expect((connRes.body as { agents: unknown[] }).agents.length).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(JSON.stringify(connRes.body), 'utf8')).toBeLessThan(512 * 1024);

    const teachRes = await host.readTeachingForRemote(() => true);
    expect(teachRes.status).toBe(200);
    expect((teachRes.body as { truncated?: boolean; teaching: { agents: unknown[] } }).truncated).toBe(true);
    expect((teachRes.body as { teaching: { agents: unknown[] } }).teaching.agents.length).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(JSON.stringify(teachRes.body), 'utf8')).toBeLessThan(512 * 1024);
  });
});

describe('annex-dispatcher-parity client (Slice 1)', () => {
  const okTransport = (payload: unknown): DispatcherParityTransport => vi.fn(async () => ({
    status: 200,
    body: Buffer.from(JSON.stringify(payload), 'utf8'),
  }));

  it('calls the expected paths and validates responses', async () => {
    const calls: string[] = [];
    const transport: DispatcherParityTransport = async (_machine, req) => {
      calls.push(`${req.method} ${req.path}`);
      if (req.path === '/api/v1/dispatcher/connectable-agents') {
        return { status: 200, body: Buffer.from(JSON.stringify({ agents: [{ projectId: 'p1', projectName: 'P', agentId: 'a1', name: 'A', connected: true }] })) };
      }
      if (req.method === 'GET' && req.path === '/api/v1/dispatcher/agent-cards/a1') {
        return { status: 200, body: Buffer.from(JSON.stringify({ agentId: 'a1', view: { state: 'ready', card: { owns: 'api/' } } })) };
      }
      if (req.method === 'PATCH' && req.path === '/api/v1/dispatcher/agent-cards/a1') {
        return { status: 200, body: Buffer.from(JSON.stringify({ agentId: 'a1', view: { state: 'ready', card: { owns: 'web/' } } })) };
      }
      if (req.path === '/api/v1/dispatcher/teaching') {
        return { status: 200, body: Buffer.from(JSON.stringify({ teaching: { agents: [{ id: 'a1', name: 'A', running: false }] } })) };
      }
      return { status: 404, body: Buffer.from('{}') };
    };

    expect(await listRemoteConnectableAgents(transport, 'fp-1')).toHaveLength(1);
    expect(await readRemoteAgentCard(transport, 'fp-1', 'a1')).toEqual({ state: 'ready', card: { owns: 'api/' } });
    expect(await saveRemoteAgentCard(transport, 'fp-1', 'a1', { owns: 'web/' })).toEqual({ state: 'ready', card: { owns: 'web/' } });
    expect(await readRemoteDispatcherTeaching(transport, 'fp-1')).toEqual({ agents: [{ id: 'a1', name: 'A', running: false }] });
    expect(calls).toEqual([
      'GET /api/v1/dispatcher/connectable-agents',
      'GET /api/v1/dispatcher/agent-cards/a1',
      'PATCH /api/v1/dispatcher/agent-cards/a1',
      'GET /api/v1/dispatcher/teaching',
    ]);
  });

  it('rejects bad IDs, bad host responses, and propagates 409 committed without echoing raw refusals', async () => {
    const spy = vi.fn();
    await expect(readRemoteAgentCard(spy, 'fp-1', '../bad')).rejects.toThrow('Invalid remote agent');
    await expect(saveRemoteAgentCard(spy, 'fp-1', '__proto__', { owns: 'x' })).rejects.toThrow('Invalid remote agent');
    expect(spy).not.toHaveBeenCalled();

    // Rejects response containing raw projectPath
    await expect(listRemoteConnectableAgents(okTransport({
      agents: [{ projectId: 'p1', projectPath: '/leak', projectName: 'P', agentId: 'a1', name: 'A', connected: true }],
    }), 'fp-1')).rejects.toThrow('Invalid connectable agents');

    // Rejects mismatched agentId
    await expect(readRemoteAgentCard(okTransport({ agentId: 'other', view: null }), 'fp-1', 'a1')).rejects.toThrow('Invalid agent card');

    // Surfaces committed revocation code and maps card_contains_redacted_placeholder to a readable message
    const committedTransport: DispatcherParityTransport = async () => ({
      status: 409,
      body: Buffer.from(JSON.stringify({ error: 'dispatcher_parity_committed_connection_changed', committed: true })),
    });
    await expect(saveRemoteAgentCard(committedTransport, 'fp-1', 'a1', { owns: 'x' }))
      .rejects.toThrow('dispatcher_parity_committed_connection_changed');

    const redactedTransport: DispatcherParityTransport = async () => ({
      status: 400,
      body: Buffer.from(JSON.stringify({ error: 'card_contains_redacted_placeholder' })),
    });
    await expect(saveRemoteAgentCard(redactedTransport, 'fp-1', 'a1', { owns: 'x' }))
      .rejects.toThrow('Cannot save an agent card containing a redacted secret placeholder.');
  });
});

describe('annex-dispatcher-parity host & client (Slice 2: first-run setup)', () => {
  const validComplete = {
    name: 'Helper',
    color: 'indigo',
    provider: 'claude-code',
    behavior: 'standard' as const,
    personality: { preset: 'concise' as const, text: 'Keep it brief.' },
  };
  const validTry = {
    name: 'Helper',
    provider: 'claude-code',
    behavior: 'standard' as const,
    personality: { preset: 'concise' as const, text: 'Keep it brief.' },
  };

  it('validates inputs, strips host paths, redacts secrets and checks mid-request revocation', async () => {
    const deps = makeDeps();
    const host = createAnnexDispatcherParityHost(deps);

    expect((await host.checkBehaviorForRemote('../bad', 'standard', () => true)).status).toBe(400);
    expect((await host.checkBehaviorForRemote('claude-code', 'bogus', () => true)).status).toBe(400);
    expect(await host.checkBehaviorForRemote('claude-code', 'standard', () => true)).toEqual({
      status: 200,
      body: { provider: 'claude-code', level: 'standard', auto: { ready: true } },
    });

    expect((await host.setSetupStatusForRemote({ status: 'pending' }, () => true)).status).toBe(400);
    expect((await host.setSetupStatusForRemote({ status: 'done', extra: true }, () => true)).status).toBe(400);
    const statusOk = await host.setSetupStatusForRemote({ status: 'later' }, () => true);
    expect(statusOk.status).toBe(200);
    expect(JSON.stringify(statusOk.body)).not.toContain('/host/secret/');

    // Revoked before complete-setup -> never executes
    expect((await host.completeSetupForRemote(validComplete, () => false)).status).toBe(403);
    expect(deps.completeDispatcherSetup).not.toHaveBeenCalled();

    // Revoked during queue wait before writes (1st assertCurrent call) -> 403, no writes
    let allowed = true;
    vi.mocked(deps.completeDispatcherSetup).mockImplementationOnce(async (_input, options) => {
      allowed = false;
      options?.assertCurrent?.();
      return SAMPLE_DISPATCHER_STATE;
    });
    expect(await host.completeSetupForRemote(validComplete, () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    // Ordinary error combined with !authorized() AFTER assertCurrent passed (writes started) -> 409 committed
    allowed = true;
    vi.mocked(deps.completeDispatcherSetup).mockImplementationOnce(async (_input, options) => {
      options?.assertCurrent?.();
      allowed = false;
      throw new Error('disk flush failed');
    });
    expect(await host.completeSetupForRemote(validComplete, () => allowed)).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });

    // Post-commit revocation on complete-setup -> 409 committed
    allowed = true;
    vi.mocked(deps.completeDispatcherSetup).mockImplementationOnce(async (_input, options) => {
      options?.assertCurrent?.();
      allowed = false;
      return SAMPLE_DISPATCHER_STATE;
    });
    expect(await host.completeSetupForRemote(validComplete, () => allowed)).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });

    // Try personality: revoked before run -> 403 and never invokes tryDispatcherPersonality
    expect((await host.tryPersonalityForRemote(validTry, 'peer-a', () => false)).status).toBe(403);
    expect(deps.tryDispatcherPersonality).not.toHaveBeenCalled();

    // Try personality redacts secrets and checks post-await revocation
    const tryOk = await host.tryPersonalityForRemote(validTry, 'peer-a', () => true);
    expect(tryOk.status).toBe(200);
    expect(JSON.stringify(tryOk.body)).not.toContain('sk-secret1234567890123456');

    allowed = true;
    vi.mocked(deps.tryDispatcherPersonality).mockImplementationOnce(async () => {
      allowed = false;
      return { ok: true, text: 'late secret' };
    });
    expect((await host.tryPersonalityForRemote(validTry, 'peer-a', () => allowed)).status).toBe(403);

    // Try personality concurrency: 1 run at a time per peer -> 429 try_in_progress
    let finishFirstTry!: (result: { ok: true; text: string }) => void;
    vi.mocked(deps.tryDispatcherPersonality).mockImplementationOnce(() => new Promise((resolve) => {
      finishFirstTry = resolve;
    }));
    const inFlight = host.tryPersonalityForRemote(validTry, 'peer-a', () => true);
    expect(await host.tryPersonalityForRemote(validTry, 'peer-a', () => true)).toEqual({
      status: 429,
      body: { error: 'try_in_progress' },
    });
    // Another peer can run concurrently
    expect((await host.tryPersonalityForRemote(validTry, 'peer-b', () => true)).status).toBe(200);
    finishFirstTry({ ok: true, text: 'done' });
    expect((await inFlight).status).toBe(200);
    // Slot released after completion
    expect((await host.tryPersonalityForRemote(validTry, 'peer-a', () => true)).status).toBe(200);
  });

  it('client validates arguments, uses 70s timeout for try-personality, and rejects leaked host paths', async () => {
    const host = createAnnexDispatcherParityHost(makeDeps());
    const requests: Array<{ method: string; path: string; timeoutMs: number }> = [];
    const transport: DispatcherParityTransport = async (_machine, req) => {
      requests.push({ method: req.method, path: req.path, timeoutMs: req.timeoutMs });
      if (req.path.startsWith('/api/v1/dispatcher/setup/check-behavior')) {
        const res = await host.checkBehaviorForRemote('claude-code', 'standard', () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.path === '/api/v1/dispatcher/setup/status') {
        const res = await host.setSetupStatusForRemote(JSON.parse(req.body ?? '{}'), () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.path === '/api/v1/dispatcher/setup/complete') {
        const res = await host.completeSetupForRemote(JSON.parse(req.body ?? '{}'), () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.path === '/api/v1/dispatcher/setup/try-personality') {
        const res = await host.tryPersonalityForRemote(JSON.parse(req.body ?? '{}'), 'peer-a', () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      return { status: 404, body: Buffer.from('{}') };
    };

    expect(await checkRemoteDispatcherBehavior(transport, 'fp-1', 'claude-code', 'standard')).toEqual({ ready: true });
    expect((await setRemoteDispatcherSetupStatus(transport, 'fp-1', 'later')).setup.status).toBe('later');
    expect((await completeRemoteDispatcherSetup(transport, 'fp-1', validComplete)).setup.status).toBe('done');
    expect((await tryRemoteDispatcherPersonality(transport, 'fp-1', validTry)).ok).toBe(true);
    expect(requests.at(-1)?.timeoutMs).toBeGreaterThanOrEqual(70_000);

    // Rejects a host response that leaks raw path fields
    const leakyTransport: DispatcherParityTransport = async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ state: SAMPLE_DISPATCHER_STATE })),
    });
    await expect(setRemoteDispatcherSetupStatus(leakyTransport, 'fp-1', 'done'))
      .rejects.toThrow('Invalid Dispatcher setup state');
  });
});

describe('annex-dispatcher-parity host & client (Slice 3: network lead and follower)', () => {
  it('validates lead inputs, enforces following precondition, redacts secrets and checks revocation', async () => {
    const deps = makeDeps();
    const host = createAnnexDispatcherParityHost(deps);

    const readOk = await host.readLeadForRemote(() => true);
    expect(readOk.status).toBe(200);
    expect(JSON.stringify(readOk.body)).not.toContain('sk-secret1234567890123456');

    expect((await host.setLeadForRemote({ machine: 'a@b' }, () => true)).status).toBe(400);
    expect((await host.setLeadForRemote({ machine: '' }, () => true)).status).toBe(400);
    expect((await host.setLeadForRemote({ machine: 'fp-lead' }, () => false)).status).toBe(403);
    expect(deps.chooseLead).not.toHaveBeenCalled();

    // Post-commit revocation on set-lead -> 409 committed
    let allowed = true;
    vi.mocked(deps.chooseLead).mockImplementationOnce(async () => {
      allowed = false;
      return { v: 1, lead: null, rev: 3, changedAt: '2026-12-06T00:00:00.000Z', by: 'fp-self' };
    });
    expect(await host.setLeadForRemote({ machine: null }, () => allowed)).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });

    // Take-back: pre-write revocation -> 403, never called; post-commit revocation -> 409 committed
    expect((await host.takeBackFromLeadForRemote({}, () => false)).status).toBe(403);
    expect(deps.takeBackFromLead).not.toHaveBeenCalled();
    allowed = true;
    vi.mocked(deps.takeBackFromLead).mockImplementationOnce(async () => { allowed = false; });
    expect(await host.takeBackFromLeadForRemote({}, () => allowed)).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });

    // Follow-again: pre-write revocation -> 403, never called; post-commit revocation -> 409 committed
    expect((await host.followLeadAgainForRemote({}, () => false)).status).toBe(403);
    expect(deps.followLeadAgain).not.toHaveBeenCalled();
    allowed = true;
    vi.mocked(deps.followLeadAgain).mockImplementationOnce(async () => { allowed = false; });
    expect(await host.followLeadAgainForRemote({}, () => allowed)).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });

    // Queue requires following
    const baseLead = await deps.getLeadState();
    vi.mocked(deps.getLeadState).mockReturnValueOnce({ ...baseLead, following: false });
    expect((await host.queueForLeadForRemote({ text: 'hello' }, () => true)).status).toBe(409);
    expect(deps.queueForLead).not.toHaveBeenCalled();

    // Post-commit revocation on queue -> 409 committed
    allowed = true;
    vi.mocked(deps.queueForLead).mockImplementationOnce(async () => {
      allowed = false;
      return { id: 'msg-2' };
    });
    expect(await host.queueForLeadForRemote({ text: 'hello' }, () => allowed)).toEqual({
      status: 409,
      body: { error: 'dispatcher_parity_committed_connection_changed', committed: true },
    });
  });

  it('bounds GET /dispatcher/lead held messages under the 512 KiB client limit with truncated=true for 20 max CJK messages', async () => {
    const hugeHeld = Array.from({ length: 20 }, (_, idx) => ({
      id: `h-${idx}`,
      machine: 'fp-old',
      text: '漢'.repeat(32_000),
      queuedAt: '2026-12-06T00:00:00.000Z',
    }));
    const host = createAnnexDispatcherParityHost(makeDeps({
      leadOutboxState: vi.fn(() => ({
        waiting: 0,
        oldestAt: null,
        expired: 0,
        failed: null,
        held: hugeHeld,
      })),
    }));

    const reply = await host.readLeadForRemote(() => true);
    expect(reply.status).toBe(200);
    const body = reply.body as { truncated?: boolean; lead: { outbox: { held?: unknown[] } } };
    expect(body.truncated).toBe(true);
    expect(body.lead.outbox.held!.length).toBeGreaterThan(0);
    expect(body.lead.outbox.held!.length).toBeLessThan(20);
    const wire = Buffer.from(JSON.stringify(reply.body), 'utf8');
    expect(wire.byteLength).toBeLessThan(512 * 1024);

    // Client validates and accepts the bounded response cleanly
    const lead = await readRemoteDispatcherLead(async () => ({ status: 200, body: wire }), 'fp-1');
    expect(lead.outbox.held?.length).toBe(body.lead.outbox.held!.length);
  });

  it('client calls all 5 lead routes and validates inputs', async () => {
    const host = createAnnexDispatcherParityHost(makeDeps());
    const calls: string[] = [];
    const transport: DispatcherParityTransport = async (_machine, req) => {
      calls.push(`${req.method} ${req.path}`);
      if (req.method === 'GET' && req.path === '/api/v1/dispatcher/lead') {
        const res = await host.readLeadForRemote(() => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.method === 'POST' && req.path === '/api/v1/dispatcher/lead') {
        const res = await host.setLeadForRemote(JSON.parse(req.body ?? '{}'), () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.path === '/api/v1/dispatcher/lead/take-back') {
        const res = await host.takeBackFromLeadForRemote(JSON.parse(req.body ?? '{}'), () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.path === '/api/v1/dispatcher/lead/follow-again') {
        const res = await host.followLeadAgainForRemote(JSON.parse(req.body ?? '{}'), () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      if (req.path === '/api/v1/dispatcher/lead/outbox') {
        const res = await host.queueForLeadForRemote(JSON.parse(req.body ?? '{}'), () => true);
        return { status: res.status, body: Buffer.from(JSON.stringify(res.body)) };
      }
      return { status: 404, body: Buffer.from('{}') };
    };

    expect((await readRemoteDispatcherLead(transport, 'fp-1')).role).toBe('follower');
    expect((await setRemoteDispatcherLead(transport, 'fp-1', 'fp-lead')).role).toBe('follower');
    expect((await takeBackRemoteDispatcherFromLead(transport, 'fp-1')).role).toBe('follower');
    expect((await followRemoteDispatcherLeadAgain(transport, 'fp-1')).role).toBe('follower');
    expect(await queueRemoteMessageForLead(transport, 'fp-1', 'hello')).toEqual({ id: 'msg-1' });
    expect(calls).toEqual([
      'GET /api/v1/dispatcher/lead',
      'POST /api/v1/dispatcher/lead',
      'POST /api/v1/dispatcher/lead/take-back',
      'POST /api/v1/dispatcher/lead/follow-again',
      'POST /api/v1/dispatcher/lead/outbox',
    ]);

    await expect(setRemoteDispatcherLead(transport, 'fp-1', 'bad@id')).rejects.toThrow('Invalid lead machine');
    await expect(queueRemoteMessageForLead(transport, 'fp-1', '   ')).rejects.toThrow('Invalid message text');
  });
});
