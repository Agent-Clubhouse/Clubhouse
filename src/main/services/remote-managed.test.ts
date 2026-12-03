import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ post: vi.fn(), command: vi.fn() }));
vi.mock('./annex-client', () => ({ postToMachine: h.post, sendChatCommand: h.command }));
import { remoteManaged } from './remote-managed';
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
