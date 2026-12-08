import { describe, expect, it, vi } from 'vitest';
import type { GrantRequest } from '../../shared/grant-requests';
import { createGrantAttentionNotifier } from './grant-attention';

const request: GrantRequest = {
  requestId: 'approval-1', kind: 'call', agentId: 'agent', agentName: 'Builder',
  projectPath: '/project', actions: ['browser.act'], where: 'browser', toolName: 'browser.evaluate',
  createdAt: '2026-11-30T00:00:00Z', expiresAt: '2026-11-30T00:01:00Z',
};
describe('new Needs you attention', () => {
  it('uses the current authoritative name after a rename, preserving approval identity', async () => {
    const send = vi.fn();
    let name = 'First name';
    const notify = createGrantAttentionNotifier(send, async () => name);
    await notify({ kind: 'added', request: { ...request, agentName: 'durable_stale' } });
    name = 'Renamed builder';
    await notify({ kind: 'added', request: { ...request, requestId: 'approval-2' } });
    expect(send.mock.calls.map(([id, payload]) => [id, payload.requestId, payload.title])).toEqual([
      ['agent', 'approval-1', 'First name needs you'],
      ['agent', 'approval-2', 'Renamed builder needs you'],
    ]);
  });

  it.each([undefined, '', '  ', new Error('unavailable')])('uses a neutral fallback for a missing record (%s)', async (value) => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => { if (value instanceof Error) throw value; return value; });
    await notify({ kind: 'added', request: { ...request, agentName: 'durable_missing' } });
    expect(send).toHaveBeenCalledWith('agent', expect.objectContaining({ requestId: 'approval-1', title: 'Unknown agent needs you' }));
  });

  it('keeps same-named agents on two originating hosts separate', async () => {
    const sends = [vi.fn(), vi.fn()];
    for (const [index, send] of sends.entries()) {
      // Each host resolves from its own authoritative records before forwarding attention.
      const notify = createGrantAttentionNotifier(send, async () => 'Builder');
      await notify({ kind: 'added', request: { ...request, agentId: `host-agent-${index}`, requestId: `host-request-${index}` } });
      expect(send).toHaveBeenCalledWith(`host-agent-${index}`, expect.objectContaining({ requestId: `host-request-${index}`, title: 'Builder needs you' }));
    }
  });

  it.each(['call', 'grant'] as const)('emits presentation for any %s request without forwarding review contents', async (kind) => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => 'Builder');
    await notify({ kind: 'added', request: { ...request, kind, argumentsText: 'PRIVATE EXPRESSION', details: 'PRIVATE REVIEW' } });
    expect(send).toHaveBeenCalledWith('agent', {
      requestId: 'approval-1', title: 'Builder needs you',
      message: 'Open Needs you to review this approval request and choose an answer.',
    });
    expect(JSON.stringify(send.mock.calls)).not.toContain('PRIVATE');
  });
  it('never repeats a request id, including restored requests, and never alerts on resolution', async () => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => 'Builder');
    await notify({ kind: 'added', request });
    await notify({ kind: 'added', request: { ...request } });
    await notify({ kind: 'closed', requestIds: [request.requestId], reason: 'answered', allowed: true });
    await notify({ kind: 'added', request });
    expect(send).toHaveBeenCalledTimes(1);
    await notify({ kind: 'added', request: { ...request, requestId: 'approval-2' } });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
