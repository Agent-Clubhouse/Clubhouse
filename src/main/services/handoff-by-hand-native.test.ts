/** Real primary bytes and registration lease; no loaded cache or MCP actor. */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '', beforeOffer: async () => {}, effects: 0 }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => state.dir } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.dir }));
vi.mock('./handoff-host', () => ({
  handoffSavedActor: async () => ({ projectPath: state.dir, project: { id: 'p', name: 'Project', path: state.dir } }),
  resolveHandoffGrantTarget: async () => ({ kind: 'agent', agentId: 'receiver', relations: ['connected'] }),
  offerCallerHandoff: async () => {
    await state.beforeOffer();
    const { handoffAgreementCallApproved, handoffAgreementCallCurrent } = await import('./clubhouse-mcp/handoff-permissions');
    if (!await handoffAgreementCallApproved('durable_saved', 'handoff.offer', 'receiver') || !handoffAgreementCallCurrent('durable_saved')) throw new Error('Not authorized');
    state.effects++; return { id: 'handoff', state: 'offered' };
  },
}));
vi.mock('./agent-grants-service', () => ({ effectiveAgentGrants: async () => [{ action: 'handoff.offer', target: { kind: 'any' }, mode: 'allow', source: 'user' }] }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => 0 }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('./clubhouse-mcp/arg-targets', () => ({ resolveArgTargets: vi.fn() }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ checkToolGrant: vi.fn(() => { throw new Error('MCP reached'); }) }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ grantApprovalContext: vi.fn(), callGrantIsApproved: vi.fn() }));
vi.mock('./handoff-helper-by-hand', () => ({ createReceivingHelperByHand: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
import { clearAgentConfigCache, peekCachedDurableConfigs } from './agent-config';
import { runHandoffByHand } from './handoff-by-hand';
const config = () => path.join(state.dir, '.clubhouse', 'agents.json');
const actor = { id: 'durable_saved', name: 'Sleeping saved actor', color: 'indigo', createdAt: '2026-12-02T00:00:00Z', access: 'ask' };
const offer = { type: 'handoff.offer' as const, agentId: actor.id, to: 'receiver', task: 'Task', brief: 'Brief', mode: 'worktree' as const };
beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-saved-actor-'));
  fs.writeFileSync(path.join(state.dir, 'projects.json'), JSON.stringify([{ id: 'p', path: state.dir }]));
  fs.mkdirSync(path.dirname(config())); fs.writeFileSync(config(), JSON.stringify([actor]));
  clearAgentConfigCache(); state.effects = 0; state.beforeOffer = async () => {};
});
afterEach(() => { clearAgentConfigCache(); removeTestTempDirSync(state.dir); });
it('works from cold saved storage without loading mutable records or registering a running caller', async () => {
  expect(peekCachedDurableConfigs(state.dir).state).toBe('unloaded');
  expect((await runHandoffByHand(offer, () => {}, 'human-lifetime')).isError).not.toBe(true);
  expect(state.effects).toBe(1);
  expect(peekCachedDurableConfigs(state.dir).state).toBe('unloaded');
});
it.each(['policy', 'registration'] as const)('refuses changed primary %s across awaits before the handoff effect', async change => {
  state.beforeOffer = async () => {
    await Promise.resolve();
    fs.writeFileSync(config(), JSON.stringify(change === 'policy' ? [{ ...actor, access: 'auto' }] : []));
  };
  expect((await runHandoffByHand(offer, () => {}, 'human-lifetime')).isError).toBe(true);
  expect(state.effects).toBe(0);
});

it('refuses source-project removal across awaits even when saved actor bytes survive', async () => {
  state.beforeOffer = async () => { fs.writeFileSync(path.join(state.dir, 'projects.json'), '[]'); };
  expect((await runHandoffByHand(offer, () => {}, 'human-lifetime')).isError).toBe(true);
  expect(state.effects).toBe(0);
});
