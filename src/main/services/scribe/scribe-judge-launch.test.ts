import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';

const chatListeners = new Set<(event: ChatEvent) => void>();
const beginDurableCreationMock = vi.fn();
const getDurableConfigMock = vi.fn();
const disposeHelperMock = vi.fn();
const spawnAgentMock = vi.fn();
const isAgentRunningMock = vi.fn();
const killAgentMock = vi.fn();
const checkControllerHelperLimitForMock = vi.fn();
const callerGrantsMock = vi.fn();
const decideGrantMock = vi.fn();
const isScribeEnabledMock = vi.fn();
const isScribeSynthesisEnabledMock = vi.fn();
const isScribeShadowRunsEnabledMock = vi.fn();

vi.mock('../agent-config', () => ({
  beginDurableCreation: (...args: unknown[]) => beginDurableCreationMock(...args),
  getDurableConfig: (...args: unknown[]) => getDurableConfigMock(...args),
  disposeHelper: (...args: unknown[]) => disposeHelperMock(...args),
}));

vi.mock('../agent-system', () => ({
  spawnAgent: (...args: unknown[]) => spawnAgentMock(...args),
  isAgentRunning: (...args: unknown[]) => isAgentRunningMock(...args),
  killAgent: (...args: unknown[]) => killAgentMock(...args),
}));

vi.mock('../agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    chatListeners.add(listener);
    return () => chatListeners.delete(listener);
  },
}));

vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => 'dispatcher-1',
}));

vi.mock('../dispatcher/dispatcher-paths', () => ({
  getDispatcherHelpersPath: () => '/tmp/fake-dispatcher-helpers',
  getDispatcherPath: () => '/tmp/fake-dispatcher',
}));

vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({
  isDispatcherAgent: (id: string) => id === 'dispatcher-1',
}));

vi.mock('../clubhouse-mcp/grant-check', () => ({
  callerGrants: (...args: unknown[]) => callerGrantsMock(...args),
  decideGrant: (...args: unknown[]) => decideGrantMock(...args),
}));

vi.mock('../orchestration-policy', () => ({
  checkControllerHelperLimitFor: (...args: unknown[]) => checkControllerHelperLimitForMock(...args),
}));

vi.mock('./scribe-settings', () => ({
  isScribeEnabled: () => isScribeEnabledMock(),
  isScribeSynthesisEnabled: () => isScribeSynthesisEnabledMock(),
  isScribeShadowRunsEnabled: () => isScribeShadowRunsEnabledMock(),
}));

import {
  defaultDisposeJudgeHelper,
  defaultLaunchJudgeHelper,
  outputEndMarker,
  outputStartMarker,
  type ScribeJudgeLaunchRequest,
} from './scribe-judge';

function emitChat(event: ChatEvent): void {
  for (const fn of [...chatListeners]) fn(event);
}

function makeLaunchReq(overrides: Partial<ScribeJudgeLaunchRequest> = {}): ScribeJudgeLaunchRequest {
  return {
    runId: 'syn-test-1',
    kind: 'synthesis',
    callerAgentId: 'dispatcher-1',
    workDir: '/tmp/scribe-work',
    provider: 'codex-cli',
    model: 'gpt-5.4-mini',
    effort: 'medium',
    access: 'plan',
    freeAgentMode: false,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    scribe: true,
    freshContext: true,
    outputNonce: 'nonce-abc',
    budget: { maxDurationMs: 60_000, maxTokens: 50_000 },
    prompt: 'blinded prompt',
    ...overrides,
  };
}

describe('defaultLaunchJudgeHelper & defaultDisposeJudgeHelper (#4758 PR B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatListeners.clear();
    isScribeEnabledMock.mockReturnValue(true);
    isScribeSynthesisEnabledMock.mockReturnValue(true);
    isScribeShadowRunsEnabledMock.mockReturnValue(true);
    callerGrantsMock.mockReturnValue([
      { action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'allow' },
    ]);
    decideGrantMock.mockReturnValue({ outcome: 'allow' });
    checkControllerHelperLimitForMock.mockResolvedValue({ ok: true });
    beginDurableCreationMock.mockResolvedValue({ done: Promise.resolve({ id: 'judge-helper-99' }) });
    isAgentRunningMock.mockReturnValue(false);
    killAgentMock.mockResolvedValue(undefined);
    disposeHelperMock.mockResolvedValue(undefined);
  });

  it('spawns with read-only sandbox + plan access (never full_access), collects chat output, and parses structured JSON', async () => {
    spawnAgentMock.mockImplementation(async () => {
      const payload = JSON.stringify({
        headline: 'Candidate A leads',
        summary: 'Zero failures across Scribe 1.',
        playbookSteps: ['Run test gate first'],
        droppedApproaches: [],
        proposals: [],
      });
      emitChat({
        v: 2,
        seq: 1,
        type: 'agent_message_chunk',
        agentId: 'judge-helper-99',
        sessionId: 'sess-1',
        ts: 100,
        data: { messageId: 'm1', text: `${outputStartMarker('nonce-abc')}\n` },
      });
      emitChat({
        v: 2,
        seq: 2,
        type: 'agent_message_chunk',
        agentId: 'judge-helper-99',
        sessionId: 'sess-1',
        ts: 110,
        data: { messageId: 'm1', text: `${payload}\n${outputEndMarker('nonce-abc')}` },
      });
      emitChat({
        v: 2,
        seq: 3,
        type: 'turn_ended',
        agentId: 'judge-helper-99',
        sessionId: 'sess-1',
        turnId: 't1',
        ts: 120,
        data: { stopReason: 'end_turn' },
      });
    });

    const spawned: string[] = [];
    const res = await defaultLaunchJudgeHelper(makeLaunchReq({
      onHelperSpawned: (id) => spawned.push(id),
    }));

    expect(spawned).toEqual(['judge-helper-99']);
    expect(beginDurableCreationMock).toHaveBeenCalledWith(
      '/tmp/fake-dispatcher-helpers',
      expect.objectContaining({
        access: 'plan',
        scribe: true,
        controllerHelper: true,
        disposable: true,
      }),
      { connectToDispatcher: false },
    );
    expect(spawnAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'judge-helper-99',
        access: 'plan',
        freeAgentMode: false,
        sandbox: 'read-only',
        approvalPolicy: 'never',
      }),
    );
    expect(res.completed).toBe(true);
    expect(res.output).toMatchObject({
      headline: 'Candidate A leads',
      summary: 'Zero failures across Scribe 1.',
      playbookSteps: ['Run test gate first'],
    });
  });

  it('returns completed:false on missing/unparseable structured output instead of silently falling back', async () => {
    spawnAgentMock.mockImplementation(async () => {
      emitChat({
        v: 2,
        seq: 1,
        type: 'agent_message',
        agentId: 'judge-helper-99',
        sessionId: 'sess-1',
        ts: 100,
        data: { messageId: 'm1', text: 'Here are some free-form notes without delimiters.' },
      });
      emitChat({
        v: 2,
        seq: 2,
        type: 'turn_ended',
        agentId: 'judge-helper-99',
        sessionId: 'sess-1',
        turnId: 't1',
        ts: 120,
        data: { stopReason: 'end_turn' },
      });
    });

    const res = await defaultLaunchJudgeHelper(makeLaunchReq());
    expect(res.completed).toBe(false);
    expect(res.output).toBeUndefined();
    expect(res.error).toBe('judge_output_missing_end_delimiter');
  });

  it('refuses unsandboxed providers in defaultLaunchJudgeHelper as defense in depth', async () => {
    const res = await defaultLaunchJudgeHelper(makeLaunchReq({ provider: 'claude-code' }));
    expect(res.completed).toBe(false);
    expect(res.error).toBe('sandbox_required');
    expect(beginDurableCreationMock).not.toHaveBeenCalled();
    expect(spawnAgentMock).not.toHaveBeenCalled();
  });

  it('refuses to dispose non-scribe helpers and throws on unreadable store in defaultDisposeJudgeHelper', async () => {
    getDurableConfigMock.mockResolvedValueOnce({ id: 'regular-agent', scribe: false });
    await defaultDisposeJudgeHelper('regular-agent');
    expect(disposeHelperMock).not.toHaveBeenCalled();

    getDurableConfigMock.mockRejectedValueOnce(new Error('disk error'));
    await expect(defaultDisposeJudgeHelper('unknown-agent')).rejects.toThrow(/Cannot verify Scribe judge helper/i);
    expect(disposeHelperMock).not.toHaveBeenCalled();

    getDurableConfigMock.mockResolvedValueOnce({ id: 'judge-helper-99', scribe: true });
    isAgentRunningMock.mockReturnValueOnce(true);
    await defaultDisposeJudgeHelper('judge-helper-99');
    expect(killAgentMock).toHaveBeenCalledWith('judge-helper-99', '/tmp/fake-dispatcher-helpers');
    expect(disposeHelperMock).toHaveBeenCalledWith('/tmp/fake-dispatcher-helpers', 'judge-helper-99');
  });
});
