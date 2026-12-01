import { describe, expect, it, vi } from 'vitest';
import type { GrantRequest } from '../../shared/grant-requests';
import { createGrantAttentionNotifier } from './grant-attention';

const request: GrantRequest = {
  requestId: 'approval-1', kind: 'call', agentId: 'agent', agentName: 'Builder',
  projectPath: '/project', actions: ['browser.act'], where: 'browser', toolName: 'browser.evaluate',
  createdAt: '2026-11-30T00:00:00Z', expiresAt: '2026-11-30T00:01:00Z',
};
describe('new Needs you attention', () => {
  it.each(['call', 'grant'] as const)('emits presentation for any %s request without forwarding review contents', (kind) => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send);
    notify({ kind: 'added', request: { ...request, kind, argumentsText: 'PRIVATE EXPRESSION', details: 'PRIVATE REVIEW' } });
    expect(send).toHaveBeenCalledWith('agent', {
      requestId: 'approval-1', title: 'Builder needs you',
      message: 'Open Needs you to review this approval request and choose an answer.',
    });
    expect(JSON.stringify(send.mock.calls)).not.toContain('PRIVATE');
  });
  it('never repeats a request id, including restored requests, and never alerts on resolution', () => {
    const send = vi.fn();
    const notify = createGrantAttentionNotifier(send);
    notify({ kind: 'added', request });
    notify({ kind: 'added', request: { ...request } });
    notify({ kind: 'closed', requestIds: [request.requestId], reason: 'answered', allowed: true });
    notify({ kind: 'added', request });
    expect(send).toHaveBeenCalledTimes(1);
    notify({ kind: 'added', request: { ...request, requestId: 'approval-2' } });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
