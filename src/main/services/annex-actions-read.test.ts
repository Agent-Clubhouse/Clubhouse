import { beforeEach, expect, it, vi } from 'vitest';
const machine = Array(16).fill('ab').join(':');
const fx = vi.hoisted(() => ({ caller: undefined as { machineId: string; agentId: string } | undefined,
  mode: 'allow' as 'allow' | 'ask' | 'refuse', revision: 'original', policy: [] as string[],
  rows: { count: 1, actions: [{ id: 'allowed', name: 'PRIVATE-ROW' }], hiddenCount: 0 } }));
vi.mock('./annex-agent-calls', () => ({ currentRemoteCaller: () => fx.caller }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: () => fx.policy, decideGrant: vi.fn(() => ({ outcome: fx.mode })) }));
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
  expect(JSON.parse(read.result.content[0].text!)).toEqual({ access: mode === 'ask' ? 'ask' : 'denied', approvalRequested: false });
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
