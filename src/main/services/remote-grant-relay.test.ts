import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGrantRelay, relayedGrantRequests } from './remote-grant-relay';
import { reviewApprovalView } from '../../shared/approval-routing';
import type { MobileGrantRequest } from '../../shared/mobile-control';

const row: MobileGrantRequest = {
  requestId: 'grant_same', kind: 'call', projectId: '__app__', agent: { agentId: '__app__', name: 'Clubhouse' },
  actions: ['agent.dispose'], actionLabels: ['Delete'], where: 'app', toolName: 'delete_agents', target: null,
  summary: 'Review deletion', detail: null, arguments: '{}', reason: null, allowEffect: 'One call',
  requestedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-02T00:00:00Z', answers: ['allow_once', 'decline'], deleteReview: { items: [] },
};
const source = (fingerprint = 'aa') => ({ fingerprint, alias: `Host ${fingerprint}`, state: 'connected', snapshot: { grantRequests: [row] } });

describe('one-hop phone approval relay', () => {
  it('separates hosts with identical ids, labels their origin, and drops offline/unpaired rows', () => {
    const rows = relayedGrantRequests([source(), source('bb'), { ...source('cc'), state: 'disconnected' }, { ...source('dd'), needsPairing: true }]);
    expect(rows).toHaveLength(2);
    expect(rows[0].requestId).not.toBe(rows[1].requestId);
    expect(rows[0].origin).toEqual({ machine: 'aa', name: 'Host aa', requestId: row.requestId });
    expect(rows[0].summary).toContain('Host aa');
    expect(relayedGrantRequests([{ ...source(), snapshot: { grantRequests: rows } }])).toEqual([]);
  });
  it('translates only the transport id after the relay validates the exact displayed review', async () => {
    const send = vi.fn(async () => {});
    const relay = createGrantRelay(() => [source()], send);
    const displayed = relay.list()[0];
    await relay.answer(displayed, { version: 1, epoch: 'epoch', commandId: 'click', type: 'grant.answer', requestId: displayed.requestId, answer: 'allow_once' });
    const expected = createHash('sha256').update(reviewApprovalView(row)!.canonical!).digest('hex');
    expect(send).toHaveBeenCalledWith('aa', row.requestId, 'allow_once', expected, undefined);
  });
});
