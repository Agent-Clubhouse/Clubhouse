import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant, GrantCallTarget } from '../../shared/agent-grants';
import { HANDOFF_OFFER_STAGES, type HandoffOfferStage } from '../../shared/handoff-stage-diagnostics';
const state = vi.hoisted(() => ({
  config: { id: 'saved', name: 'Sleeping agent', createdAt: '2026-12-02T00:00:00Z', color: 'indigo', access: 'ask' as const },
  grants: [] as Grant[], revision: 0, registered: true, current: true,
  target: { kind: 'agent', agentId: 'receiver', projectPath: '/p', relations: ['connected'] } as GrantCallTarget,
  beforeGrants: () => {}, beforeOffer: (_onStage?: (s: HandoffOfferStage) => void) => {}, beforeResolve: () => {}, beforeRespondTarget: () => {},
  offer: vi.fn(), respond: vi.fn(), cancel: vi.fn(), create: vi.fn(), closed: vi.fn(), mcp: vi.fn(),
}));
vi.mock('./handoff-host', () => ({
  handoffSavedActor: async () => ({ projectPath: '/p' }),
  resolveHandoffGrantTarget: async () => { await Promise.resolve(); state.beforeResolve(); return structuredClone(state.target); },
  offerCallerHandoff: async (_agentId: string, _input: unknown, onStage?: (s: HandoffOfferStage) => void) => {
    const { handoffAgreementCallApproved, handoffAgreementCallCurrent } = await import('./clubhouse-mcp/handoff-permissions');
    await Promise.resolve(); state.beforeOffer(onStage);
    if (!await handoffAgreementCallApproved('saved', 'handoff.offer', 'receiver') || !handoffAgreementCallCurrent('saved')) throw new Error('not approved');
    state.offer(); return { id: 'handoff', state: 'offered' };
  },
  localHandoffAgent: (agentId: string) => ({ agentId, machine: 'local' }),
  handoffHost: () => ({ coordinator: { respond: state.respond, cancel: state.cancel }, commands: { list: () => [] } }),
  prepareNewHandoffHelper: async (_actor: string, _id: string, _project: string, create: (...args: unknown[]) => unknown) => create({ id: 'p', path: '/p', name: 'P' }, 'new-helper'),
  defaultHandoffReceivingAgent: async () => undefined,
  resolveHandoffTarget: async () => { await Promise.resolve(); state.beforeRespondTarget(); return { agentId: 'receiver', machine: 'local' }; },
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
import { appLog } from './log-service';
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
  state.beforeGrants = () => {}; state.beforeOffer = () => {}; state.beforeResolve = () => {}; state.beforeRespondTarget = () => {};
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

  describe('bounded refusal stage diagnostics', () => {
    const respondCommand = { type: 'handoff.respond' as const, agentId: 'saved', id: 'handoff', accept: true, target_agent: 'receiver' };

    it('logs stage authority when initial grant/authority step throws', async () => {
      state.beforeGrants = () => { throw new Error('authority boom'); };
      const result = await runHandoffByHand(offer, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', { meta: { stage: 'authority' } });
    });

    it('logs stage resolve_target when target resolution throws', async () => {
      state.beforeResolve = () => { throw new Error('resolve boom'); };
      const result = await runHandoffByHand(offer, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', { meta: { stage: 'resolve_target' } });
    });

    it('logs stage approval when approval grant check throws', async () => {
      let calls = 0;
      state.beforeGrants = () => {
        if (++calls === 2) throw new Error('approval boom');
      };
      const result = await runHandoffByHand(offer, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', { meta: { stage: 'approval' } });
    });

    it('logs stage offer without offerStage when offer fails before any sub-stage callback', async () => {
      state.beforeOffer = () => { throw new Error('offer startup boom'); };
      const result = await runHandoffByHand(offer, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', { meta: { stage: 'offer' } });
    });

    it.each(HANDOFF_OFFER_STAGES)('logs stage offer with offerStage %s when that offer sub-step throws', async (failingSubStage) => {
      state.beforeOffer = (onStage) => {
        for (const sub of HANDOFF_OFFER_STAGES) {
          onStage?.(sub);
          if (sub === failingSubStage) throw new Error(`failed in ${sub}`);
        }
      };
      const result = await runHandoffByHand(offer, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', {
        meta: { stage: 'offer', offerStage: failingSubStage },
      });
    });

    it('logs stage respond_target when response target resolution throws', async () => {
      state.beforeRespondTarget = () => { throw new Error('respond target boom'); };
      const result = await runHandoffByHand(respondCommand, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', { meta: { stage: 'respond_target' } });
    });

    it('logs stage respond when coordinator respond throws', async () => {
      state.respond.mockRejectedValueOnce(new Error('respond persist boom'));
      const result = await runHandoffByHand(respondCommand, controller, 'pairing');
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', { meta: { stage: 'respond' } });
    });

    it('never logs error messages, error classes, paths, secret tokens, ids, or task text', async () => {
      class SensitiveStorageError extends Error {
        constructor(message: string) {
          super(message);
          this.name = 'SensitiveStorageError';
        }
      }
      const secretPath = '/Users/alice/private-repo/.env.production';
      const secretToken = 'sk-live-secret1234567890abcdef';
      const ghToken = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
      state.beforeOffer = (onStage) => {
        onStage?.('source');
        onStage?.('prepare');
        throw new SensitiveStorageError(`Cannot read ${secretPath}: auth ${secretToken} / ${ghToken}`);
      };
      const result = await runHandoffByHand(
        { ...offer, task: 'SECRET_TASK_TITLE', brief: 'SECRET_BRIEF_BODY' },
        controller,
        'secret-pairing-owner',
      );
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({ code: 'handoff_refused' });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff by hand refused', {
        meta: { stage: 'offer', offerStage: 'prepare' },
      });
      const serialized = JSON.stringify(vi.mocked(appLog).mock.calls);
      for (const forbidden of [
        secretPath,
        secretToken,
        ghToken,
        'SensitiveStorageError',
        'Cannot read',
        'SECRET_TASK_TITLE',
        'SECRET_BRIEF_BODY',
        'secret-pairing-owner',
        'saved',
        'receiver',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it('does not log a refusal when Ask-first awaits human approval', async () => {
      state.grants = [grant('handoff.offer', 'ask')];
      const result = await runHandoffByHand(offer, controller, 'pairing');
      expect(body(result).code).toBe('ask_first');
      const refusalLogs = vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Handoff by hand refused');
      expect(refusalLogs).toEqual([]);
    });
  });
});
