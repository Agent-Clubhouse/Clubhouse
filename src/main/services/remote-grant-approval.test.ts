import { beforeEach, describe, expect, it, vi } from 'vitest';
const fx = vi.hoisted(() => ({ outcome: 'ask' as 'allow' | 'ask' | 'refuse' }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ decideGrant: () => fx.outcome === 'refuse' ? { outcome: 'refuse', reason: 'no_grant' } : { outcome: fx.outcome } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
import { authorizeRemoteGrant, type RemoteGrantInput } from './remote-grant-approval';
import { _resetGrantRequestsForTesting, listGrantRequests } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';

const machine = Array(16).fill('ab').join(':');
const input: RemoteGrantInput = { callerAddress: `agent@${machine}`, machine, recipient: { agentId: '__app__', projectPath: '__app__' }, action: 'group_project.admin', target: { kind: 'group_project', id: 'gp' }, toolName: 'group_project.update', args: { name: 'New name' }, details: 'Rename this group project.', assertAuthorized: () => {} };
beforeEach(() => { _resetGrantRequestsForTesting(); fx.outcome = 'ask'; });

describe('recipient-side ordinary Ask first', () => {
  it('returns pending immediately and permits only one exact retry after a human answer', async () => {
    const pending = await authorizeRemoteGrant(input);
    expect(pending.status).toBe('needs_approval');
    if (pending.status !== 'needs_approval') throw new Error('not pending');
    expect(await authorizeRemoteGrant(input)).toEqual(pending);
    expect(listGrantRequests()).toHaveLength(1);
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, true));
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId, args: { name: 'Changed' } })).toMatchObject({ status: 'refused', code: 'approval_changed' });
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toEqual({ status: 'allow' });
    expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_expired' });
  });
  it('keeps host Allow and refusal authoritative and rejects forged caller identity', async () => {
    fx.outcome = 'allow';
    expect(await authorizeRemoteGrant(input)).toEqual({ status: 'allow' });
    fx.outcome = 'refuse';
    expect(await authorizeRemoteGrant(input)).toMatchObject({ status: 'refused', code: 'grant_denied' });
    fx.outcome = 'allow';
    expect(await authorizeRemoteGrant({ ...input, machine: 'someone-else' })).toMatchObject({ status: 'refused', code: 'grant_denied' });
    expect(listGrantRequests()).toEqual([]);
  });
  it.each([false, true])('refuses a declined or expired request (expired=%s)', async (expired) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const pending = await authorizeRemoteGrant(input);
      if (pending.status !== 'needs_approval') throw new Error('not pending');
      if (expired) vi.setSystemTime(Date.now() + GRANT_REQUEST_TTL_MS + 1);
      else await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestId, false));
      expect(await authorizeRemoteGrant({ ...input, requestId: pending.requestId })).toMatchObject({ status: 'refused', code: 'approval_expired' });
    } finally { vi.useRealTimers(); }
  });
  it('rechecks host authorization and refuses an oversized review before recording', async () => {
    expect(await authorizeRemoteGrant({ ...input, details: 'x'.repeat(21_000) })).toMatchObject({ status: 'refused', code: 'review_unavailable' });
    const assertAuthorized = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('revoked'); });
    await expect(authorizeRemoteGrant({ ...input, assertAuthorized })).rejects.toThrow('revoked');
    expect(listGrantRequests()).toEqual([]);
  });
});

it('caps pending asks per remote caller while keeping the shared app placement', async () => {
  for (let n = 0; n < 3; n++) expect(await authorizeRemoteGrant({ ...input, args: { n } })).toMatchObject({ status: 'needs_approval' });
  expect(await authorizeRemoteGrant({ ...input, args: { n: 4 } })).toMatchObject({ status: 'refused', code: 'approval_unavailable' });
  const otherMachine = Array(16).fill('cd').join(':');
  expect(await authorizeRemoteGrant({ ...input, callerAddress: `other@${otherMachine}`, machine: otherMachine, args: { n: 4 } })).toMatchObject({ status: 'needs_approval' });
  expect(listGrantRequests()).toHaveLength(4);
  expect(listGrantRequests().every(request => request.agentId === '__app__')).toBe(true);
});

it.each([
  { kind: 'any' }, { kind: 'self' }, { kind: 'project', project: 'any' },
  { kind: 'agent' }, { kind: 'browser' }, { kind: 'group_project', role: 'member' }, { kind: 'group_project' }, { kind: 'action' }, { kind: 'project' },
] as const)('refuses an unresolved target %j before recording an ask', async target => {
  expect(await authorizeRemoteGrant({ ...input, target })).toMatchObject({ status: 'refused', code: 'review_unavailable' });
  expect(listGrantRequests()).toEqual([]);
});
