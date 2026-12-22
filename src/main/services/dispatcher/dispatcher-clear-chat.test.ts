import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ base: '' }));

vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('../agent-config', () => ({
  updateSessionId: vi.fn(async () => undefined),
  quarantineSession: vi.fn(async () => true),
  getDurableConfig: vi.fn(async () => ({ id: 'work', lastSessionId: 'saved-native' })),
}));
vi.mock('../agent-runtime/stale-session', () => ({ noteNextStartNotice: vi.fn() }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({ holdDispatcherDeliveries: async (_id: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('../agent-system', () => ({ isAgentStarting: () => false, isAgentRunning: vi.fn(() => false) }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: vi.fn(() => undefined) }));
vi.mock('./dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'chat',
  getDispatcherAgentId: () => 'work',
  prepareDispatcherSessionStart: vi.fn(async () => undefined),
  defaultDispatcherOrchestrator: () => 'claude-code',
  wakeDispatcherController: vi.fn(async () => undefined),
}));

import * as agentConfig from '../agent-config';
import { getAgentRuntime } from '../agent-runtime';
import { agentRegistry } from '../agent-registry';
import { _resetDispatcherProcessExitsForTesting, noteDispatcherProcessExit } from './dispatcher-process-exits';
import { AUTO_RESTART_LIMIT, dispatcherRecoveryBudget } from './dispatcher-recovery-budget';
import { _resetDispatcherDeliveryHoldForTesting, dispatcherNeedsRestart, holdDispatcherUntilRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import * as restartHost from './dispatcher-restart-agent';
import * as staleSession from '../agent-runtime/stale-session';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { FakeChatDriver } from '../agent-runtime/fake-chat-driver';
import { _resetDispatcherRequestsForTesting, beginRequest, beginWorkRequestRecovery, checkRequestTimeouts, getRequest, holdQueuedRequestsForRecovery, noteHandedOff, noteWorkEvent, requestDeadline, REQUEST_TIMEOUT_MS, setRequestEndedHandler, withdrawRequest, workTurnMark } from './dispatcher-requests';
import type { ChatEvent } from '../../../shared/chat';
import { clearDispatcherChat, getClearChatGeneration, startDispatcherFresh, startDispatcherWorkFresh } from './dispatcher-clear-chat';
import { getDispatcherChatPath, getDispatcherMemoryPath, getDispatcherPath } from './dispatcher-paths';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-clear-chat-test-'));
afterAll(async () => { await _resetDispatcherRequestsForTesting(); fs.rmSync(h.base, { recursive: true, force: true }); });

/** Every file under a folder with its content, to compare before and after. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = `${fs.statSync(full).mtimeMs}:${fs.readFileSync(full, 'utf8')}`;
    }
  };
  walk(dir);
  return out;
}

const memory = () => getDispatcherMemoryPath();
const newsFile = () => path.join(h.base, 'dispatcher-news.json');

beforeEach(async () => {
  await _resetDispatcherRequestsForTesting();
  _resetDispatcherProcessExitsForTesting();
  _resetDispatcherDeliveryHoldForTesting();
  await dispatcherRecoveryBudget.reset();
  fs.rmSync(path.join(h.base, 'dispatcher-requests.json'), { force: true });
  vi.clearAllMocks();
  fs.rmSync(memory(), { recursive: true, force: true });
  for (const sub of ['agents', 'timeline', 'topics']) fs.mkdirSync(path.join(memory(), sub), { recursive: true });
  fs.writeFileSync(path.join(memory(), 'index.md'), '# Index\n- agents/webapp-lead.md\n');
  fs.writeFileSync(path.join(memory(), 'agents', 'webapp-lead.md'), '## Card\nOwns checkout.\n');
  fs.writeFileSync(path.join(memory(), 'timeline', '2026-11-08.md'), '- 09:00 checkout fixed\n');
  fs.writeFileSync(path.join(memory(), 'topics', 'release.md'), 'Status: confirmed\n');
  fs.writeFileSync(newsFile(), JSON.stringify({ held: [{ text: 'Lint is green.', at: 1 }], shown: [] }));
});

describe('Clear chat', () => {
  it('starts a running chat\'s new conversation at once, with a fresh start, and leaves memory and held news alone', async () => {
    const before = snapshot(memory());
    const news = fs.readFileSync(newsFile(), 'utf8');
    const order: string[] = [];
    const result = await clearDispatcherChat({
      isRunning: () => true,
      prepareStart: async (dir, id) => { order.push(`prepare:${dir === getDispatcherChatPath()}:${id}`); },
      clearContext: async (id) => { order.push(`clear:${id}`); },
    });
    expect(result).toEqual({ cleared: 'now' });
    expect(order).toEqual(['prepare:true:chat', 'clear:chat']);
    expect(snapshot(memory())).toEqual(before);
    expect(fs.readFileSync(newsFile(), 'utf8')).toBe(news);
    expect(agentConfig.updateSessionId).not.toHaveBeenCalled();
  });

  it('makes a sleeping chat start fresh at its next wake, and leaves memory alone', async () => {
    const before = snapshot(memory());
    const result = await clearDispatcherChat();
    expect(result).toEqual({ cleared: 'next_start' });
    expect(agentConfig.updateSessionId).toHaveBeenCalledWith(getDispatcherChatPath(), 'chat', null);
    expect(snapshot(memory())).toEqual(before);
  });

  it('says so when a running chat has no runtime to clear', async () => {
    await expect(clearDispatcherChat({ isRunning: () => true, prepareStart: async () => undefined })).rejects.toThrow(/can't be cleared/);
  });

  it('counts every clear, running or sleeping, so a confirmation read before one goes stale (#3206)', async () => {
    const before = getClearChatGeneration();
    await clearDispatcherChat({ isRunning: () => false, forgetSession: async () => {} });
    await clearDispatcherChat({ isRunning: () => true, prepareStart: async () => {}, clearContext: async () => {} });
    expect(getClearChatGeneration()).toBe(before + 2);
  });
  it('refuses before the Dispatcher is set up', async () => {
    await expect(clearDispatcherChat({ chatAgentId: () => null })).rejects.toThrow(/not set up/);
  });
});


const emptyRecovery = () => ({ restoredMessageIds: [], unknownMessageIds: [], restoredTaskIds: [], unknownTaskIds: [], withdrawnApprovalCount: 0 });
const event = (type: ChatEvent['type'], data: unknown) => ({ type, data, agentId: 'work', sessionId: 'old', ts: Date.now(), seq: 1 } as ChatEvent);

describe('one Dispatcher restart', () => {
  afterEach(() => { vi.useRealTimers(); vi.mocked(getAgentRuntime).mockReturnValue(undefined); });

  it.each(['work', 'both'] as const)('repairs both processes for %s, resumes the same chat, and never clears it', async (scope) => {
    const order: string[] = [];
    const keptMemory = snapshot(memory());
    const keptNews = fs.readFileSync(newsFile(), 'utf8');
    const restartChat = vi.fn(async () => { order.push('resume:chat'); });
    const clearContext = vi.fn();
    const notices: string[] = [];
    const result = await startDispatcherFresh(scope, {
      isRunning: () => true, workSessionId: async () => 'old-work',
      prepareStart: async () => { order.push('prepare'); },
      restartWork: async () => { order.push('fresh:work'); return emptyRecovery(); },
      quarantine: async () => { order.push('quarantine'); }, restartChat, clearContext,
      addNotice: async (id, notice) => { if (id === 'chat') notices.push(notice.message); },
    });
    expect(result).toEqual(scope === 'both' ? { work: 'now', chat: 'now' } : { work: 'now' });
    expect(order).toEqual(['prepare', 'fresh:work', 'quarantine', 'resume:chat']);
    expect(clearContext).not.toHaveBeenCalled();
    expect(snapshot(memory())).toEqual(keptMemory);
    expect(fs.readFileSync(newsFile(), 'utf8')).toBe(keptNews);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('Your chat and its context are kept.');
    expect(agentConfig.updateSessionId).not.toHaveBeenCalledWith(getDispatcherChatPath(), 'chat', null);
  });

  it('only restarts work automatically, leaving an active chat turn alone', async () => {
    const restartChat = vi.fn();
    await startDispatcherFresh('work', { isRunning: () => true, restartChat,
      prepareStart: async () => {}, restartWork: async () => emptyRecovery(), addNotice: async () => {},
    }, 'repeated_failures');
    expect(restartChat).not.toHaveBeenCalled();
  });

  it('reports failed resume and retains the saved conversation, with no empty fallback', async () => {
    await expect(startDispatcherFresh('work', { isRunning: (id) => id === 'chat',
      restartChat: async () => { throw new Error('Could not resume saved conversation'); },
    })).rejects.toThrow('Could not resume');
    expect(agentConfig.updateSessionId).not.toHaveBeenCalledWith(getDispatcherChatPath(), 'chat', null);
  });

  it('leaves sleeping agents asleep and accepts the phone legacy both wire scope', async () => {
    const restartChat = vi.fn();
    expect(await startDispatcherFresh('both', { isRunning: () => false, restartChat })).toEqual({ work: 'next_start', chat: 'next_start' });
    expect(restartChat).not.toHaveBeenCalled();
    expect(agentConfig.quarantineSession).toHaveBeenCalledWith(getDispatcherPath(), 'work', 'saved-native');
    expect(staleSession.noteNextStartNotice).toHaveBeenCalledWith('chat', expect.objectContaining({ code: 'dispatcher_work_started_fresh' }));
  });

  it('continues queued requests in order, never replays unknown ones, and emits one combined update', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const make = (text: string) => {
      const begun = beginRequest(text);
      if (begun.kind !== 'new') throw new Error(begun.kind);
      noteHandedOff(begun.request.id, 'queued', workTurnMark());
      return begun.request.id;
    };
    const accepted = make('May have run');
    noteWorkEvent(event('turn_started', { trigger: 'prompt' }));
    const first = make('First queued');
    const second = make('Second queued from another computer');
    const perRequest = vi.fn();
    setRequestEndedHandler(perRequest);
    const notices: string[] = [];
    const sent: string[] = [];
    await startDispatcherFresh('work', { isRunning: () => true, prepareStart: async () => {}, restartChat: async () => {},
      restartWork: async () => {
        // The provider's cancellation/end during replacement must not kill its unsent queue.
        noteWorkEvent(event('turn_ended', { stopReason: 'cancelled' }));
        noteWorkEvent(event('session_ended', { reason: 'stopped' }));
        sent.push('first-message', 'second-message');
        return { ...emptyRecovery(), restoredMessageIds: [...sent], restoredTaskIds: [first, second], unknownMessageIds: ['accepted-message'], unknownTaskIds: [accepted], withdrawnApprovalCount: 1 };
      }, addNotice: async (id, notice) => { if (id === 'chat') notices.push(notice.message); },
    });
    expect(sent).toEqual(['first-message', 'second-message']);
    expect(getRequest(first)).toMatchObject({ status: 'under_way', turn: 'awaiting' });
    expect(getRequest(second)).toMatchObject({ status: 'under_way', turn: 'awaiting' });
    expect(getRequest(accepted)?.status).toBe('failed');
    expect(perRequest).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('unknown outcome and was not repeated');
    expect(notices[0]).toContain('Queued messages continue in order only if their sender is still allowed and Restart succeeds within 30 minutes');
    expect(notices[0]).toContain('Pending approvals and questions were withdrawn');
  });

  it('coalesces repeated clicks into one full restart including chat resume and notice', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const restartWork = vi.fn(async () => { await gate; return emptyRecovery(); });
    const restartChat = vi.fn(async () => {});
    const deps = { isRunning: () => true, prepareStart: async () => {}, restartWork, restartChat, addNotice: async () => {} };
    const a = startDispatcherFresh('work', deps), b = startDispatcherFresh('work', deps);
    release();
    await Promise.all([a, b]);
    expect(restartWork).toHaveBeenCalledTimes(1);
    expect(restartChat).toHaveBeenCalledTimes(1);
  });

  it('failed close keeps request and queue custody with no quarantine or false cancellation', async () => {
    const begun = beginRequest('Keep me');
    if (begun.kind !== 'new') throw new Error(begun.kind);
    noteHandedOff(begun.request.id, 'queued', workTurnMark());
    await expect(startDispatcherWorkFresh('user', { isRunning: () => true, prepareStart: async () => {},
      restartWork: async () => { throw new Error('Close refused'); },
    })).rejects.toThrow('Close refused');
    expect(agentConfig.quarantineSession).not.toHaveBeenCalled();
    expect(getRequest(begun.request.id)?.status).toBe('under_way');
  });

  it('starts the saved provider without clearing queued input through the old clear-context path', async () => {
    const restartWork = vi.fn(async () => emptyRecovery());
    await startDispatcherWorkFresh('user', { isRunning: () => true, runningProvider: () => 'claude-code',
      savedProvider: async () => 'codex-cli', restartWork, prepareStart: async () => {},
    });
    expect(restartWork).toHaveBeenCalledWith('work');
    expect(agentConfig.quarantineSession).toHaveBeenCalledTimes(1);
  });

  it('checks saved policy and remote authorization before mutation', async () => {
    const quarantine = vi.fn();
    await expect(startDispatcherWorkFresh('user', { verifyPolicy: async () => { throw new Error('Cannot verify saved execution policy'); }, quarantine })).rejects.toThrow('Cannot verify');
    let allowed = true;
    await expect(startDispatcherFresh('work', { isRunning: () => false, quarantine,
      workSessionId: async () => { allowed = false; return 'old-session'; },
      assertAuthorized: () => { if (!allowed) throw new Error('revoked'); },
    })).rejects.toThrow('revoked');
    expect(quarantine).not.toHaveBeenCalled();
  });
});

describe('the inspector session start (#3912)', () => {
  const runtimeClear = vi.fn(async () => undefined);

  function registeredAt(id: string, at: number): void {
    vi.setSystemTime(at);
    agentRegistry.register(id, { projectPath: id === 'chat' ? getDispatcherChatPath() : getDispatcherPath(), orchestrator: 'claude-code', runtime: 'chat' });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(getAgentRuntime).mockReturnValue({ clearContext: runtimeClear } as unknown as ReturnType<typeof getAgentRuntime>);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(getAgentRuntime).mockReturnValue(undefined);
    agentRegistry.untrack('chat');
    agentRegistry.untrack('work');
  });

  it('moves to the clear when a running chat is cleared in place', async () => {
    registeredAt('chat', 1_000);
    expect(agentRegistry.conversationStartedAt('chat')).toBe(1_000);
    vi.setSystemTime(9_000);
    await expect(clearDispatcherChat({ isRunning: () => true, prepareStart: async () => undefined, runningProvider: () => 'claude-code' }))
      .resolves.toEqual({ cleared: 'now' });
    expect(runtimeClear).toHaveBeenCalledTimes(1);
    expect(agentRegistry.conversationStartedAt('chat')).toBe(9_000);
  });

  it('moves the work conversation start after a successful host replacement', async () => {
    registeredAt('work', 2_000);
    vi.setSystemTime(7_000);
    await startDispatcherWorkFresh('user', { isRunning: () => true, workSessionId: async () => null,
      prepareStart: async () => {}, restartWork: async () => emptyRecovery(), addNotice: async () => {},
    });
    expect(agentRegistry.conversationStartedAt('work')).toBe(7_000);
    expect(runtimeClear).not.toHaveBeenCalled();
  });

  it('stays at the spawn when the clear fails', async () => {
    registeredAt('chat', 1_000);
    runtimeClear.mockRejectedValueOnce(new Error('busy'));
    vi.setSystemTime(9_000);
    await expect(clearDispatcherChat({ isRunning: () => true, prepareStart: async () => undefined, runningProvider: () => 'claude-code' })).rejects.toThrow('busy');
    expect(agentRegistry.conversationStartedAt('chat')).toBe(1_000);
  });
});


describe('a saved provider the running session isn\'t on (#3191)', () => {
  /** A chat on Claude Code with Codex saved for its next start. A stop really stops it. */
  function moved(order: string[] = []) {
    const running = new Set(['chat']);
    const deps = {
      runningProvider: (id: string) => (running.has(id) ? 'claude-code' : undefined),
      savedProvider: async () => 'codex-cli',
      isRunning: (id: string) => running.has(id),
      stopRunning: vi.fn(async (dir: string, id: string, provider: string) => {
        order.push(`stop:${dir === (id === 'chat' ? getDispatcherChatPath() : getDispatcherPath())}:${id}:${provider}`);
        running.delete(id);
      }),
      prepareStart: vi.fn(async (_dir: string, id: string) => { order.push(`prepare:${id}`); }),
      clearContext: vi.fn(async () => undefined),
      forgetSession: vi.fn(async (_dir: string, id: string) => { order.push(`forget:${id}`); }),
    };
    return { deps, running, order };
  }

  it('stops a running chat on its old provider instead of clearing it there, writing nothing before it has stopped', async () => {
    const { deps, order } = moved();
    const result = await clearDispatcherChat(deps);
    expect(result).toEqual({ cleared: 'next_start' });
    // Its next start prepares it, as any start does.
    expect(order).toEqual(['stop:true:chat:claude-code', 'forget:chat']);
    expect(deps.clearContext).not.toHaveBeenCalled();
  });

  it('leaves a chat whose stop fails as it was: nothing prepared, its resume id kept', async () => {
    const { deps } = moved();
    deps.stopRunning.mockRejectedValueOnce(new Error('Could not stop it.'));
    await expect(clearDispatcherChat(deps)).rejects.toThrow('Could not stop it.');
    expect(deps.prepareStart).not.toHaveBeenCalled();
    expect(deps.forgetSession).not.toHaveBeenCalled();
  });

  it('clears a running chat in place when it already runs on its saved provider', async () => {
    const { deps } = moved();
    const result = await clearDispatcherChat({ ...deps, savedProvider: async () => 'claude-code' });
    expect(result).toEqual({ cleared: 'now' });
    expect(deps.stopRunning).not.toHaveBeenCalled();
    expect(deps.clearContext).toHaveBeenCalledWith('chat');
  });

});

describe('strict verification before Dispatcher lifecycle writes (#3686)', () => {
  it.each(['sleeping-chat', 'running-work', 'sleeping-work'] as const)('refuses %s before recovery, session changes or preparation', async (mode) => {
    const verifyPolicy = vi.fn().mockRejectedValue(new Error('Cannot verify the saved execution policy'));
    const workSessionId = vi.fn(async () => 'old-native');
    const quarantine = vi.fn();
    const forgetSession = vi.fn();
    const prepareStart = vi.fn();
    const deps = { verifyPolicy, workSessionId, quarantine, forgetSession, prepareStart, isRunning: () => mode === 'running-work' };
    await expect(mode === 'sleeping-chat' ? clearDispatcherChat(deps) : startDispatcherWorkFresh('user', deps)).rejects.toThrow('Cannot verify');
    expect(workSessionId).not.toHaveBeenCalled();
    expect(quarantine).not.toHaveBeenCalled();
    expect(forgetSession).not.toHaveBeenCalled();
    expect(prepareStart).not.toHaveBeenCalled();
  });
});


it('forgets a sleeping work resume id only when no conversation exists', async () => {
  const forgetSession = vi.fn(async () => {});
  await startDispatcherWorkFresh('user', { isRunning: () => false, workSessionId: async () => null, forgetSession });
  expect(forgetSession).toHaveBeenCalledWith(getDispatcherPath(), 'work');
  expect(agentConfig.quarantineSession).not.toHaveBeenCalled();
});

it('refuses Restart before the Dispatcher exists', async () => {
  await expect(startDispatcherFresh('work', { workAgentId: () => null })).rejects.toThrow('not set up');
});

describe('held request accounting', () => {
  afterEach(() => vi.useRealTimers());
  it('does not time out or invite a second copy while queued input waits for Restart', () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_800_000_000_000);
    const begun = beginRequest('Queued work'); if (begun.kind !== 'new') throw new Error(begun.kind);
    noteHandedOff(begun.request.id, 'queued', workTurnMark()); holdQueuedRequestsForRecovery();
    vi.setSystemTime(Date.now() + REQUEST_TIMEOUT_MS + 1); checkRequestTimeouts();
    expect(getRequest(begun.request.id)).toMatchObject({ status: 'under_way', recoveryHeld: true });
    expect(beginRequest('Queued work', Date.now(), begun.request.id).kind).toBe('already');
    const recovery = beginWorkRequestRecovery(); recovery.finish([begun.request.id], []);
    expect(getRequest(begun.request.id)?.recoveryHeld).toBeUndefined();
    expect(requestDeadline(getRequest(begun.request.id)!)).toBe(Date.now() + REQUEST_TIMEOUT_MS);
  });
  it('keeps an unknown-outcome record when a late failed send tries to withdraw it', () => {
    const begun = beginRequest('Possibly accepted'); if (begun.kind !== 'new') throw new Error(begun.kind);
    beginWorkRequestRecovery().finish([], [begun.request.id]);
    withdrawRequest(begun);
    expect(getRequest(begun.request.id)).toMatchObject({ status: 'failed', outcomeUnknown: true });
  });
});

it('combines partial restart failure and unknown work into one notice, and says the unknown outcome only once', async () => {
  const notices: Array<{ code: string; message: string }> = [];
  const result = { ...emptyRecovery(), unknownMessageIds: ['partial-failure-input'] };
  const deps = { isRunning: () => true, prepareStart: async () => {}, restartWork: async () => result,
    restartChat: vi.fn(async () => { throw new Error('Saved chat unavailable'); }),
    addNotice: async (id: string, notice: { code: string; message: string }) => { if (id === 'chat') notices.push(notice); },
  };
  await expect(startDispatcherFresh('work', deps)).rejects.toThrow('Saved chat unavailable');
  expect(notices).toHaveLength(1); expect(notices[0].code).toBe('dispatcher_restart_needed');
  expect(notices[0].message).toContain('unknown outcome and was not repeated');
  await startDispatcherFresh('work', { ...deps, restartChat: async () => {} });
  expect(notices).toHaveLength(2); expect(notices[1].message).not.toContain('unknown outcome');
});

it('ends accepted work honestly even when the old process exited but its replacement did not start', async () => {
  const unknown = beginRequest('Accepted before failed wake'); if (unknown.kind !== 'new') throw new Error(unknown.kind);
  noteHandedOff(unknown.request.id, 'prompt', workTurnMark());
  const queued = beginRequest('Queued before failed wake'); if (queued.kind !== 'new') throw new Error(queued.kind);
  noteHandedOff(queued.request.id, 'queued', workTurnMark());
  const held = vi.spyOn(restartHost, 'heldDurableRestartResult').mockReturnValueOnce({ ...emptyRecovery(), conversationKept: false,
    exitConfirmed: true, unknownTaskIds: [unknown.request.id], unknownMessageIds: ['failed-wake-input'], restoredTaskIds: [queued.request.id], restoredMessageIds: ['held-queue'],
  });
  const notices: string[] = [];
  await expect(startDispatcherFresh('work', { isRunning: () => true, prepareStart: async () => {},
    restartWork: async () => { throw new Error('Replacement failed'); }, restartChat: async () => {},
    addNotice: async (id, notice) => { if (id === 'chat') notices.push(notice.message); },
  })).rejects.toThrow('Replacement failed');
  expect(getRequest(unknown.request.id)).toMatchObject({ status: 'failed', outcomeUnknown: true });
  expect(getRequest(queued.request.id)).toMatchObject({ status: 'under_way', recoveryHeld: true });
  expect(notices).toHaveLength(1); expect(notices[0]).toContain('unknown outcome');
  held.mockRestore();
});

it('does not automatically launch a retired conversation without a live stop handle', async () => {
  await expect(startDispatcherWorkFresh('repeated_failures', { isRunning: () => false })).rejects.toThrow('could not confirm exit');
  expect(agentConfig.quarantineSession).not.toHaveBeenCalled();
});

it('shares a failed Restart across repeated clicks, repairs the chat once, and permits a later attempt', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const restartWork = vi.fn(async () => { await gate; throw new Error('Stop not confirmed'); });
  const restartChat = vi.fn(async () => {});
  const deps = { isRunning: () => true, prepareStart: async () => {}, restartWork, restartChat, addNotice: async () => {} };
  const a = startDispatcherFresh('work', deps), b = startDispatcherFresh('work', deps);
  release();
  const results = await Promise.allSettled([a, b]);
  expect(results.every((result) => result.status === 'rejected')).toBe(true);
  expect(restartWork).toHaveBeenCalledTimes(1); expect(restartChat).toHaveBeenCalledTimes(1);
  await startDispatcherFresh('work', { ...deps, restartWork: async () => emptyRecovery() });
  expect(restartChat).toHaveBeenCalledTimes(2);
});

it('starts the request clock when a delivery held outside the runtime is finally admitted', () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_800_000_000_000);
  const begun = beginRequest('Waiting at delivery gate'); if (begun.kind !== 'new') throw new Error(begun.kind);
  const mark = workTurnMark(); holdQueuedRequestsForRecovery();
  vi.setSystemTime(Date.now() + REQUEST_TIMEOUT_MS + 1);
  noteHandedOff(begun.request.id, 'prompt', mark);
  expect(getRequest(begun.request.id)?.recoveryHeld).toBeUndefined();
  expect(requestDeadline(getRequest(begun.request.id)!)).toBe(Date.now() + REQUEST_TIMEOUT_MS);
  vi.useRealTimers();
});

it.each(['work', 'chat'] as const)('keeps main terminal behaviour for a terminal %s without holding its inbox', async terminalRole => {
  const clearContext = vi.fn(async () => {}), restartChat = vi.fn(async () => emptyRecovery()), restartWork = vi.fn(async () => emptyRecovery());
  vi.mocked(getAgentRuntime).mockImplementation(id => id === terminalRole ? ({ kind: 'pty', getNativeSessionId: () => 'terminal-session' } as unknown as ReturnType<typeof getAgentRuntime>) : undefined);
  const messages: string[] = [];
  try {
    const result = await startDispatcherFresh('both', { isRunning: () => true, clearContext, restartChat, restartWork, prepareStart: async () => {},
      addNotice: async (id, notice) => { if (id === 'chat') messages.push(notice.message); } });
    if (terminalRole === 'work') { expect(clearContext).toHaveBeenCalledWith('work'); expect(restartWork).not.toHaveBeenCalled(); expect(restartChat).toHaveBeenCalled(); }
    else {
      expect(restartChat).not.toHaveBeenCalled(); expect(clearContext).not.toHaveBeenCalledWith('chat');
      expect(result).toEqual({ work: 'now', chatUnchanged: true });
      expect(messages).toEqual(['Background work restarted. The terminal chat was not changed.']);
      expect(messages[0]).not.toContain('Queued messages');
    }
    expect(restartHost.hasHeldDurableRestart(terminalRole)).toBe(false);
  } finally { vi.mocked(getAgentRuntime).mockReturnValue(undefined); }
});

it('a person waits for automatic recovery then runs one manual Restart, while two people join', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const automatic = startDispatcherFresh('work', { isRunning: () => true, restartWork: async () => { await gate; return emptyRecovery(); }, prepareStart: async () => {}, addNotice: async () => {} }, 'repeated_failures');
  const restartWork = vi.fn(async () => emptyRecovery()), restartChat = vi.fn(async () => emptyRecovery());
  const deps = { isRunning: () => true, restartWork, restartChat, prepareStart: async () => {}, addNotice: async () => {} };
  const a = startDispatcherFresh('work', deps), b = startDispatcherFresh('work', deps);
  expect(restartWork).not.toHaveBeenCalled(); release();
  await Promise.all([automatic, a, b]);
  expect(restartWork).toHaveBeenCalledOnce(); expect(restartChat).toHaveBeenCalledOnce();
});

it('writes ended held input to the chat transcript when its deadline passes', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000);
  const driver = new FakeChatDriver();
  const chat = new ChatAgentRuntime({ agentId: 'chat', provider: driver.provider, driverId: driver.id, cwd: h.base,
    level: 'ask', idleTimeoutMs: 0, startSession: () => driver.start({ agentId: 'chat', provider: driver.provider, cwd: h.base, binaryPath: 'fake-cli', level: 'ask' }) });
  let expire: NonNullable<restartHost.DurableRestartOptions['afterHoldExpired']> | undefined;
  const restart = vi.spyOn(restartHost, 'restartDurableAgent').mockImplementation(async options => { expire = options.afterHoldExpired; throw new Error('Stop unconfirmed'); });
  vi.mocked(getAgentRuntime).mockImplementation(id => id === 'chat' ? chat : undefined);
  try {
    await expect(startDispatcherWorkFresh('user', { isRunning: () => true, prepareStart: async () => {} })).rejects.toThrow('Stop unconfirmed');
    await vi.advanceTimersByTimeAsync(restartHost.RESTART_HOLD_LIMIT_MS);
    await expire!({ notSentMessageIds: ['waiting'], notSentTaskIds: [] });
    const transcript = await chat.readTranscript();
    const notices = (transcript.events ?? []).filter(event => event.type === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0].data).toMatchObject({ code: 'dispatcher_restart_queue_ended', message: expect.stringContaining('Waiting messages were not sent') });
    expect(notices[0].data).toMatchObject({ message: expect.stringContaining('send them again') });
  } finally { restart.mockRestore(); vi.mocked(getAgentRuntime).mockReturnValue(undefined); vi.useRealTimers(); }
});

it('reports unknown input when a failed chat start ends its unsent queue', async () => {
  const notices: string[] = [];
  const failure = Object.assign(new Error('Chat could not start. Wake the agent to open its terminal.'), {
    restartInputEnded: { ...emptyRecovery(), unknownMessageIds: ['attempted-chat-input'], provenUnsentMessageIds: ['unsent-chat-input'] },
  });
  await expect(startDispatcherFresh('work', { isRunning: () => true, prepareStart: async () => {}, restartWork: async () => emptyRecovery(),
    restartChat: async () => { throw failure; }, addNotice: async (id, notice) => { if (id === 'chat') notices.push(notice.message); },
  })).rejects.toThrow('Chat could not start');
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('unknown outcome'); expect(notices[0]).toContain('Some messages were never sent');
});

it('checks both saved CLI choices before restarting either running chat', async () => {
  const preflight = vi.spyOn(restartHost, 'assertDurableRestartCanStart').mockImplementation(async id => { if (id === 'chat') throw new Error('Choose a chat CLI'); });
  vi.mocked(getAgentRuntime).mockReturnValue({ kind: 'chat' } as ReturnType<typeof getAgentRuntime>);
  const restartWork = vi.fn(async () => emptyRecovery()), restartChat = vi.fn(async () => emptyRecovery());
  try {
    await expect(startDispatcherFresh('work', { isRunning: () => true, restartWork, restartChat })).rejects.toThrow('Choose a chat CLI');
    expect(preflight.mock.calls.map(args => args[0])).toEqual(['work', 'chat']);
    expect(restartWork).not.toHaveBeenCalled(); expect(restartChat).not.toHaveBeenCalled();
  } finally { preflight.mockRestore(); vi.mocked(getAgentRuntime).mockReturnValue(undefined); }
});

it('resets an exhausted automatic recovery budget and releases delivery holds after manual Restart succeeds', async () => {
  for (let i = 0; i < AUTO_RESTART_LIMIT; i++) expect(await dispatcherRecoveryBudget.reserve()).toBe(true);
  expect(await dispatcherRecoveryBudget.reserve()).toBe(false);
  expect(dispatcherRecoveryBudget.blocked()).toBe(true);
  holdDispatcherUntilRestart('work');
  await startDispatcherFresh('work', { isRunning: () => true, prepareStart: async () => {}, restartWork: async () => emptyRecovery(), restartChat: async () => {}, addNotice: async () => {} });
  expect(dispatcherRecoveryBudget.blocked()).toBe(false);
  expect(dispatcherNeedsRestart('work')).toBe(false);
});

it('requires observed child exit evidence for automatic process_lost recovery and refuses unconfirmed loss', async () => {
  await expect(startDispatcherWorkFresh('process_lost', { isRunning: () => false, recoverStoppedWork: true })).rejects.toThrow('could not confirm exit');
  noteDispatcherProcessExit(event('session_ended', { reason: 'error', processExitConfirmed: false }));
  await expect(startDispatcherWorkFresh('process_lost', { isRunning: () => false, recoverStoppedWork: true })).rejects.toThrow('could not confirm exit');

  noteDispatcherProcessExit(event('session_ended', { reason: 'process_exit', processExitConfirmed: true }));
  const spy = vi.spyOn(restartHost, 'restartDurableAgent').mockResolvedValueOnce({ ...emptyRecovery(), conversationKept: false });
  try {
    expect(await startDispatcherWorkFresh('process_lost', { isRunning: () => false, recoverStoppedWork: true, prepareStart: async () => {}, addNotice: async () => {} })).toBe('now');
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'work', mode: 'fresh', automatic: true, processLoss: { sessionId: 'old', confirmed: true }, allowStopped: false }));
  } finally { spy.mockRestore(); }
});

it('passes allowStopped for a cleanly sleeping quiet-day rollover but refuses when an unconfirmed process loss exists', async () => {
  noteDispatcherProcessExit(event('session_ended', { reason: 'error', processExitConfirmed: false }));
  await expect(startDispatcherWorkFresh('inactive', { isRunning: () => false, recoverStoppedWork: true })).rejects.toThrow('could not confirm exit');

  _resetDispatcherProcessExitsForTesting();
  const spy = vi.spyOn(restartHost, 'restartDurableAgent').mockResolvedValueOnce({ ...emptyRecovery(), conversationKept: false });
  try {
    expect(await startDispatcherWorkFresh('inactive', { isRunning: () => false, recoverStoppedWork: true, prepareStart: async () => {}, addNotice: async () => {} })).toBe('now');
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'work', mode: 'fresh', automatic: true, allowStopped: true }));
  } finally { spy.mockRestore(); }
});

it('does not latch dispatcherNeedsRestart on pre-stop inactive aborts, but always latches on post-stop held failures', async () => {
  const preStopDecline = new restartHost.RestartDeclined('New work arrived before stop');
  await expect(startDispatcherWorkFresh('inactive', {
    isRunning: () => true, prepareStart: async () => {},
    restartWork: async () => { throw preStopDecline; },
  })).rejects.toThrow('New work arrived');
  expect(dispatcherNeedsRestart('work')).toBe(false);

  await expect(startDispatcherWorkFresh('inactive', {
    isRunning: () => true, prepareStart: async () => {},
    assertAuthorized: () => { throw new Error('The connection was revoked before delivery.'); },
  })).rejects.toThrow('revoked');
  expect(dispatcherNeedsRestart('work')).toBe(false);

  const held = vi.spyOn(restartHost, 'heldDurableRestartResult').mockReturnValueOnce({
    ...emptyRecovery(), conversationKept: false, exitConfirmed: true, restoredMessageIds: ['m1'], restoredTaskIds: ['t1'],
  });
  try {
    await expect(startDispatcherWorkFresh('inactive', {
      isRunning: () => true, prepareStart: async () => {},
      restartWork: async () => { throw new restartHost.RestartDeclined('Aborted after stop'); },
    })).rejects.toThrow('Aborted after stop');
    expect(dispatcherNeedsRestart('work')).toBe(true);
  } finally { held.mockRestore(); }
});
