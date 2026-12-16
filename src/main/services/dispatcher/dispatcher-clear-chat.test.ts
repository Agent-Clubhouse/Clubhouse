import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ base: '' }));

vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-config', () => ({
  updateSessionId: vi.fn(async () => undefined),
  quarantineSession: vi.fn(async () => true),
  getDurableConfig: vi.fn(async () => ({ id: 'work', lastSessionId: 'saved-native' })),
}));
vi.mock('../agent-runtime/stale-session', () => ({ noteNextStartNotice: vi.fn() }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({ holdDispatcherDeliveries: async (_id: string, fn: () => Promise<unknown>) => fn() }));
vi.mock('../agent-system', () => ({ isAgentRunning: vi.fn(() => false) }));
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
import * as staleSession from '../agent-runtime/stale-session';
import { _resetDispatcherRequestsForTesting, beginRequest, getRequest, noteHandedOff, noteWorkEvent, setRequestEndedHandler, workTurnMark } from './dispatcher-requests';
import type { ChatEvent } from '../../../shared/chat';
import { clearDispatcherChat, getClearChatGeneration, startDispatcherFresh, startDispatcherWorkFresh } from './dispatcher-clear-chat';
import { getDispatcherChatPath, getDispatcherMemoryPath, getDispatcherPath } from './dispatcher-paths';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-clear-chat-test-'));
afterAll(() => fs.rmSync(h.base, { recursive: true, force: true }));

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

  it('passes runtime authority, automatic safety and queue hold until accounting completes', async () => {
    const restartProcess = vi.fn(async () => emptyRecovery());
    const setRecoveryHold = vi.fn();
    const assertAuthorized = vi.fn();
    vi.mocked(getAgentRuntime).mockReturnValue({ restartProcess, setRecoveryHold } as unknown as ReturnType<typeof getAgentRuntime>);
    await startDispatcherWorkFresh('repeated_failures', { isRunning: () => true, prepareStart: async () => {}, assertAuthorized, workSessionId: async () => null });
    expect(restartProcess).toHaveBeenCalledWith({ mode: 'fresh', automatic: true, holdAfterRestart: true, assertAuthorized });
    expect(setRecoveryHold).toHaveBeenCalledWith(false);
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
    expect(notices[0]).toContain('Queued messages are continuing in order');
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

  it('refuses changed provider rather than dropping private queue metadata through sleep', async () => {
    const restartWork = vi.fn();
    await expect(startDispatcherWorkFresh('user', { isRunning: () => true, runningProvider: () => 'claude-code',
      savedProvider: async () => 'codex-cli', restartWork,
    })).rejects.toThrow('saved CLI changed');
    expect(restartWork).not.toHaveBeenCalled();
    expect(agentConfig.quarantineSession).not.toHaveBeenCalled();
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
