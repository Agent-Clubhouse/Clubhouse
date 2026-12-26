import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentRegistry, type AgentRegistration } from '../agent-registry';
import { _resetGrantRequestsForTesting, callKey, dropCallApprovalsFor } from '../grant-requests';
import { resolveArgTargets, type ArgTargets } from '../clubhouse-mcp/arg-targets';
import { askFirst } from '../clubhouse-mcp/ask-first';
import { dispatcherGateVersion, isDispatcherAgent } from '../clubhouse-mcp/dispatcher-gate';
import { checkToolGrant } from '../clubhouse-mcp/grant-check';
import { grantApprovalContext } from '../clubhouse-mcp/tool-registry';
import type { ToolGrantDeclaration } from '../clubhouse-mcp/tool-grants';
import { approveImportCall } from './approval';
import { ImportError, type ImportPlan } from './types';

vi.mock('crypto', async importOriginal => ({ ...await importOriginal<typeof import('crypto')>(), randomUUID: vi.fn() }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));
vi.mock('../clubhouse-mcp/arg-targets', () => ({ resolveArgTargets: vi.fn() }));
vi.mock('../clubhouse-mcp/ask-first', () => ({ askFirst: vi.fn() }));
vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({ dispatcherGateVersion: vi.fn(), isDispatcherAgent: vi.fn() }));
vi.mock('../clubhouse-mcp/grant-check', () => ({ checkToolGrant: vi.fn() }));
vi.mock('../clubhouse-mcp/tool-registry', () => ({ grantApprovalContext: vi.fn() }));

const agent = 'dispatcher';
const tool = 'import_repository';
const grant: ToolGrantDeclaration = { actions: ['project.add'], target: 'project_arg', from: { args: ['destination'] } };
const plan: ImportPlan = {
  id: 'plan', agentId: agent, destination: '/work/repo', parent: '/work', parentIdentity: '1:2',
  url: 'https://github.com/example/repo.git', branch: 'main', defaultBranch: 'main',
  commit: 'a'.repeat(40), headCommit: 'a'.repeat(40), createdAt: 1, expiresAt: 100, effects: ['Register project'],
};
const args = { planId: plan.id, destination: plan.destination, plan };
const review = { importReview: plan };
const request = () => approveImportCall(agent, tool, args, grant, review);
const targets = (projectPath: string): ArgTargets => new Map([[grant, [{ kind: 'project', projectPath }]]]);
const original = targets(plan.destination);
const asked = { kind: 'asked', text: 'Review this import', created: true } as const;
const approved = { kind: 'approved', approval: { requestId: 'one', scope: { context: 'approved', asks: [] } } } as const;
const denied = { ok: false, reason: 'no_grant', message: 'Refused' } as const;
const registration = '12345678-1234-4234-9234-123456789abc';
const replacement = '12345678-1234-4234-9234-123456789def';
let caller: AgentRegistration;

beforeEach(() => {
  caller = { projectPath: '/dispatcher', runtime: 'chat', orchestrator: 'codex' };
  vi.mocked(agentRegistry.get).mockImplementation(id => id === agent ? caller : undefined);
  vi.mocked(randomUUID).mockReturnValueOnce(registration).mockReturnValue(replacement);
  vi.mocked(dispatcherGateVersion).mockReturnValue(7);
  vi.mocked(isDispatcherAgent).mockImplementation(id => id === agent);
  vi.mocked(resolveArgTargets).mockResolvedValue(original);
  vi.mocked(grantApprovalContext).mockImplementation((id, name, input, declaration, resolved) =>
    callKey(id, name, { input, declaration, resolved: [...resolved] }));
  vi.mocked(checkToolGrant).mockReturnValue({ ok: true });
  vi.mocked(askFirst).mockResolvedValue(asked);
});

afterEach(() => _resetGrantRequestsForTesting());

async function expectRefusal(promise: Promise<unknown>, reason = 'authorization_changed') {
  await expect(promise).rejects.toBeInstanceOf(ImportError);
  await expect(promise).rejects.toMatchObject({ reason });
}

async function authorize() {
  vi.mocked(askFirst).mockResolvedValue(approved);
  const decision = await request();
  if (decision.kind !== 'approved') throw new Error('Expected an approved call');
  return decision;
}

describe('one-time import approval', () => {
  it('requests human review even with Allow and scopes retries to the same registration and versions', async () => {
    dropCallApprovalsFor(agent);
    const context = (id: string) => callKey(agent, tool, {
      args, grantContext: callKey(agent, tool, { input: args, declaration: grant, resolved: [...original] }),
      callerSnapshot: JSON.stringify(caller), registration: id, gateVersion: 7, approvalVersion: 1,
    });
    const asks = [{ action: 'project.add', where: 'projects' }];
    await expect(request()).resolves.toEqual({ kind: 'asked', text: asked.text });
    expect(resolveArgTargets).toHaveBeenCalledExactlyOnceWith(agent, grant, args);
    await request();
    vi.mocked(agentRegistry.get).mockReturnValue({ ...caller });
    await request();
    expect(vi.mocked(askFirst).mock.calls).toEqual([
      [agent, tool, args, asks, context(registration), review],
      [agent, tool, args, asks, context(registration), review],
      [agent, tool, args, asks, context(replacement), review],
    ]);
    expect(randomUUID).toHaveBeenCalledTimes(2);
  });

  it('requests separate agent creation review when policy already allows it', async () => {
    const agentReview = {
      importId: plan.id, projectId: 'project', projectPath: plan.destination, name: 'Builder',
      settings: {}, connectToDispatcher: false, effects: ['Create agent'],
    };
    const input = { project: 'project', review: agentReview };
    await approveImportCall(agent, 'create_managed_agent', input, {
      actions: ['agent.create'], target: 'project_arg', from: { args: ['project'] },
    }, { agentReview });
    expect(askFirst).toHaveBeenCalledExactlyOnceWith(agent, 'create_managed_agent', input,
      [{ action: 'agent.create', where: 'projects' }], expect.any(String), { agentReview });
  });

  it('passes through the policy asks and allows the approved call to recheck them', async () => {
    const asks = [{ action: 'project.add' as const, where: plan.destination }];
    vi.mocked(checkToolGrant).mockImplementation((_id, _grant, _args, _wire, resolved) =>
      resolved?.has(grant) ? { ok: false, reason: 'ask_first', asks, message: 'Ask' } : denied);
    const decision = await authorize();
    expect(askFirst).toHaveBeenCalledExactlyOnceWith(agent, tool, args, asks, expect.any(String), review);
    expect(decision.assertConsent()).toBeUndefined();
    await expect(decision.assertCurrent()).resolves.toBeUndefined();
  });

  it('refuses a missing registration before requesting approval', async () => {
    vi.mocked(agentRegistry.get).mockReturnValue(undefined);
    await expectRefusal(request());
    expect(askFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['a replacement with identical fields', () => vi.mocked(agentRegistry.get).mockReturnValue({ ...caller })],
    ['an in-place caller edit', () => { caller.runtime = 'pty'; }],
    ['loss of Dispatcher status', () => vi.mocked(isDispatcherAgent).mockReturnValue(false)],
    ['a new gate version', () => vi.mocked(dispatcherGateVersion).mockReturnValue(8)],
    ['revoked call approvals', () => dropCallApprovalsFor(agent)],
  ] as const)('detects %s during the initial target lookup', async (_label, change) => {
    const pending = request();
    change();
    await expectRefusal(pending);
    expect(askFirst).not.toHaveBeenCalled();
  });

  it('refuses a denied grant before asking the user', async () => {
    vi.mocked(checkToolGrant).mockReturnValue(denied);
    await expectRefusal(request(), 'not_permitted');
    expect(askFirst).not.toHaveBeenCalled();
  });

  it.each([asked, approved])('rechecks policy before returning a $kind decision', async decision => {
    vi.mocked(askFirst).mockImplementation(async () => {
      vi.mocked(grantApprovalContext).mockReturnValue('changed policy');
      return decision;
    });
    await expectRefusal(request());
    expect(askFirst).toHaveBeenCalledOnce();
  });

  it('checks consent synchronously against the original targets, including later denials', async () => {
    const decision = await authorize();
    vi.mocked(checkToolGrant).mockReturnValue(denied);
    expect(decision.assertConsent).toThrow(expect.objectContaining({ reason: 'not_permitted' }));
    expect(checkToolGrant).toHaveBeenLastCalledWith(agent, grant, args, undefined, original);
    expect(resolveArgTargets).toHaveBeenCalledOnce();
  });

  it('resolves fresh targets for every effect and rejects a newly resolved destination', async () => {
    const decision = await authorize();
    vi.mocked(resolveArgTargets).mockResolvedValueOnce(targets(plan.destination)).mockResolvedValue(targets('/other'));
    await expect(decision.assertCurrent()).resolves.toBeUndefined();
    await expectRefusal(decision.assertCurrent());
    expect(resolveArgTargets).toHaveBeenCalledTimes(3);
    expect(resolveArgTargets).toHaveBeenLastCalledWith(agent, grant, args);
  });

  it('catches revocation while the fresh target lookup is pending', async () => {
    const decision = await authorize();
    const pending = decision.assertCurrent();
    dropCallApprovalsFor(agent);
    await expectRefusal(pending);
  });
});
