import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ post: vi.fn(), command: vi.fn() }));
vi.mock('./annex-client', () => ({ postToMachine: h.post, sendChatCommand: h.command }));
import { parseRemoteManagedAddress, remoteManaged, remoteManagedStatusBatch } from './remote-managed';
beforeEach(() => vi.resetAllMocks());
describe('remote managed routing', () => {
  it('never routes local ids or accepts malformed remote addresses', async () => {
    expect(await remoteManaged('local', 'status')).toBeNull();
    await expect(remoteManaged('remote||host', 'restart')).rejects.toThrow('Invalid remote');
    expect(h.post).not.toHaveBeenCalled();
    expect(h.command).not.toHaveBeenCalled();
  });
  it('derives status from the addressed host and returns its managed result', async () => {
    h.post.mockResolvedValue({ status: 200, body: { ok: true, value: { managed: true } } });
    expect(await remoteManaged('remote||host||agent', 'status')).toEqual({ ok: true, value: { managed: true } });
    expect(h.post).toHaveBeenCalledWith('host', '/api/v1/agents/agent/managed', { operation: 'status' });
  });
  it('preserves fresh/turn-end intent and requires a completed host receipt', async () => {
    h.command.mockResolvedValue({ status: 'completed', result: { resumed: true } });
    expect(await remoteManaged('remote||host||agent', 'restart', { whenTurnEnds: true })).toEqual({ ok: true, value: { resumed: true } });
    expect(h.command).toHaveBeenCalledWith('host', { type: 'agent.restart', agentId: 'agent', whenTurnEnds: true });
    h.command.mockResolvedValue({ status: 'failed', error: { message: 'Original runtime replaced' } });
    await expect(remoteManaged('remote||host||agent', 'restart')).rejects.toThrow('Original runtime replaced');
    h.command.mockResolvedValue({ status: 'pending' });
    await expect(remoteManaged('remote||host||agent', 'restart')).rejects.toThrow('did not confirm');
  });
});


it('uses the existing selected-host managed transport for read-only restart inspection', async () => {
  h.post.mockResolvedValue({ status: 200, body: { ok: true, value: { version: 1, observation: 'current' } } });
  expect(await remoteManaged('remote||host||agent', 'restart-status')).toEqual({ ok: true, value: { version: 1, observation: 'current' } });
  expect(h.post).toHaveBeenCalledWith('host', '/api/v1/agents/agent/managed', { operation: 'restart-status' });
  expect(h.command).not.toHaveBeenCalled();
});

describe('one status request for a paired computer\'s agents (#5545)', () => {
  const ROUTE = '/api/v1/agents/managed-status-batch';
  const UNCONFIRMED = 'The host did not confirm the managed operation. Check the agent before retrying.';
  const good = (id: string) => ({ ok: true, value: { id } });

  it('reads the computer and agent out of a remote id', () => {
    expect(parseRemoteManagedAddress('local')).toBeNull();
    expect(parseRemoteManagedAddress('remote||host||agent')).toEqual({ hostId: 'host', agentId: 'agent' });
    for (const id of ['remote||host', 'remote||||agent', 'remote||host||', 'remote||host||a||b']) {
      expect(() => parseRemoteManagedAddress(id), id).toThrow('Invalid remote agent address');
    }
  });

  it('sends nothing for no agents, and one agent through the single-agent route', async () => {
    expect(await remoteManagedStatusBatch('host', [])).toEqual([]);
    expect(h.post).not.toHaveBeenCalled();
    h.post.mockResolvedValueOnce({ status: 200, body: good('a') });
    expect(await remoteManagedStatusBatch('host', ['a'])).toEqual([good('a')]);
    expect(h.post.mock.calls).toEqual([['host', '/api/v1/agents/a/managed', { operation: 'status' }]]);
    h.post.mockRejectedValueOnce(new Error('offline'));
    expect(await remoteManagedStatusBatch('host', ['a'])).toEqual([{ ok: false, code: 'failed', message: 'offline' }]);
  });

  it('sends N agents in one request and keeps each answer, one failure included', async () => {
    const results = [good('a'), { ok: false, code: 'failed', message: 'Agent no longer exists.' }, good('c')];
    h.post.mockResolvedValue({ status: 200, body: { ok: true, results } });
    expect(await remoteManagedStatusBatch('host', ['a', 'b', 'c'])).toEqual(results);
    expect(h.post.mock.calls).toEqual([['host', ROUTE, { agentIds: ['a', 'b', 'c'] }]]);
  });

  it.each([404, 405, 501])('asks for each agent alone when the computer answers the batch with %i', async (code) => {
    h.post.mockImplementation(async (_host: string, route: string) => {
      if (route === ROUTE) return { status: code, body: { error: 'not_found' } };
      if (route.includes('/bad/')) throw new Error('timed out');
      return { status: 200, body: good(route) };
    });
    expect(await remoteManagedStatusBatch('host', ['a', 'bad', 'c/d'])).toEqual([
      good('/api/v1/agents/a/managed'), { ok: false, code: 'failed', message: 'timed out' }, good('/api/v1/agents/c%2Fd/managed'),
    ]);
    expect(h.post).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['too few answers', 200, { ok: true, results: [good('a')] }, UNCONFIRMED],
    ['an answer of another shape', 200, { ok: true, results: [good('a'), null] }, UNCONFIRMED],
    ['no answers', 200, { ok: true }, UNCONFIRMED],
    ['a body that is not JSON', 200, 'nonsense', UNCONFIRMED],
    ['a server error', 500, { error: 'internal_error' }, UNCONFIRMED],
    ['a refusal', 200, { ok: false, code: 'failed', message: 'Authorization changed.' }, 'Authorization changed.'],
  ])('throws on %s, without asking again', async (_name, code, body, message) => {
    h.post.mockResolvedValue({ status: code, body });
    await expect(remoteManagedStatusBatch('host', ['a', 'b'])).rejects.toThrow(message);
    expect(h.post).toHaveBeenCalledTimes(1);
  });
});
