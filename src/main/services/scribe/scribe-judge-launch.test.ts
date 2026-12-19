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
  const controller = new AbortController();
  return {
    runId: 'syn-test-1',
    kind: 'synthesis',
    callerAgentId: 'dispatcher-1',
    workDir: '/tmp/clubhouse-scribe-judge-test',
    provider: 'codex-cli',
    model: 'gpt-5.4-mini',
    effort: 'medium',
    access: 'plan',
    freeAgentMode: false,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    scribe: true,
    scribeJudge: true,
    scribeTargets: [],
    freshContext: true,
    outputNonce: 'nonce-abc',
    budget: { maxDurationMs: 60_000, maxTokens: 50_000 },
    prompt: 'blinded prompt',
    signal: controller.signal,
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
    checkControllerHelperLimitForMock.mockResolvedValue({ ok: true, helperCount: 0, maxHelpers: 10 });
    beginDurableCreationMock.mockResolvedValue({ done: Promise.resolve({ id: 'judge-helper-99' }) });
    isAgentRunningMock.mockReturnValue(false);
    killAgentMock.mockResolvedValue(undefined);
    disposeHelperMock.mockResolvedValue(undefined);
  });

  it('saves read-only sandbox, approvalPolicy never, scribeJudge:true, and empty scribeTargets on durable config, then collects and parses structured JSON', async () => {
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
        name: 'scribe-judge-syn-test-1',
        access: 'plan',
        sandbox: 'read-only',
        approvalPolicy: 'never',
        scribe: true,
        scribeJudge: true,
        scribeTargets: [],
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

  it('checks abort signal before spawnAgent so a late abort skips spawning completely (#4897 review #3)', async () => {
    const controller = new AbortController();
    beginDurableCreationMock.mockImplementationOnce(async () => ({
      done: new Promise((resolve) => {
        setTimeout(() => {
          controller.abort('aborted_mid_create');
          resolve({ id: 'judge-aborted-1' });
        }, 5);
      }),
    }));

    const spawned: string[] = [];
    const res = await defaultLaunchJudgeHelper(makeLaunchReq({
      signal: controller.signal,
      onHelperSpawned: (id) => spawned.push(id),
    }));

    expect(spawned).toEqual(['judge-aborted-1']);
    expect(spawnAgentMock).not.toHaveBeenCalled();
    expect(res.completed).toBe(false);
    expect(res.error).toBe('judge_aborted');
  });

  it('kills and disposes a stray process when abort lands while spawnAgent is awaiting, and defaultDisposeJudgeHelper awaits in-flight spawn (#4897 delta)', async () => {
    const controller = new AbortController();
    let releaseSpawn!: () => void;
    let processStarted = false;

    beginDurableCreationMock.mockResolvedValueOnce({ done: Promise.resolve({ id: 'judge-inflight-1' }) });
    getDurableConfigMock.mockResolvedValue({
      id: 'judge-inflight-1',
      name: 'scribe-judge-syn-test-1',
      scribe: true,
      scribeJudge: true,
    });
    isAgentRunningMock.mockImplementation(() => processStarted);
    spawnAgentMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSpawn = () => {
            processStarted = true;
            resolve();
          };
        }),
    );

    const launchPromise = defaultLaunchJudgeHelper(makeLaunchReq({ signal: controller.signal }));
    await vi.waitFor(() => {
      expect(releaseSpawn).toBeDefined();
      expect(spawnAgentMock).toHaveBeenCalledTimes(1);
    });

    // Abort while spawnAgent is still pending, and start defaultDisposeJudgeHelper immediately (as stop()/abort does).
    controller.abort('aborted_during_spawn');
    const launchRes = await launchPromise;
    expect(launchRes.completed).toBe(false);
    expect(launchRes.error).toBe('judge_aborted');

    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolve) => { releaseKill = resolve; });
    killAgentMock.mockImplementationOnce(() => killGate);
    let disposeDone = false;
    const disposePromise = defaultDisposeJudgeHelper('judge-inflight-1').then(() => {
      disposeDone = true;
    });
    try {
      // defaultDisposeJudgeHelper MUST wait for the in-flight spawn rather than seeing isAgentRunning()===false early!
      expect(getDurableConfigMock).not.toHaveBeenCalled();
      expect(disposeDone).toBe(false);

      releaseSpawn();
      await vi.waitFor(() => expect(killAgentMock).toHaveBeenCalledTimes(1));
      expect(getDurableConfigMock).not.toHaveBeenCalled();
      expect(disposeHelperMock).not.toHaveBeenCalled();
      expect(disposeDone).toBe(false);
      releaseKill();
      await disposePromise;
    } finally {
      releaseSpawn();
      releaseKill();
      await Promise.allSettled([disposePromise]);
    }
    expect(disposeDone).toBe(true);
    expect(killAgentMock).toHaveBeenCalledWith('judge-inflight-1', '/tmp/fake-dispatcher-helpers');
    expect(disposeHelperMock).toHaveBeenCalledWith('/tmp/fake-dispatcher-helpers', 'judge-inflight-1');
    expect(killAgentMock).toHaveBeenCalledTimes(2);
    expect(disposeHelperMock).toHaveBeenCalledTimes(2);
    expect(getDurableConfigMock).toHaveBeenCalledTimes(1);
    expect(disposeHelperMock.mock.invocationCallOrder[0]!).toBeLessThan(getDurableConfigMock.mock.invocationCallOrder[0]!);
  });

  it('bounds the in-flight spawn wait in defaultDisposeJudgeHelper so a stalled spawnAgent never wedges disposal (#4897 final #1)', async () => {
    const controller = new AbortController();
    beginDurableCreationMock.mockResolvedValueOnce({ done: Promise.resolve({ id: 'judge-stalled-1' }) });
    getDurableConfigMock.mockResolvedValue({
      id: 'judge-stalled-1',
      name: 'scribe-judge-syn-stalled',
      scribe: true,
      scribeJudge: true,
    });
    // Never-settling spawnAgent promise (e.g. wedged MCP bridge or Codex boot).
    spawnAgentMock.mockImplementationOnce(() => new Promise<void>(() => {}));
    disposeHelperMock.mockResolvedValueOnce({ ok: true, message: 'Deleted' });

    const launchPromise = defaultLaunchJudgeHelper(makeLaunchReq({ signal: controller.signal }));
    await vi.waitFor(() => {
      expect(spawnAgentMock).toHaveBeenCalledTimes(1);
    });
    controller.abort('aborted_stalled_spawn');
    const launchRes = await launchPromise;
    expect(launchRes.completed).toBe(false);
    expect(launchRes.error).toBe('judge_aborted');

    let scheduledWaitFn: (() => void) | null = null;
    let scheduledWaitMs = 0;
    const fakeClock = {
      setTimeout: (fn: () => void, ms: number) => {
        scheduledWaitFn = fn;
        scheduledWaitMs = ms;
        return 1;
      },
      clearTimeout: vi.fn(),
    };

    let disposeFinished = false;
    const disposePromise = defaultDisposeJudgeHelper('judge-stalled-1', {
      spawnWaitMs: 20_000,
      clock: fakeClock,
    }).then(() => {
      disposeFinished = true;
    });

    await vi.waitFor(() => {
      expect(scheduledWaitMs).toBe(20_000);
      expect(scheduledWaitFn).not.toBeNull();
    });
    expect(disposeFinished).toBe(false);

    // Firing the bounded wait timer unblocks disposal without waiting forever for spawnAgent.
    scheduledWaitFn!();
    await disposePromise;
    expect(disposeFinished).toBe(true);
    expect(disposeHelperMock).toHaveBeenCalledWith('/tmp/fake-dispatcher-helpers', 'judge-stalled-1');
  });

  it('throws on disposeHelper ok:false except Agent not found / Already deleted (#4897 final #2)', async () => {
    getDurableConfigMock.mockResolvedValue({
      id: 'judge-dispose-res',
      name: 'scribe-judge-syn-1',
      scribe: true,
      scribeJudge: true,
    });

    // Real disposal failure -> MUST throw so callers keep persisted entry for startup reaping.
    disposeHelperMock.mockResolvedValueOnce({ ok: false, message: 'worktree locked (EBUSY)' });
    await expect(defaultDisposeJudgeHelper('judge-dispose-res')).rejects.toThrow(/worktree locked/i);

    // Already gone -> treated as success.
    disposeHelperMock.mockResolvedValueOnce({ ok: false, message: 'Agent not found' });
    await expect(defaultDisposeJudgeHelper('judge-dispose-res')).resolves.toBeUndefined();

    disposeHelperMock.mockResolvedValueOnce({ ok: false, message: 'Already deleted' });
    await expect(defaultDisposeJudgeHelper('judge-dispose-res')).resolves.toBeUndefined();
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

  it('verifies a judge marker (scribeJudge or scribe-judge- prefix) and refuses to dispose regular scribes or non-scribes (#4897 review #9)', async () => {
    // Regular non-scribe agent: NOT disposed.
    getDurableConfigMock.mockResolvedValueOnce({ id: 'regular-agent', name: 'worker-1', scribe: false });
    await defaultDisposeJudgeHelper('regular-agent');
    expect(disposeHelperMock).not.toHaveBeenCalled();

    // Regular Scribe pass helper (scribe:true, NOT a judge): NOT disposed!
    getDurableConfigMock.mockResolvedValueOnce({ id: 'regular-scribe', name: 'scribe-watch-p1', scribe: true });
    await defaultDisposeJudgeHelper('regular-scribe');
    expect(disposeHelperMock).not.toHaveBeenCalled();

    // Unreadable store: throws so caller keeps persisted entry for retry.
    getDurableConfigMock.mockRejectedValueOnce(new Error('disk error'));
    await expect(defaultDisposeJudgeHelper('unknown-agent')).rejects.toThrow(/Cannot verify Scribe judge helper/i);
    expect(disposeHelperMock).not.toHaveBeenCalled();

    // Verified judge helper (scribe:true + scribeJudge:true): stopped and disposed.
    getDurableConfigMock.mockResolvedValueOnce({ id: 'judge-helper-99', name: 'scribe-judge-syn-1', scribe: true, scribeJudge: true });
    isAgentRunningMock.mockReturnValueOnce(true);
    await defaultDisposeJudgeHelper('judge-helper-99');
    expect(killAgentMock).toHaveBeenCalledWith('judge-helper-99', '/tmp/fake-dispatcher-helpers');
    expect(disposeHelperMock).toHaveBeenCalledWith('/tmp/fake-dispatcher-helpers', 'judge-helper-99');
  });
});
