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
    const notify = createGrantAttentionNotifier(send, async () => name, () => undefined);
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
    const notify = createGrantAttentionNotifier(send, async () => { if (value instanceof Error) throw value; return value; }, () => undefined);
    await notify({ kind: 'added', request: { ...request, agentName: 'durable_missing' } });
    expect(send).toHaveBeenCalledWith('agent', expect.objectContaining({ requestId: 'approval-1', title: 'Unknown agent needs you' }));
  });

  it('keeps same-named agents on two originating hosts separate', async () => {
    const sends = [vi.fn(), vi.fn()];
    for (const [index, send] of sends.entries()) {
      // Each host resolves from its own authoritative records before forwarding attention.
      const notify = createGrantAttentionNotifier(send, async () => 'Builder', () => undefined);
      await notify({ kind: 'added', request: { ...request, agentId: `host-agent-${index}`, requestId: `host-request-${index}` } });
      expect(send).toHaveBeenCalledWith(`host-agent-${index}`, expect.objectContaining({ requestId: `host-request-${index}`, title: 'Builder needs you' }));
    }
  });

  it.each(['call', 'grant'] as const)('emits presentation for any %s request without forwarding review contents', async (kind) => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => 'Builder', () => undefined);
    await notify({ kind: 'added', request: { ...request, kind, argumentsText: 'PRIVATE EXPRESSION', details: 'PRIVATE REVIEW' } });
    expect(send).toHaveBeenCalledWith('agent', {
      requestId: 'approval-1', title: 'Builder needs you',
      message: 'Open Needs you to review this approval request and choose an answer.',
    });
    expect(JSON.stringify(send.mock.calls)).not.toContain('PRIVATE');
  });
  it('never repeats a request id, including restored requests, and never alerts on resolution', async () => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => 'Builder', () => undefined);
    await notify({ kind: 'added', request });
    await notify({ kind: 'added', request: { ...request } });
    await notify({ kind: 'closed', requestIds: [request.requestId], reason: 'answered', allowed: true });
    await notify({ kind: 'added', request });
    expect(send).toHaveBeenCalledTimes(1);
    await notify({ kind: 'added', request: { ...request, requestId: 'approval-2' } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(['Clubhouse', 'Project management'])('keeps the host-written label %s on a request no agent made', async (agentName) => {
    const send = vi.fn(), resolveName = vi.fn(async () => undefined);
    const notify = createGrantAttentionNotifier(send, resolveName, () => undefined);
    await notify({ kind: 'added', request: { ...request, agentId: '__app__', agentName, projectPath: '__app__' } });
    expect(send).toHaveBeenCalledWith('__app__', expect.objectContaining({ title: `${agentName} needs you` }));
    expect(resolveName).not.toHaveBeenCalled();
  });

  it('shows no other text a request on the app carries', async () => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => undefined, () => undefined);
    await notify({ kind: 'added', request: { ...request, agentId: '__app__', agentName: 'agent@ab:cd', projectPath: '__app__' } });
    expect(send).toHaveBeenCalledWith('__app__', expect.objectContaining({ title: 'Unknown agent needs you' }));
  });

  it.each([
    ['Studio', 'Another computer (Studio) needs you'],
    [undefined, 'Another computer needs you'],
    ['  ', 'Another computer needs you'],
  ])('names a caller on another computer (label %s), never the local recipient or its address', async (label, title) => {
    const send = vi.fn(), resolveName = vi.fn(async () => 'Local recipient'), computerName = vi.fn(() => label);
    const notify = createGrantAttentionNotifier(send, resolveName, computerName);
    await notify({ kind: 'added', request: { ...request, agentName: 'agent@ab:cd', remoteCaller: { machine: 'ab:cd' } } });
    expect(send).toHaveBeenCalledWith('agent', expect.objectContaining({ title }));
    expect(computerName).toHaveBeenCalledWith('ab:cd');
    expect(resolveName).not.toHaveBeenCalled();
  });

  it('names the asking computer on a create placed on a local agent', async () => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send, async () => 'Dispatcher', () => 'Studio');
    await notify({ kind: 'added', request: { ...request, remoteCreateReview: { machine: 'ab:cd', machineName: 'Studio', name: 'Group', scopeLabel: 'The whole app', membershipLabel: 'Nobody', excluded: [] } } });
    expect(send).toHaveBeenCalledWith('agent', expect.objectContaining({ title: 'Another computer (Studio) needs you' }));
  });
});
