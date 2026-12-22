import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentRuntime, ChatEvent, RuntimePendingSnapshot } from '../../../shared/chat';
import type { DispatcherRequest } from './dispatcher-requests';
import { _resetDispatcherDeliveryHoldForTesting, dispatcherNeedsRestart, holdDispatcherUntilRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { _resetVoiceBusyForTesting, setDesktopVoiceBusy, setGroupVoiceBusy, setOtherVoiceBusy } from '../voice/voice-busy';
import { _resetDispatcherProcessExitsForTesting, noteDispatcherProcessExit } from './dispatcher-process-exits';
import { isRestartDeclined, RestartDeclined } from './dispatcher-restart-agent';
import { _resetIdleConversationForTesting, noteIdleWorkActivity, prepareWorkAfterInactivity, WORK_CONVERSATION_IDLE_MS, type IdleConversationDeps } from './dispatcher-idle-conversation';
import { startDispatcherWorkFresh } from './dispatcher-clear-chat';
import * as agentConfig from '../agent-config';
import type { DurableAgentConfig } from '../../../shared/types';
import { RUNTIME_PREFERENCE_CASES } from './__test-utils__/runtime-preference-cases';

const h = vi.hoisted(() => ({ base: '', chatEnabled: true, providerRuntime: {} as Record<string, { mode: 'chat' | 'terminal'; driver?: string }> }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn(async () => ({ id: 'work', orchestrator: 'claude-code' })) }));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => h.chatEnabled, getSettings: () => h.providerRuntime }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => undefined }));
vi.mock('../agent-system', () => ({ isAgentStarting: () => false }));
vi.mock('../helper-activity', () => ({ hasActiveHelpers: () => false }));
vi.mock('./dispatcher-service', () => ({ getDispatcherAgentId: () => 'work' }));
vi.mock('./dispatcher-requests', () => ({ getRequests: () => [] }));
vi.mock('./dispatcher-recovery-budget', () => ({ dispatcherRecoveryBudget: { blocked: () => false } }));
vi.mock('./dispatcher-clear-chat', () => ({ startDispatcherWorkFresh: vi.fn(async () => 'now') }));

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-idle-conversation-'));
afterAll(() => fs.rmSync(h.base, { recursive: true, force: true }));
beforeEach(async () => {
  await _resetIdleConversationForTesting();
  _resetVoiceBusyForTesting();
  _resetDispatcherDeliveryHoldForTesting();
  _resetDispatcherProcessExitsForTesting();
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  vi.clearAllMocks();
  h.chatEnabled = true;
  h.providerRuntime = {};
  fs.rmSync(path.join(h.base, 'dispatcher-work-activity.json'), { force: true });
});
afterEach(async () => {
  await _resetIdleConversationForTesting();
  _resetVoiceBusyForTesting();
  _resetDispatcherDeliveryHoldForTesting();
  _resetDispatcherProcessExitsForTesting();
  vi.useRealTimers();
});

function fixture() {
  const pending: RuntimePendingSnapshot = { pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false, inFlightToolCount: 0 };
  let busy = false;
  const rt = { kind: 'chat', getState: () => 'idle', getPendingSnapshot: () => pending, hasPendingWork: () => busy } as unknown as AgentRuntime;
  const startFresh = vi.fn(async (guard: () => void) => guard());
  const commitRollover = vi.fn(async () => {});
  const deps: IdleConversationDeps = { now: Date.now, lastActivity: () => Date.now() - WORK_CONVERSATION_IDLE_MS,
    runtimeOf: () => rt, hasHelpers: () => false, requests: () => [], isStarting: () => false, isChatMode: async () => true,
    liveQuiet: () => true, startFresh, commitRollover, recoveryAllowed: () => true };
  return { deps, pending, rt, startFresh, commitRollover, busy: () => { busy = true; } };
}
const request = (status: DispatcherRequest['status'], turn: DispatcherRequest['turn'], id = 'other') => ({ id, status, turn } as DispatcherRequest);

describe('a new work conversation after a quiet day', () => {
  it('uses the same host Restart path before the next delivery and never clears or restarts the chat', async () => {
    const f = fixture(); f.deps.startFresh = undefined; f.deps.runtimeOf = () => undefined;
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(true);
    expect(startDispatcherWorkFresh).toHaveBeenCalledExactlyOnceWith('inactive', expect.objectContaining({ recoverStoppedWork: true, assertAuthorized: expect.any(Function), holdDeliveries: expect.any(Function) }));
    expect(f.commitRollover).toHaveBeenCalledBefore(vi.mocked(startDispatcherWorkFresh));
  });
  it('renews a live conversation only with affirmative quiet evidence', async () => {
    const f = fixture(); expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(true);
    expect(f.startFresh).toHaveBeenCalledTimes(1);
    const unknown = fixture(); unknown.deps.liveQuiet = () => false;
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, unknown.deps)).toBe(false);
  });
  it('does not renew a recent conversation or one with no reliable inactivity clock', async () => {
    const f = fixture(); f.deps.lastActivity = () => Date.now() - WORK_CONVERSATION_IDLE_MS + 1;
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    f.deps.lastActivity = () => undefined;
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.startFresh).not.toHaveBeenCalled();
  });
  it.each(['pending-work', 'queued', 'active-turn', 'permission', 'question', 'tool', 'helper', 'waiting-user', 'under-way', 'already-starting', 'budget-blocked', 'voice-call'] as const)('never renews with %s', async (state) => {
    const f = fixture();
    switch (state) {
      case 'pending-work': f.busy(); break;
      case 'queued': f.pending.queuedMessages.push({ messageId: 'queued', source: 'mcp', queuedAt: Date.now(), text: 'made up' }); break;
      case 'active-turn': f.pending.hasActiveTurn = true; break;
      case 'permission': f.pending.pendingPermissionIds.push('approval'); break;
      case 'question': f.pending.pendingQuestionIds.push('question'); break;
      case 'tool': f.pending.inFlightToolCount = 1; break;
      case 'helper': f.deps.hasHelpers = () => true; break;
      case 'waiting-user': f.deps.requests = () => [request('waiting_user', 'past')]; break;
      case 'under-way': f.deps.requests = () => [request('under_way', 'past')]; break;
      case 'already-starting': f.deps.isStarting = () => true; break;
      case 'budget-blocked': f.deps.recoveryAllowed = () => false; break;
      case 'voice-call': f.deps.voiceCallActive = () => true; break;
    }
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.startFresh).not.toHaveBeenCalled(); expect(f.commitRollover).not.toHaveBeenCalled();
  });
  it.each(['desktop', 'annex', 'group'] as const)('never renews during an active %s voice call (#5929)', async (voiceKind) => {
    if (voiceKind === 'desktop') setDesktopVoiceBusy(() => true);
    if (voiceKind === 'annex') setOtherVoiceBusy(() => true);
    if (voiceKind === 'group') setGroupVoiceBusy(() => true);
    const f = fixture();
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.startFresh).not.toHaveBeenCalled(); expect(f.commitRollover).not.toHaveBeenCalled();
  });
  it('returns false cleanly without throwing if a voice call starts while the inactivity boundary is being saved', async () => {
    const f = fixture();
    f.commitRollover.mockImplementationOnce(async () => { setDesktopVoiceBusy(() => true); });
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.startFresh).not.toHaveBeenCalled();
  });
  it('returns false cleanly on RestartDeclined or a sleeping terminal-mode controller, and rechecks holds after saving', async () => {
    const declined = fixture();
    declined.startFresh.mockRejectedValueOnce(new RestartDeclined('New work arrived'));
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, declined.deps)).toBe(false);

    const terminal = fixture();
    terminal.deps.runtimeOf = () => undefined;
    terminal.deps.isChatMode = async () => false;
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, terminal.deps)).toBe(false);
    expect(terminal.commitRollover).not.toHaveBeenCalled();
    expect(terminal.startFresh).not.toHaveBeenCalled();

    const heldDuringSave = fixture();
    heldDuringSave.deps.recoveryAllowed = undefined;
    heldDuringSave.commitRollover.mockImplementationOnce(async () => { holdDispatcherUntilRestart('work'); });
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, heldDuringSave.deps)).toBe(false);
    expect(heldDuringSave.startFresh).not.toHaveBeenCalled();
  });
  it('returns false cleanly on pre-stop QuietRolloverAborted or RestartDeclined without latching a hold, but rethrows if a post-stop hold was latched', async () => {
    // Pre-stop QuietRolloverAborted extends RestartDeclined and never latches dispatcherNeedsRestart.
    const preStopAbort = fixture();
    let seenError: unknown;
    preStopAbort.startFresh.mockImplementationOnce(async (assertQuiet) => {
      preStopAbort.pending.pendingPermissionIds.push('late-approval');
      try { assertQuiet(); } catch (err) { seenError = err; throw err; }
    });
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, preStopAbort.deps)).toBe(false);
    expect(isRestartDeclined(seenError)).toBe(true);
    expect(dispatcherNeedsRestart('work')).toBe(false);

    // Post-stop abort/failure where dispatcherNeedsRestart was latched must propagate so delivery refuses.
    const postStopHold = fixture();
    postStopHold.startFresh.mockImplementationOnce(async (assertQuiet) => {
      holdDispatcherUntilRestart('work');
      postStopHold.pending.pendingPermissionIds.push('post-stop-approval');
      assertQuiet();
    });
    await expect(prepareWorkAfterInactivity('work', 'incoming', false, postStopHold.deps)).rejects.toThrow('New work arrived');
    expect(dispatcherNeedsRestart('work')).toBe(true);
  });
  it('propagates admission revocation so delivery can refuse cleanly without latching a hold', async () => {
    const f = fixture();
    f.deps.assertAdmission = () => { throw new Error('The connection was revoked before delivery.'); };
    await expect(prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).rejects.toThrow('revoked');
    expect(f.commitRollover).not.toHaveBeenCalled();
    expect(f.startFresh).not.toHaveBeenCalled();
    expect(dispatcherNeedsRestart('work')).toBe(false);
  });
  it('never renews while manual Restart is needed or an unexpected process loss is recorded', async () => {
    const held = fixture(); held.deps.recoveryAllowed = undefined;
    holdDispatcherUntilRestart('work');
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, held.deps)).toBe(false);
    _resetDispatcherDeliveryHoldForTesting();
    const lost = fixture(); lost.deps.runtimeOf = () => undefined;
    noteDispatcherProcessExit({ v: 2, agentId: 'work', sessionId: 's', seq: 1, ts: Date.now(), type: 'session_ended', data: { reason: 'error', processExitConfirmed: false } } as unknown as ChatEvent);
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, lost.deps)).toBe(false);
    expect(held.startFresh).not.toHaveBeenCalled(); expect(lost.startFresh).not.toHaveBeenCalled();
  });
  it('excludes only the incoming unsent request, and defers for another queued delivery', async () => {
    const f = fixture(); f.deps.requests = () => [request('under_way', 'sending', 'incoming')];
    expect(await prepareWorkAfterInactivity('work', 'incoming', true, f.deps)).toBe(false);
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(true);
  });
  it('returns false cleanly if a permission arrives while the inactivity boundary is being saved', async () => {
    const f = fixture(); f.commitRollover.mockImplementationOnce(async () => { f.pending.pendingPermissionIds.push('new-approval'); });
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.startFresh).not.toHaveBeenCalled();
  });
  it('keeps the old conversation if the inactivity boundary cannot be saved', async () => {
    const f = fixture(); f.commitRollover.mockRejectedValueOnce(new Error('Disk unavailable'));
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.startFresh).not.toHaveBeenCalled();
  });
  it('persists actual activity and the rollover boundary across relaunches without repeating it', async () => {
    noteIdleWorkActivity({ type: 'turn_ended', agentId: 'work' } as ChatEvent);
    await _resetIdleConversationForTesting();
    vi.setSystemTime(Date.now() + WORK_CONVERSATION_IDLE_MS);
    const f = fixture(); f.deps.lastActivity = undefined; f.deps.commitRollover = undefined; f.deps.runtimeOf = () => undefined;
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(true);
    await _resetIdleConversationForTesting();
    expect(await prepareWorkAfterInactivity('work', 'next', false, f.deps)).toBe(false);
    expect(f.startFresh).toHaveBeenCalledTimes(1);
  });
});

describe('a sleeping controller’s saved Chat / CLI preference (#5462)', () => {
  const sleeping = () => {
    const f = fixture(); f.deps.runtimeOf = () => undefined; f.deps.isChatMode = undefined;
    return f;
  };
  const saved = (config: Partial<DurableAgentConfig>) => vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ id: 'work', ...config } as DurableAgentConfig);

  it.each(RUNTIME_PREFERENCE_CASES)('renews only a chat controller: $name', async ({ provider, runtimeMode, chatEnabled, providerRuntime, mode }) => {
    h.chatEnabled = chatEnabled; h.providerRuntime = providerRuntime;
    saved({ orchestrator: provider, runtimeMode });
    const f = sleeping();
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(mode === 'chat');
    expect(f.startFresh).toHaveBeenCalledTimes(mode === 'chat' ? 1 : 0);
    expect(agentConfig.getDurableConfig).toHaveBeenCalledWith(expect.any(String), 'work', { forLaunch: true });
  });
  it('reads the claude-code setting when no CLI is saved', async () => {
    h.providerRuntime = { 'claude-code': { mode: 'terminal' } };
    saved({});
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, sleeping().deps)).toBe(false);
  });
  it('keeps the conversation when the saved config cannot be read', async () => {
    vi.mocked(agentConfig.getDurableConfig).mockRejectedValueOnce(new Error('unreadable'));
    const f = sleeping();
    expect(await prepareWorkAfterInactivity('work', 'incoming', false, f.deps)).toBe(false);
    expect(f.commitRollover).not.toHaveBeenCalled();
  });
});
