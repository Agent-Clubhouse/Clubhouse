import { beforeEach, expect, it, vi } from 'vitest';
const machine = Array(16).fill('ab').join(':');
const fx = vi.hoisted(() => ({ caller: undefined as { machineId: string; agentId: string } | undefined,
  mode: 'allow' as 'allow' | 'ask' | 'refuse', revision: 'original', policy: [] as string[],
  rows: { count: 1, actions: [{ id: 'allowed', name: 'PRIVATE-ROW' }], hiddenCount: 0 } }));
vi.mock('./annex-agent-calls', () => ({ currentRemoteCaller: () => fx.caller }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: () => fx.policy, decideGrant: vi.fn(() => ({ outcome: fx.mode })) }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'ef:'.repeat(15) + 'ef' }) }));
vi.mock('./remote-grant-approval', () => ({ authorizeRemoteGrant: vi.fn() }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => fx.revision }));
vi.mock('./clubhouse-mcp/tools/action-reader', () => ({ readActionCatalogForReader: vi.fn(() => structuredClone(fx.rows)) }));
import { readActionsForRemoteCaller } from './annex-actions-read';
import { readActionCatalogForReader } from './clubhouse-mcp/tools/action-reader';
import { decideGrant } from './clubhouse-mcp/grant-check';
beforeEach(() => { fx.caller = { agentId: 'reader', machineId: machine }; fx.mode = 'allow'; fx.revision = 'original'; fx.policy = []; fx.rows = { count: 1, actions: [{ id: 'allowed', name: 'PRIVATE-ROW' }], hiddenCount: 0 }; });
it('derives the foreign address from authenticated context and checks only the native app-scoped action.read', async () => {
  const read = await readActionsForRemoteCaller(() => {}); read.assertCurrent();
  expect(decideGrant).toHaveBeenCalledWith(`reader@${machine}`, 'action.read', { kind: 'app' });
  expect(readActionCatalogForReader).toHaveBeenCalledWith({ kind: 'agent', agentId: `reader@${machine}` });
  expect(read.result.content[0].text).toContain('PRIVATE-ROW');
});
it.each(['absent', 'local', 'qualified'])('does not probe catalog without a representable %s foreign reader', async invalid => {
  if (invalid === 'absent') fx.caller = undefined;
  if (invalid === 'local') fx.caller!.machineId = 'unverified-machine';
  if (invalid === 'qualified') fx.caller!.agentId = 'reader@another';
  const read = await readActionsForRemoteCaller(() => {});
  expect(read.result.isError).toBe(true); expect(JSON.stringify(read.result)).not.toContain('PRIVATE');
  expect(readActionCatalogForReader).not.toHaveBeenCalled();
});
it.each(['ask', 'refuse'] as const)('keeps interim %s truthful without a pending request, catalog or human fallback', async mode => {
  fx.mode = mode; const read = await readActionsForRemoteCaller(() => {});
  expect(read.result.isError).toBe(true);
  expect(JSON.parse(read.result.content[0].text!)).toMatchObject({ access: { outcome: mode === 'ask' ? 'ask' : 'denied', approvalRequested: false, approvals: [] } });
  expect(readActionCatalogForReader).not.toHaveBeenCalled();
});
it.each(['grant', 'policy', 'reader', 'request', 'row'])('refuses serialization after original %s retirement', async change => {
  let active = true;
  const read = await readActionsForRemoteCaller(() => { if (!active) throw new Error('retired'); });
  if (change === 'grant') fx.revision = 'replacement';
  if (change === 'policy') fx.policy = ['changed'];
  if (change === 'reader') fx.caller = { ...fx.caller! };
  if (change === 'request') active = false;
  if (change === 'row') fx.rows.actions = [];
  expect(() => read.assertCurrent()).toThrow();
});

import { authorizeRemoteGrant } from './remote-grant-approval';
const epoch = { sender: 'source', receiver: 'recipient' };
it('returns only one opaque pending handle and reads fresh rows on one explicit answer', async () => {
  fx.mode = 'ask';
  vi.mocked(authorizeRemoteGrant).mockResolvedValueOnce({ status: 'needs_approval', requestId: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() }).mockResolvedValueOnce({ status: 'allow' });
  const first = await readActionsForRemoteCaller(() => {}, { epoch, assertOperationCurrent: () => {} });
  const pending = JSON.parse(first.result.content[0].text!).access.approvals[0];
  expect(JSON.stringify(first.result)).not.toContain('PRIVATE-ROW'); expect(readActionCatalogForReader).not.toHaveBeenCalled();
  fx.rows.actions[0].name = 'FRESH-ROW';
  const next = await readActionsForRemoteCaller(() => {}, { epoch, followUp: pending, assertOperationCurrent: () => {} });
  expect(next.result.isError).toBeUndefined(); expect(JSON.stringify(next.result)).toContain('FRESH-ROW'); next.assertCurrent();
  const repeated = await readActionsForRemoteCaller(() => {}, { epoch, followUp: pending, assertOperationCurrent: () => {} });
  expect(repeated.result.isError).toBe(true); expect(JSON.stringify(repeated.result)).not.toContain('FRESH-ROW');
  expect(authorizeRemoteGrant).toHaveBeenCalledTimes(2);
});
it.each(['operation', 'policy', 'request'] as const)('withholds the pending Actions row after original %s retirement', async change => {
  fx.mode = 'ask'; let operation = true, request = true;
  const currentOperation = () => { if (!operation) throw new Error('original retired'); };
  vi.mocked(authorizeRemoteGrant).mockResolvedValueOnce({ status: 'needs_approval', requestId: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() });
  const first = await readActionsForRemoteCaller(() => {}, { epoch, assertOperationCurrent: currentOperation });
  const followUp = JSON.parse(first.result.content[0].text!).access.approvals[0];
  if (change === 'operation') operation = false;
  if (change === 'policy') fx.revision = 'retired';
  if (change === 'request') request = false;
  const later = await readActionsForRemoteCaller(() => { if (!request) throw new Error('request retired'); }, { epoch, followUp, assertOperationCurrent: () => {} });
  expect(later.result.isError).toBe(true); expect(JSON.stringify(later.result)).not.toContain('PRIVATE-ROW');
  expect(authorizeRemoteGrant).toHaveBeenCalledOnce(); expect(readActionCatalogForReader).not.toHaveBeenCalled();
});

it.each(['grant', 'policy', 'reader', 'request', 'decision'])('does not project any action after %s changes during cold load', async change => {
  vi.resetModules();
  const { readActionsForRemoteCaller: coldRead } = await import('./annex-actions-read');
  let active = true;
  const pending = coldRead(() => { if (!active) throw new Error('retired'); });
  expect(readActionCatalogForReader).not.toHaveBeenCalled();
  if (change === 'grant') fx.revision = 'replacement';
  if (change === 'policy') fx.policy = ['changed'];
  if (change === 'reader') fx.caller = { ...fx.caller! };
  if (change === 'request') active = false;
  if (change === 'decision') fx.mode = 'refuse';
  const read = await pending;
  expect(read.result.isError).toBe(true);
  expect(JSON.stringify(read.result)).not.toContain('PRIVATE');
  expect(readActionCatalogForReader).not.toHaveBeenCalled();
});

it('rechecks a consumed approval before projecting the catalog on a cold follow-up', async () => {
  vi.resetModules();
  const { readActionsForRemoteCaller: coldRead } = await import('./annex-actions-read');
  fx.mode = 'ask';
  let original = true;
  const operation = () => { if (!original) throw new Error('operation retired'); };
  vi.mocked(authorizeRemoteGrant).mockResolvedValueOnce({ status: 'needs_approval', requestId: 'pending', expiresAt: new Date(Date.now() + 60000).toISOString() }).mockResolvedValueOnce({ status: 'allow' });
  const first = await coldRead(() => {}, { epoch, assertOperationCurrent: operation });
  const followUp = JSON.parse(first.result.content[0].text!).access.approvals[0];
  const load = vi.fn(() => { original = false; return { readActionCatalogForReader }; });
  vi.doMock('./clubhouse-mcp/tools/action-reader', load);
  try {
    const later = await coldRead(() => {}, { epoch, followUp, assertOperationCurrent: () => {} });
    expect(load).toHaveBeenCalledOnce();
    expect(later.result.isError).toBe(true);
    expect(readActionCatalogForReader).not.toHaveBeenCalled();
  } finally {
    vi.doMock('./clubhouse-mcp/tools/action-reader', () => ({ readActionCatalogForReader }));
  }
});

it('leaves refused reads cold, shares failure, then reads fresh rows on retry and warm access', async () => {
  vi.resetModules();
  const load = vi.fn(() => ({ readActionCatalogForReader }));
  load.mockImplementationOnce(() => { throw new Error('/private/chunk'); });
  vi.doMock('./clubhouse-mcp/tools/action-reader', load);
  try {
    const { readActionsForRemoteCaller: read } = await import('./annex-actions-read');
    fx.mode = 'refuse';
    await read(() => {});
    expect(load).not.toHaveBeenCalled();
    fx.mode = 'allow';
    for (const failed of await Promise.all([read(() => {}), read(() => {})])) {
      expect(failed.result.isError).toBe(true);
      expect(JSON.stringify(failed.result)).not.toContain('/private');
    }
    expect(load).toHaveBeenCalledOnce();
    expect(readActionCatalogForReader).not.toHaveBeenCalled();
    vi.doMock('./clubhouse-mcp/tools/action-reader', load);
    const retry = await read(() => {});
    expect(retry.result.content[0].text).toContain('PRIVATE-ROW');
    fx.rows.actions[0].name = 'NEW-ROW';
    expect(() => retry.assertCurrent()).toThrow();
    const warm = await read(() => {});
    expect(warm.result.content[0].text).toContain('NEW-ROW');
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    vi.doMock('./clubhouse-mcp/tools/action-reader', () => ({ readActionCatalogForReader }));
  }
});
