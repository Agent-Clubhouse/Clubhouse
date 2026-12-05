import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperRouting } from '../../../shared/helper-routing';
import { decideHelperAuto, resolveOrchestrationPolicy } from '../../../shared/orchestration-policy';

const h = vi.hoisted(() => ({ running: true, exits: new Set<(id: string) => void>() }));
vi.mock('../agent-system', () => ({ isAgentRunning: () => h.running }));
vi.mock('../agent-exit-broadcast', () => ({
  onAgentExit: (fn: (id: string) => void) => { h.exits.add(fn); return () => { h.exits.delete(fn); }; },
}));
vi.mock('../clubhouse-mcp/tools/helper-tools', () => ({
  withStartLock: (fn: () => Promise<unknown>) => fn(),
  currentHelperLoad: vi.fn(async () => ({ 'codex-cli': { live: 1, reserved: 0 } })),
}));
vi.mock('../helper-routing', () => ({
  planHelperStart: vi.fn(),
  readHelperAuto: vi.fn(async () => ({ effective: true })),
  decideAutoPlan: vi.fn(),
  autoOffRefusal: vi.fn(() => ({ ok: false, code: 'auto_off', message: 'Auto is turned off.', userReason: 'Auto is turned off.' })),
}));
vi.mock('../helper-auto-state', () => ({ commitAutoDecision: vi.fn(), settleAutoDecision: vi.fn() }));
vi.mock('../quick-agent-service', () => ({ startQuickAgent: vi.fn(async () => ({ id: 'quick_1', name: 'Review' })) }));
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn() }));
vi.mock('../orchestration-policy', () => ({ getOrchestrationPolicy: vi.fn() }));

import { startActionQuickAgent } from './quick-routing';
import { autoOffRefusal, decideAutoPlan, planHelperStart, readHelperAuto } from '../helper-routing';
import { commitAutoDecision, settleAutoDecision } from '../helper-auto-state';
import { startQuickAgent } from '../quick-agent-service';
import { getDurableConfig } from '../agent-config';
import { getOrchestrationPolicy } from '../orchestration-policy';

const request = { project: { id: 'p1', path: '/p1' }, prompt: 'Review changes', orchestrator: 'auto', headless: true, owner: { kind: 'user' } as const };
const ownerConfig = { id: 'lead', name: 'Lead', color: 'blue', createdAt: '', orchestration: { orchestrate: true, autoHelpers: true } };
const routing: HelperRouting = {
  mode: 'auto', balanced: true, decidedAt: '2026-11-11T00:00:00Z', policyVersion: 1,
  requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
  resolved: { provider: 'codex-cli', model: 'gpt-5.3-codex', effort: 'high', difficulty: 'medium' },
  source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
  reason: 'lower_load', fallback: 'none', context: { status: 'none' },
};

beforeEach(() => {
  vi.clearAllMocks();
  h.running = true;
  h.exits.clear();
  vi.mocked(getDurableConfig).mockResolvedValue(ownerConfig);
  vi.mocked(getOrchestrationPolicy).mockResolvedValue(resolveOrchestrationPolicy(ownerConfig.orchestration));
  vi.mocked(readHelperAuto).mockResolvedValue({ effective: true } as Awaited<ReturnType<typeof readHelperAuto>>);
  vi.mocked(planHelperStart).mockResolvedValue({ ok: true, plan: { routing } });
  vi.mocked(decideAutoPlan).mockReturnValue({
    ok: true, plan: { routing, provider: 'codex-cli', model: 'gpt-5.3-codex', effort: 'high', decision: { decisionId: 'd1' } as NonNullable<import('../helper-routing').StartPlan['decision']> },
  });
});

describe('Action quick-agent routing', () => {
  it('never starts a Dispatcher-owned explicit Antigravity action', async () => {
    await expect(startActionQuickAgent({ ...request, orchestrator: 'antigravity-cli', owner: { kind: 'dispatcher' } })).rejects.toThrow('The Dispatcher does not use Antigravity');
    expect(startQuickAgent).not.toHaveBeenCalled();
  });
  it('refuses a Dispatcher Auto decision resolving to Antigravity before spawning', async () => {
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: { routing, provider: 'antigravity-cli', model: 'default', decision: { decisionId: 'd1' } as NonNullable<import('../helper-routing').StartPlan['decision']> } });
    await expect(startActionQuickAgent({ ...request, owner: { kind: 'dispatcher' } })).rejects.toThrow('The Dispatcher does not use Antigravity');
    expect(startQuickAgent).not.toHaveBeenCalled();
    expect(settleAutoDecision).toHaveBeenCalledWith('d1', 'spawn_failed');
  });

  function useOwnerPolicy(app: boolean) {
    vi.mocked(readHelperAuto).mockImplementation(async (context) => ({
      ...decideHelperAuto({ app, projectOff: false, policy: context?.agent?.policy }),
      scopes: { app: { value: app, editable: true } },
    }));
    vi.mocked(planHelperStart).mockImplementation(async ({ auto }) => auto?.effective
      ? { ok: true, plan: { routing } }
      : { ok: false, code: 'auto_off', message: 'Auto is off. Name a CLI.', userReason: 'Auto is off.' });
  }

  it('honors the owner opt-out even when Auto is enabled for the app', async () => {
    vi.mocked(getOrchestrationPolicy).mockResolvedValue(resolveOrchestrationPolicy({ orchestrate: true, autoHelpers: false }));
    useOwnerPolicy(true);
    await expect(startActionQuickAgent({ ...request, owner: { kind: 'agent', agentId: 'lead' } })).rejects.toThrow('Auto is off.');
    expect(startQuickAgent).not.toHaveBeenCalled();
    expect(decideAutoPlan).not.toHaveBeenCalled();
  });

  it('honors the owner opt-in even when Auto is disabled for the app', async () => {
    useOwnerPolicy(false);
    await startActionQuickAgent({ ...request, owner: { kind: 'agent', agentId: 'lead' } });
    expect(readHelperAuto).toHaveBeenCalledWith({ projectPath: '/p1', agent: { config: ownerConfig, policy: resolveOrchestrationPolicy(ownerConfig.orchestration) } });
    expect(startQuickAgent).toHaveBeenCalled();
  });

  it('rechecks the owner policy under the start lock before reserving a provider', async () => {
    useOwnerPolicy(true);
    vi.mocked(getOrchestrationPolicy)
      .mockResolvedValueOnce(resolveOrchestrationPolicy(ownerConfig.orchestration))
      .mockResolvedValueOnce(resolveOrchestrationPolicy({ orchestrate: true, autoHelpers: false }));
    await expect(startActionQuickAgent({ ...request, owner: { kind: 'agent', agentId: 'lead' } })).rejects.toThrow('Auto');
    expect(decideAutoPlan).not.toHaveBeenCalled();
    expect(startQuickAgent).not.toHaveBeenCalled();
  });

  it('uses helper Auto with medium difficulty and returns its receipt', async () => {
    expect(await startActionQuickAgent(request)).toMatchObject({ id: 'quick_1', routing });
    expect(planHelperStart).toHaveBeenCalledWith({ cli: 'auto', difficulty: 'medium', requireHeadless: true, projectPath: '/p1', auto: { effective: true } });
    expect(decideAutoPlan).toHaveBeenCalledWith({ routing }, { 'codex-cli': { live: 1, reserved: 0 } });
    expect(startQuickAgent).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: 'codex-cli', model: 'gpt-5.3-codex', effort: 'high' }));
    expect(commitAutoDecision).toHaveBeenCalledWith('d1', 'quick_1');
    expect(settleAutoDecision).toHaveBeenCalledWith('d1', 'started');
  });

  it('starts an allowed Full-access headless Action after Auto chooses Antigravity', async () => {
    const agyRouting: HelperRouting = { ...routing, resolved: { provider: 'antigravity-cli', model: 'default', effort: null, difficulty: 'medium' } };
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: true, plan: {
      routing: agyRouting, provider: 'antigravity-cli', decision: { decisionId: 'agy-action' } as NonNullable<import('../helper-routing').StartPlan['decision']>,
    } });
    const allowed = { ...request, access: 'full_access' as const, quickOwner: { kind: 'action' as const, actionId: 'scheduled-review' }, chain: ['scheduled-review'] };
    expect(await startActionQuickAgent(allowed)).toMatchObject({ id: 'quick_1', routing: agyRouting });
    expect(planHelperStart).toHaveBeenCalledWith(expect.objectContaining({ cli: 'auto', requireHeadless: true }));
    expect(startQuickAgent).toHaveBeenCalledExactlyOnceWith({ ...allowed, orchestrator: 'antigravity-cli', model: undefined, effort: undefined });
    expect(commitAutoDecision).toHaveBeenCalledWith('agy-action', 'quick_1');
    expect(settleAutoDecision).toHaveBeenCalledWith('agy-action', 'started');
  });

  it('keeps an explicit provider and model unchanged', async () => {
    const explicit = { ...request, orchestrator: 'claude-code', model: 'opus' };
    await startActionQuickAgent(explicit);
    expect(startQuickAgent).toHaveBeenCalledWith(explicit);
    expect(planHelperStart).not.toHaveBeenCalled();
  });

  it('reports the plain refusal when no Auto candidate can run', async () => {
    vi.mocked(decideAutoPlan).mockReturnValue({ ok: false, code: 'no_candidate', message: 'No provider is available now. Tell the user, or name a CLI. Do not retry.', userReason: 'no provider is available now.' });
    await expect(startActionQuickAgent(request)).rejects.toThrow(/^no provider is available now\.$/);
    expect(startQuickAgent).not.toHaveBeenCalled();
  });

  it('uses the person-facing reason when preparation or the locked recheck refuses', async () => {
    vi.mocked(planHelperStart).mockResolvedValueOnce({ ok: false, code: 'auto_off', message: 'Auto is off. Name a CLI.', userReason: 'Auto is off.' });
    await expect(startActionQuickAgent(request)).rejects.toThrow(/^Auto is off\.$/);
    vi.mocked(readHelperAuto).mockResolvedValueOnce({ effective: true } as Awaited<ReturnType<typeof readHelperAuto>>)
      .mockResolvedValueOnce({ effective: false } as Awaited<ReturnType<typeof readHelperAuto>>);
    vi.mocked(autoOffRefusal).mockReturnValueOnce({ ok: false, code: 'auto_off', message: 'Auto is off. Ask the user to turn it on.', userReason: 'Auto is off.' });
    await expect(startActionQuickAgent(request)).rejects.toThrow(/^Auto is off\.$/);
    expect(startQuickAgent).not.toHaveBeenCalled();
  });

  it('releases the reservation when starting fails', async () => {
    vi.mocked(startQuickAgent).mockRejectedValueOnce(new Error('CLI missing'));
    await expect(startActionQuickAgent({ ...request, difficulty: 'hard' })).rejects.toThrow('CLI missing');
    expect(planHelperStart).toHaveBeenCalledWith(expect.objectContaining({ difficulty: 'hard' }));
    expect(settleAutoDecision).toHaveBeenCalledWith('d1', 'spawn_failed');
  });

  it('releases a finished quick agent even if no later load read ever saw its transient registration', async () => {
    await startActionQuickAgent(request);
    for (const exit of h.exits) exit('unrelated');
    expect(h.exits.size).toBe(1);
    for (const exit of h.exits) exit('quick_1');
    expect(settleAutoDecision).toHaveBeenLastCalledWith('d1', 'left_asleep');
    expect(h.exits.size).toBe(0);
  });

  it('releases a quick agent that exited before its start returned', async () => {
    h.running = false;
    await startActionQuickAgent(request);
    expect(settleAutoDecision).toHaveBeenLastCalledWith('d1', 'left_asleep');
    expect(h.exits.size).toBe(0);
  });
});
