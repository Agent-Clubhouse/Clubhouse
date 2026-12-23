import { describe, expect, it, vi } from 'vitest';
import { DISPATCHER_OFF } from '../../shared/dispatcher-types';
import { createAnnexDispatcherParityHost, type AnnexDispatcherParityHostDeps } from './annex-dispatcher-parity';
import {
  checkRemoteDispatcherBehavior,
  completeRemoteDispatcherSetup,
  listRemoteConnectableAgents,
  readRemoteAgentCard,
  readRemoteDispatcherTeaching,
  saveRemoteAgentCard,
  setRemoteDispatcherSetupStatus,
  tryRemoteDispatcherPersonality,
  type DispatcherParityTransport,
} from './annex-dispatcher-parity-client';
import { AGENT_CARDS_UNAVAILABLE } from './dispatcher/dispatcher-agent-card-source';
import { isRemoteDispatcherLeadResponse } from '../../shared/remote-dispatcher-parity';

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

describe('annex-dispatcher-parity host: retired Lead routes (#5646)', () => {
  const PEER = {
    available: false, canChoose: false, role: 'peer', lead: null, choices: [], confirmedBy: [], waitingOn: [],
    clearedFor: null, changedByName: null, changedAt: null, following: false, tookBack: false, leadLastSeen: null,
    outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null }, localNews: { count: 0, needsUser: false },
  };

  it('answers every Lead route as a computer with no lead, in a shape older readers accept', async () => {
    const host = createAnnexDispatcherParityHost(makeDeps());
    const read = await host.readLeadForRemote(() => true);
    expect(read).toEqual({ status: 200, body: { lead: PEER } });
    expect(isRemoteDispatcherLeadResponse(read.body)).toBe(true);
    // Clearing is already so; choosing a lead is refused with the code older builds use.
    expect(await host.setLeadForRemote({ machine: null }, () => true)).toEqual({ status: 200, body: { lead: PEER } });
    expect(await host.setLeadForRemote({ machine: 'fp-lead' }, () => true)).toMatchObject({ status: 409, body: { error: 'lead_choice_refused' } });
    expect(await host.takeBackFromLeadForRemote({}, () => true)).toMatchObject({ status: 409, body: { error: 'not_following_lead' } });
    expect(await host.followLeadAgainForRemote({}, () => true)).toEqual({ status: 200, body: { lead: PEER } });
    expect(await host.queueForLeadForRemote({ text: 'hello' }, () => true)).toMatchObject({ status: 409, body: { error: 'not_following_lead' } });
  });

  it('refuses queuing for a lead with 409 and no receipt, so the sender keeps its message (#5646)', async () => {
    const deps = makeDeps();
    const host = createAnnexDispatcherParityHost(deps);
    // Older senders keep the draft unless a 200 with a queued id comes back; this reply has neither and nothing is stored.
    const first = await host.queueForLeadForRemote({ text: 'Synthetic draft' }, () => true);
    expect(first.status).toBe(409);
    expect(first.body).not.toHaveProperty('id');
    expect(first.body).toMatchObject({ error: 'not_following_lead' });
    expect(JSON.stringify(first.body)).not.toContain('Synthetic draft');
    for (const dep of Object.values(deps)) if (vi.isMockFunction(dep)) expect(dep).not.toHaveBeenCalled();
    expect(await host.queueForLeadForRemote({ text: 'Synthetic draft' }, () => true)).toEqual(first);
  });

  it('keeps input checks and refuses after authorization drops', async () => {
    const host = createAnnexDispatcherParityHost(makeDeps());
    expect((await host.setLeadForRemote({ machine: 'a@b' }, () => true)).status).toBe(400);
    expect((await host.setLeadForRemote({ machine: '' }, () => true)).status).toBe(400);
    expect((await host.setLeadForRemote({}, () => true)).status).toBe(400);
    expect((await host.takeBackFromLeadForRemote({ x: 1 }, () => true)).status).toBe(400);
    expect((await host.queueForLeadForRemote({ text: 'x'.repeat(64_001) }, () => true)).status).toBe(400);
    for (const reply of [
      await host.readLeadForRemote(() => false),
      await host.setLeadForRemote({ machine: null }, () => false),
      await host.takeBackFromLeadForRemote({}, () => false),
      await host.followLeadAgainForRemote({}, () => false),
      await host.queueForLeadForRemote({ text: 'hello' }, () => false),
    ]) expect(reply.status).toBe(403);
  });
});

describe('annex-dispatcher-parity host: access that ends halfway', () => {
  type Host = ReturnType<typeof createAnnexDispatcherParityHost>;
  type Ask = (host: Host, authorized: () => boolean) => Promise<{ status: number; body: unknown }>;
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const COMMITTED = { status: 409, body: { error: 'dispatcher_parity_committed_connection_changed', committed: true } };
  const SETUP = { name: 'Helper', color: 'indigo', provider: 'claude-code', behavior: 'standard', personality: { preset: 'concise', text: 'Brief.' } };
  const { color: _color, ...TRY } = SETUP;
  const ROUTES: Array<[string, keyof AnnexDispatcherParityHostDeps, Ask, typeof REVOKED | typeof COMMITTED]> = [
    ['connectable agents', 'listConnectableAgents', (h, ok) => h.listConnectableAgentsForRemote(ok), REVOKED],
    ['a card', 'readAgentCardView', (h, ok) => h.readAgentCardForRemote('durable-1', ok), REVOKED],
    ['saving a card', 'saveAgentCardEdit', (h, ok) => h.saveAgentCardForRemote('durable-1', { owns: 'web/' }, ok), COMMITTED],
    ['teaching', 'readDispatcherTeaching', (h, ok) => h.readTeachingForRemote(ok), REVOKED],
    ['behavior', 'checkDispatcherBehavior', (h, ok) => h.checkBehaviorForRemote('claude-code', 'standard', ok), REVOKED],
    ['setup status', 'setDispatcherSetupStatus', (h, ok) => h.setSetupStatusForRemote({ status: 'later' }, ok), COMMITTED],
    ['setup', 'completeDispatcherSetup', (h, ok) => h.completeSetupForRemote(SETUP, ok), COMMITTED],
    ['a personality try', 'tryDispatcherPersonality', (h, ok) => h.tryPersonalityForRemote(TRY, 'peer', ok), REVOKED],
  ];

  it.each(ROUTES)('%s: asks nothing without access, and says so or that the change is made when it ends', async (_name, service, ask, afterwards) => {
    const unpaired = makeDeps();
    expect(await ask(createAnnexDispatcherParityHost(unpaired), () => false)).toEqual(REVOKED);
    expect(unpaired[service]).not.toHaveBeenCalled();

    let paired = true;
    const answers = makeDeps()[service] as (...args: unknown[]) => Promise<unknown>;
    const ending = makeDeps({ [service]: vi.fn((...args: unknown[]) => { paired = false; return answers(...args); }) });
    expect(await ask(createAnnexDispatcherParityHost(ending), () => paired)).toEqual(afterwards);

    paired = true;
    const failing = makeDeps({ [service]: vi.fn(async () => { paired = false; throw new Error('/private/path'); }) });
    expect(await ask(createAnnexDispatcherParityHost(failing), () => paired)).toEqual(REVOKED);
  });

  it('says setup is made when it fails after its first write, but not when it was stopped before one', async () => {
    let paired = true;
    const setup = (run: (assertCurrent: () => void) => void) => createAnnexDispatcherParityHost(makeDeps({
      completeDispatcherSetup: vi.fn(async (_input, options) => { run(options!.assertCurrent!); return SAMPLE_DISPATCHER_STATE; }),
    })).completeSetupForRemote(SETUP, () => paired);

    expect(await setup((assertCurrent) => { assertCurrent(); paired = false; throw new Error('disk full'); })).toEqual(COMMITTED);
    paired = true;
    expect(await setup((assertCurrent) => { paired = false; assertCurrent(); })).toEqual(REVOKED);
    paired = true;
    expect(await setup((assertCurrent) => { assertCurrent(); paired = false; assertCurrent(); })).toEqual(REVOKED);
    paired = true;
    expect(await setup((assertCurrent) => { assertCurrent(); throw new Error('token=sk-secret1234567890123456'); })).toEqual({
      status: 409, body: { error: 'setup_complete_refused', message: expect.not.stringContaining('sk-secret') },
    });
  });

  it('says what is wrong with a setup, and refuses a body it cannot read', async () => {
    const deps = makeDeps();
    const host = createAnnexDispatcherParityHost(deps);
    const ok = () => true;
    const unnamed = await host.completeSetupForRemote({ ...SETUP, name: '' }, ok);
    expect(unnamed).toEqual({ status: 400, body: { error: 'invalid_setup_input', message: expect.any(String) } });
    expect((unnamed.body as { message: string }).message).not.toBe('Invalid setup input.');
    expect(await host.completeSetupForRemote({ ...SETUP, provider: '../cli' }, ok)).toMatchObject({ status: 400, body: { error: 'invalid_setup_input' } });
    expect(await host.tryPersonalityForRemote({ ...TRY, provider: '../cli' }, 'peer', ok)).toMatchObject({ status: 400, body: { error: 'invalid_try_request' } });
    const unread = { status: 400, body: { error: 'invalid_body' } };
    for (const body of [{}, null, { status: 'done', more: 1 }]) expect(await host.setSetupStatusForRemote(body, ok)).toEqual(unread);
    expect(await host.setLeadForRemote({}, ok)).toEqual(unread);
    expect(await host.followLeadAgainForRemote({ machine: 'mac' }, ok)).toEqual(unread);
    for (const service of [deps.completeDispatcherSetup, deps.tryDispatcherPersonality, deps.setDispatcherSetupStatus]) expect(service).not.toHaveBeenCalled();
  });

  it('throws on a failure that says nothing', async () => {
    const silent = vi.fn(async () => { throw new Error(''); });
    await expect(createAnnexDispatcherParityHost(makeDeps({ completeDispatcherSetup: silent })).completeSetupForRemote(SETUP, () => true)).rejects.toThrow('');
    await expect(createAnnexDispatcherParityHost(makeDeps({ saveAgentCardEdit: silent })).saveAgentCardForRemote('durable-1', {}, () => true)).rejects.toThrow('');
  });

  it('runs one try per computer at a time, and frees its place also when the try fails', async () => {
    let finish!: (result: { ok: true; text: string }) => void;
    const deps = makeDeps({ tryDispatcherPersonality: vi.fn(() => new Promise<{ ok: true; text: string }>((resolve) => { finish = resolve; })) });
    const host = createAnnexDispatcherParityHost(deps);
    const first = host.tryPersonalityForRemote(TRY, 'a', () => true);
    expect(await host.tryPersonalityForRemote(TRY, 'a', () => true)).toEqual({ status: 429, body: { error: 'try_in_progress' } });
    const other = host.tryPersonalityForRemote(TRY, 'b', () => false);
    expect(await other).toEqual(REVOKED);
    finish({ ok: true, text: 'Hi' });
    expect((await first).status).toBe(200);
    vi.mocked(deps.tryDispatcherPersonality).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ ok: true, text: 'Hi' });
    await expect(host.tryPersonalityForRemote(TRY, 'a', () => true)).rejects.toThrow('timeout');
    expect((await host.tryPersonalityForRemote(TRY, 'a', () => true)).status).toBe(200);
  });
});
