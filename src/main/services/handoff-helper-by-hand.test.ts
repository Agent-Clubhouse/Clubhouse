import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffByHandApproval } from './handoff-by-hand';
import type { Grant } from '../../shared/agent-grants';
const state = vi.hoisted(() => ({
  prepared: { settings: { access: 'ask' }, setup: { blocks: ['identity'], skills: [] as string[], mcps: ['clubhouse'] } },
  template: 'helper-template', projectCurrent: true, rootDev: 1n, rootIno: 1n, prepare: vi.fn(), build: vi.fn(), bootstrap: vi.fn(),
}));
vi.mock('node:fs', () => ({ realpathSync: (p: string) => p, statSync: (_path: string, options?: { bigint?: boolean }) => ({ isDirectory: () => true,
  dev: options?.bigint ? state.rootDev : Number(state.rootDev), ino: options?.bigint ? state.rootIno : Number(state.rootIno) }) }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyProjectWitness: () => ({ current: () => state.projectCurrent }) }));
vi.mock('./managed-agents/agents', () => ({ prepareManagedAgentCreation: state.prepare, createManagedAgent: state.build }));
vi.mock('./managed-agents', () => ({ managedAgents: () => ({ defaultHelperTemplateId: async () => state.template }) }));
vi.mock('./asset-catalog/store', () => ({ withDispatcherCatalogWrites: (_id: string, work: () => unknown) => work() }));
vi.mock('./clubhouse-mcp/dispatcher-bootstrap', () => ({ createDispatcherManagedAgent: state.bootstrap }));
// Its limits are covered with the real function in handoff-helper-by-hand-grants.test.ts.
vi.mock('./clubhouse-mcp/grant-check', () => ({ capToHeld: (_held: unknown, _evidence: unknown, grants: unknown) => grants, connectionReadEvidence: vi.fn() }));
vi.mock('./handoff-host', () => ({ localHandoffAgent: (agentId: string) => ({ agentId, machine: 'local' }) }));
import { createReceivingHelperByHand } from './handoff-helper-by-hand';
const project = { id: 'p', path: '/p', name: 'Project' };
const grant = (action: Grant['action']): Grant => ({ action, target: { kind: 'any' }, mode: 'allow', source: 'user' });
const context = () => ({ agentId: 'sleeping-dispatcher', projectPath: '/dispatcher', owner: 'original-pairing',
  caller: { kind: 'agent' as const, agentId: 'sleeping-dispatcher', projectPath: '/dispatcher', access: 'ask' as const },
  grants: [grant('agent.create'), grant('agent.grant'), grant('connection.bootstrap')], intent: { id: 'handoff', accept: true }, current: vi.fn(), approve: vi.fn<HandoffByHandApproval>(async () => true) });
beforeEach(() => {
  vi.clearAllMocks(); state.template = 'helper-template'; state.projectCurrent = true; state.rootDev = state.rootIno = 1n;
  state.prepared = { settings: { access: 'ask' }, setup: { blocks: ['identity'], skills: [], mcps: ['clubhouse'] } };
  state.prepare.mockImplementation(async (_p, _input, checkAccess) => { checkAccess?.(state.prepared.settings.access); return structuredClone(state.prepared); });
  state.build.mockResolvedValue({ id: 'new-helper' });
  state.bootstrap.mockImplementation(async (_id, _args, _project, _grants, create, _extra, scope) => {
    await scope.assertCurrent();
    scope.assertConsent(); scope.assertFilesystem();
    if (!await scope.handoffByHand.approved()) throw new Error('refused');
    await create();
    return { content: [{ type: 'text', text: JSON.stringify({ id: 'new-helper', status: 'sleeping' }) }] };
  });
});
describe('receiving-helper creation by the paired human', () => {
  describe.each(['rootDev', 'rootIno'] as const)('synthetic high-bit %s', field => {
    it.each([false, true])('keeps unchanged evidence and refuses changed evidence after approval (changed=%s)', async changed => {
      state.rootDev = state.rootIno = 2n ** 60n;
      const c = context(), grants = structuredClone(c.grants), prepared = structuredClone(state.prepared);
      c.approve.mockImplementation(async () => { if (changed) state[field]++; return true; });
      const result = createReceivingHelperByHand(c, project, 'fixture');
      if (changed) await expect(result).rejects.toThrow('Receiving project changed');
      else { const created = await result; expect(created).toMatchObject({ agentId: 'new-helper' }); expect(() => JSON.stringify(created)).not.toThrow(); }
      expect(state.build).toHaveBeenCalledTimes(changed ? 0 : 1);
      expect(c.grants).toEqual(grants); expect(state.prepared).toEqual(prepared);
    });
  });
  it('requires exact managed creation/grant/bootstrap approval with effective settings before any build', async () => {
    const c = context();
    expect(await createReceivingHelperByHand(c, project, 'handoff-1')).toEqual({ agentId: 'new-helper', machine: 'local' });
    expect(c.approve).toHaveBeenCalledWith('handoff.by_hand.create_receiving_helper', expect.objectContaining({
      handoff: c.intent, name: 'handoff-1', prepared: state.prepared, connectToDispatcher: true,
    }), [
      { action: 'agent.create', target: { kind: 'project', projectPath: '/p' } },
      { action: 'agent.grant', target: { kind: 'project', projectPath: '/p' } },
      { action: 'connection.bootstrap', target: { kind: 'agent', relations: ['created_by_me'] } },
    ], expect.any(String));
    expect(c.approve.mock.calls[0][1]).not.toHaveProperty('owner');
    expect(state.bootstrap.mock.calls[0][1]).toHaveProperty('handoffOwner', 'original-pairing');
    expect(state.build).toHaveBeenCalledWith('/p', expect.objectContaining({ deferDispatcherConnection: true, templateId: 'helper-template' }), expect.any(Function), state.prepared);
  });
  it('leaves Ask/refusal for the caller and does not build or connect', async () => {
    const c = context(); c.approve.mockResolvedValue(false);
    expect((await createReceivingHelperByHand(c, project, 'handoff-1'))).toMatchObject({ isError: true });
    expect(state.bootstrap).not.toHaveBeenCalled(); expect(state.build).not.toHaveBeenCalled();
  });
  it.each(['controller', 'template', 'effective-settings', 'project', 'root'] as const)('fences changed %s after approval and before creation', async change => {
    const c = context();
    let live = true;
    c.current.mockImplementation(() => { if (!live) throw new Error('retired'); });
    c.approve.mockImplementation(async () => {
      if (change === 'controller') live = false;
      if (change === 'project') state.projectCurrent = false;
      if (change === 'root') state.rootIno++;
      if (change === 'template') state.template = 'changed';
      if (change === 'effective-settings') state.prepared.settings.access = 'auto';
      return true;
    });
    await expect(createReceivingHelperByHand(c, project, 'handoff-1')).rejects.toThrow();
    expect(state.build).not.toHaveBeenCalled();
  });
  it('enforces the saved actor Access ceiling before creation approval', async () => {
    const c = context(); state.prepared.settings.access = 'full_access';
    await expect(createReceivingHelperByHand(c, project, 'handoff-1')).rejects.toThrow('Access exceeds');
    expect(c.approve).not.toHaveBeenCalled(); expect(state.build).not.toHaveBeenCalled();
  });
});
