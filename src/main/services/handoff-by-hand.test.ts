import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant, GrantCallTarget } from '../../shared/agent-grants';
const state = vi.hoisted(() => ({
  config: { id: 'saved', name: 'Sleeping agent', createdAt: '2026-12-02T00:00:00Z', color: 'indigo', access: 'ask' as const },
  grants: [] as Grant[], revision: 0, registered: true, current: true,
  target: { kind: 'agent', agentId: 'receiver', projectPath: '/p', relations: ['connected'] } as GrantCallTarget,
  beforeGrants: () => {}, beforeOffer: () => {}, beforeResolve: () => {},
  offer: vi.fn(), respond: vi.fn(), cancel: vi.fn(), create: vi.fn(), closed: vi.fn(), mcp: vi.fn(),
}));
vi.mock('./handoff-host', () => ({
  handoffSavedActor: async () => ({ projectPath: '/p' }),
  resolveHandoffGrantTarget: async () => { await Promise.resolve(); state.beforeResolve(); return structuredClone(state.target); },
  offerCallerHandoff: async () => {
    const { handoffAgreementCallApproved, handoffAgreementCallCurrent } = await import('./clubhouse-mcp/handoff-permissions');
    await Promise.resolve(); state.beforeOffer();
    if (!await handoffAgreementCallApproved('saved', 'handoff.offer', 'receiver') || !handoffAgreementCallCurrent('saved')) throw new Error('not approved');
    state.offer(); return { id: 'handoff', state: 'offered' };
  },
  localHandoffAgent: (agentId: string) => ({ agentId, machine: 'local' }),
  handoffHost: () => ({ coordinator: { respond: state.respond, cancel: state.cancel }, commands: { list: () => [] } }),
  prepareNewHandoffHelper: async (_actor: string, _id: string, _project: string, create: (...args: unknown[]) => unknown) => create({ id: 'p', path: '/p', name: 'P' }, 'new-helper'),
  defaultHandoffReceivingAgent: async () => undefined,
  resolveHandoffTarget: async () => ({ agentId: 'receiver', machine: 'local' }),
}));
vi.mock('./agent-config', () => ({
  getDurableConfig: async () => state.registered ? state.config : null,
  peekCachedDurableConfig: () => state.registered ? state.config : null,
  readDurableRegistrationLease: async () => ({ isCurrent: () => state.registered, close: state.closed }),
}));
vi.mock('./agent-grants-service', () => ({ effectiveAgentGrants: async () => { await Promise.resolve(); state.beforeGrants(); return structuredClone(state.grants); } }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => state.revision }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./clubhouse-mcp/arg-targets', () => ({ resolveArgTargets: vi.fn() }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ checkToolGrant: vi.fn(() => { throw new Error('MCP grant path reached'); }) }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ callTool: state.mcp, grantApprovalContext: vi.fn(), callGrantIsApproved: vi.fn() }));
vi.mock('./handoff-helper-by-hand', () => ({ createReceivingHelperByHand: state.create }));
import { runHandoffByHand } from './handoff-by-hand';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest, dropCallApprovalsFor } from './grant-requests';
import { assertHandoffControlAuthority } from './handoff-control-authority';
const offer = { type: 'handoff.offer' as const, agentId: 'saved', to: 'receiver', task: 'Task', brief: 'Brief', mode: 'worktree' as const };
const controller = () => { if (!state.current) throw new Error('revoked'); };
const body = (result: Awaited<ReturnType<typeof runHandoffByHand>>) => JSON.parse(result.content[0].type === 'text' ? result.content[0].text : 'null');
const grant = (action: Grant['action'], mode: Grant['mode'] = 'allow'): Grant => ({ action, target: { kind: 'any' }, mode, source: 'user' });
beforeEach(() => {
  vi.clearAllMocks(); _resetGrantRequestsForTesting();
  state.registered = true; state.current = true; state.revision = 0;
  state.target = { kind: 'agent', agentId: 'receiver', projectPath: '/p', relations: ['connected'] };
  state.beforeGrants = () => {}; state.beforeOffer = () => {}; state.beforeResolve = () => {};
  state.grants = [grant('handoff.offer'), grant('handoff.accept'), grant('agent.read')];
  state.respond.mockResolvedValue({ id: 'handoff', state: 'accepted' });
  state.cancel.mockResolvedValue({ id: 'handoff', state: 'cancelled' });
});
describe('handoff-only saved-actor human service', () => {
  it('offers as a sleeping saved actor without entering MCP', async () => {
    expect(body(await runHandoffByHand(offer, controller, 'pairing'))).toMatchObject({ state: 'offered' });
    expect(state.offer).toHaveBeenCalledOnce(); expect(state.mcp).not.toHaveBeenCalled(); expect(state.closed).toHaveBeenCalledOnce();
  });
  it('leaves Ask pending; only the human answer admits the exact retry once', async () => {
    state.grants = [grant('handoff.offer', 'ask')];
    expect(body(await runHandoffByHand(offer, controller, 'pairing')).code).toBe('ask_first');
    expect(state.offer).not.toHaveBeenCalled();
    const request = listGrantRequests()[0];
    expect(request).toMatchObject({ agentId: 'saved', agentName: 'Sleeping agent', projectPath: '/p', actions: ['handoff.offer'] });
    expect(request.argumentsText).toContain('Brief');
    await runHandoffByHand(offer, controller, 'pairing');
    expect(listGrantRequests()).toHaveLength(1); expect(state.offer).not.toHaveBeenCalled();
    takeGrantRequest(request.requestId, true); // Simulated human click, never part of the service.
    expect(body(await runHandoffByHand(offer, controller, 'pairing')).state).toBe('offered');
    expect(body(await runHandoffByHand(offer, controller, 'pairing')).code).toBe('ask_first');
    expect(state.offer).toHaveBeenCalledOnce();
  });
  it.each(['arguments', 'pairing', 'target', 'policy'] as const)('rejects approval after changed %s', async change => {
    state.grants = [grant('handoff.offer', 'ask')];
    await runHandoffByHand(offer, controller, 'original');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    if (change === 'target') state.target.projectPath = '/different';
    if (change === 'policy') { state.grants = []; state.revision++; }
    const retry = await runHandoffByHand(change === 'arguments' ? { ...offer, brief: 'Changed' } : offer, controller, change === 'pairing' ? 'renewed' : 'original');
    expect(retry.isError).toBe(true); expect(state.offer).not.toHaveBeenCalled();
  });
  it.each(['controller', 'actor', 'revision', 'approval'] as const)('rechecks %s across offer awaits', async change => {
    state.beforeOffer = () => {
      if (change === 'controller') state.current = false;
      if (change === 'actor') state.registered = false;
      if (change === 'revision') state.revision++;
      if (change === 'approval') dropCallApprovalsFor('saved');
    };
    if (change === 'controller') await expect(runHandoffByHand(offer, controller, 'pairing')).rejects.toThrow('revoked');
    else expect((await runHandoffByHand(offer, controller, 'pairing')).isError).toBe(true);
    expect(state.offer).not.toHaveBeenCalled(); expect(() => assertHandoffControlAuthority()).not.toThrow();
  });
  it('requires saved acceptance permission and passes nested creation only to its fixed builder', async () => {
    const response = { type: 'handoff.respond' as const, agentId: 'saved', id: 'handoff', accept: true, target_agent: 'new_helper' };
    state.grants = [];
    expect((await runHandoffByHand(response, controller, 'pairing')).isError).toBe(true); expect(state.create).not.toHaveBeenCalled();
    state.grants = [grant('handoff.accept')]; state.create.mockResolvedValue({ agentId: 'new', machine: 'local' });
    expect(body(await runHandoffByHand(response, controller, 'pairing')).state).toBe('accepted');
    expect(state.create).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'saved', approve: expect.any(Function), current: expect.any(Function) }), { id: 'p', path: '/p', name: 'P' }, 'new-helper');
    expect(state.respond).toHaveBeenCalledWith('handoff', { agentId: 'saved', machine: 'local' }, true, { agentId: 'new', machine: 'local' }, undefined);
  });
  it('keeps cancellation pending truthful and checks the original sender in the coordinator', async () => {
    expect(body(await runHandoffByHand({ type: 'handoff.cancel', agentId: 'saved', id: 'handoff' }, controller, 'pairing'))).toEqual({ id: 'handoff', state: 'cancelled', cancellation_pending: false });
    expect(state.cancel).toHaveBeenCalledWith('handoff', { agentId: 'saved', machine: 'local' }, undefined);
  });
});
