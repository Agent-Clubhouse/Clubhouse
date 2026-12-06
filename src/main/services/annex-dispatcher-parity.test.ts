import { describe, expect, it, vi } from 'vitest';
import { createAnnexDispatcherParityHost, type AnnexDispatcherParityHostDeps } from './annex-dispatcher-parity';
import {
  listRemoteConnectableAgents,
  readRemoteAgentCard,
  readRemoteDispatcherTeaching,
  saveRemoteAgentCard,
  type DispatcherParityTransport,
} from './annex-dispatcher-parity-client';
import { AGENT_CARDS_UNAVAILABLE } from './dispatcher/dispatcher-agent-card-source';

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

    // Surfaces committed revocation code
    const committedTransport: DispatcherParityTransport = async () => ({
      status: 409,
      body: Buffer.from(JSON.stringify({ error: 'dispatcher_parity_committed_connection_changed', committed: true })),
    });
    await expect(saveRemoteAgentCard(committedTransport, 'fp-1', 'a1', { owns: 'x' }))
      .rejects.toThrow('dispatcher_parity_committed_connection_changed');
  });
});
