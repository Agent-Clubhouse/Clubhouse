import { terminalPromptState } from '../terminal-prompt-state';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const pty = vi.hoisted(() => ({
  processIdentity: vi.fn((): string | undefined => 'original-process'), write: vi.fn(), kill: vi.fn(), gracefulKill: vi.fn(), isRunning: vi.fn(() => true), isStopping: vi.fn(() => false), getBuffer: vi.fn(() => 'one\ntwo\nthree'),
}));
vi.mock('../pty-manager', () => pty);
const input = vi.hoisted(() => ({ writeChunkedBracketedPaste: vi.fn(async () => {}), submitAfterPaste: vi.fn(async () => {}), sleep: vi.fn(async () => {}) }));
vi.mock('./pty-input', () => input);
const timing = { initialDelayMs: 1200, retryDelayMs: 400, finalCheckDelayMs: 300, chunkSize: 256, chunkDelayMs: 40, postEndMarkerDelayMs: 200 };
const session = vi.hoisted(() => ({ printed: null as string | null }));
vi.mock('../../orchestrators', () => ({ isSessionCapable: () => true, getProvider: (id: string) => ({ id, getPasteSubmitTiming: () => timing, getExitCommand: () => '/quit\r', extractSessionId: () => session.printed }) }));
const registry = vi.hoisted(() => ({ markConversationStart: vi.fn(), provider: 'copilot-cli', nonce: 'run-1' }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: () => ({ orchestrator: registry.provider, runtime: 'pty', projectPath: '/p', nonce: registry.nonce }), markConversationStart: registry.markConversationStart } }));
const queueListeners = vi.hoisted(() => new Set<() => void>());
const exits = vi.hoisted(() => new Set<(id: string) => void>());
vi.mock('../agent-exit-broadcast', () => ({ onAgentExit: (listener: (id: string) => void) => { exits.add(listener); return () => { exits.delete(listener); }; } }));
const queue = vi.hoisted(() => ({ onChange: (listener: () => void) => { queueListeners.add(listener); return () => { queueListeners.delete(listener); }; }, resolvePermissionDetailed: vi.fn(() => ({ status: 'resolved' })), listPendingForAgent: vi.fn((): unknown[] => []) }));
vi.mock('../annex-permission-queue', () => queue);

import { PtyAgentRuntime, contentToText } from './pty-runtime';
import { runAgentWork } from '../launch-gate';
import { publishFromHookEvent, resetAppEventBus, HOOK_TURN_STALE_MS } from '../app-event-bus';
import { clearHookSessionIds, noteHookSessionId, takeHookSessionId } from '../hook-session-ids';

beforeEach(() => { vi.clearAllMocks(); registry.provider = 'copilot-cli'; });

describe('PtyAgentRuntime', () => {
  const rt = new PtyAgentRuntime('a1');

  it('reports a CLI input wait, refuses automatic text and commands during it, and lets a person type', async () => {
    terminalPromptState.hookTimedOut('a1');
    try {
      expect(rt.getState()).toBe('waiting_input');
      for (const source of ['mcp', 'action', 'group_project', 'mission'] as const) {
        await expect(rt.sendMessage('hello', { source })).rejects.toMatchObject({ code: 'agent_waiting_for_answer' });
      }
      await expect(rt.clearContext()).rejects.toMatchObject({ code: 'agent_waiting_for_answer' });
      await expect(rt.compact()).rejects.toMatchObject({ code: 'agent_waiting_for_answer' });
      expect(pty.write).not.toHaveBeenCalled();
      expect(input.submitAfterPaste).not.toHaveBeenCalled();
      expect(registry.markConversationStart).not.toHaveBeenCalled();
      await rt.sendMessage('1', { source: 'user' });
      expect(pty.write).toHaveBeenCalledExactlyOnceWith('a1', '1');
      expect(input.submitAfterPaste).toHaveBeenCalledOnce();
      expect(rt.getState()).toBe('waiting_input');
    } finally { terminalPromptState.clear('a1'); }
  });

  it('gives the session id a running Claude agent\'s hooks reported, unless one was printed or it is an earlier run\'s', () => {
    clearHookSessionIds();
    try {
      registry.provider = 'claude-code';
      expect(rt.getNativeSessionId()).toBeUndefined();
      noteHookSessionId('a1', 'claude-code', 'hooked', undefined, { id: 'run-1' });
      expect(rt.getNativeSessionId()).toBe('hooked');
      session.printed = 'printed';
      expect(rt.getNativeSessionId()).toBe('printed');
      session.printed = null;
      registry.nonce = 'run-2';
      expect(rt.getNativeSessionId()).toBeUndefined();
      registry.nonce = 'run-1';
      expect(takeHookSessionId('a1', 'claude-code', 0)).toBe('hooked');
      expect(rt.getNativeSessionId()).toBeUndefined();
    } finally { registry.nonce = 'run-1'; session.printed = null; clearHookSessionIds(); }
  });

  it('reports the turn its hooks show, and unknown where they show none (#4647)', () => {
    resetAppEventBus();
    try {
      expect(rt.getTurnState()).toBe('unknown');
      publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' });
      expect([rt.getTurnState(), rt.getState()]).toEqual(['running', 'running']);
      queue.listPendingForAgent.mockReturnValueOnce([{}]);
      expect(rt.getTurnState()).toBe('waiting_permission');
      publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
      expect([rt.getTurnState(), rt.getState()]).toEqual(['idle', 'idle']);
      pty.isRunning.mockReturnValueOnce(false);
      expect(rt.getTurnState()).toBe('sleeping');
    } finally { resetAppEventBus(); }
  });

  it('publishes all turn-state sources, prioritizes input/permission waits and unsubscribes cleanly', async () => {
    vi.useFakeTimers(); resetAppEventBus();
    const states: string[] = [];
    const stop = rt.onStateChange(state => { states.push(state); });
    try {
      publishFromHookEvent('other', { kind: 'notification', rawName: 'UserPromptSubmit' });
      expect(states).toEqual([]);
      publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' });
      queue.listPendingForAgent.mockReturnValue([{}]);
      for (const listener of queueListeners) listener();
      terminalPromptState.hookTimedOut('a1');
      terminalPromptState.clear('a1');
      queue.listPendingForAgent.mockReturnValue([]);
      for (const listener of queueListeners) listener();
      publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
      expect(states).toEqual(['running', 'waiting_permission', 'waiting_input', 'waiting_permission', 'running', 'idle']);
      publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' });
      await vi.advanceTimersByTimeAsync(HOOK_TURN_STALE_MS);
      expect(rt.getTurnState()).toBe('unknown');
      expect(states[states.length - 1]).toBe('idle'); // AgentRuntime's coarse callback has no unknown.
      pty.isRunning.mockReturnValue(false);
      for (const listener of exits) listener('a1');
      expect(states[states.length - 1]).toBe('sleeping');
      stop();
      const count = states.length;
      terminalPromptState.hookTimedOut('a1');
      expect(states).toHaveLength(count);
      expect(queueListeners.size).toBe(0); expect(exits.size).toBe(0);
    } finally {
      stop(); terminalPromptState.clear('a1'); queue.listPendingForAgent.mockReturnValue([]);
      pty.isRunning.mockReturnValue(true); resetAppEventBus(); vi.useRealTimers();
    }
  });

  it('types a single line and submits with provider timing', async () => {
    const result = await rt.sendMessage('hello', { source: 'mcp' });
    expect(pty.write).toHaveBeenCalledWith('a1', 'hello');
    expect(input.writeChunkedBracketedPaste).not.toHaveBeenCalled();
    expect(input.submitAfterPaste).toHaveBeenCalledWith('a1', timing, expect.any(Function));
    expect(result).toEqual({ delivery: 'prompt' });
    expect(pty.processIdentity).not.toHaveBeenCalled();
  });

  it('refuses scoped input after waiting in the native work queue, without affecting later local input', async () => {
    let live = true, release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const blocker = runAgentWork('a1', () => hold);
    const beforeInput = vi.fn(() => { if (!live) throw new Error('input authority retired'); });
    const pending = rt.sendMessage('scoped', { source: 'mcp', beforeInput });
    const refused = expect(pending).rejects.toThrow('input authority retired');
    live = false; release(); await blocker; await refused;
    expect(pty.write).not.toHaveBeenCalled();
    const checks = beforeInput.mock.calls.length; pty.processIdentity.mockClear();
    await rt.sendMessage('local', { source: 'user', submit: false });
    expect(pty.write.mock.calls.map(call => call[1])).toEqual(['local']);
    expect(beforeInput).toHaveBeenCalledTimes(checks); expect(pty.processIdentity).not.toHaveBeenCalled();
  });

  it('pastes multi-line text with chunking and the post-paste delay', async () => {
    await rt.sendMessage('line 1\nline 2', { source: 'shoulder_tap' });
    expect(input.writeChunkedBracketedPaste).toHaveBeenCalledWith('a1', 'line 1\nline 2', 256, 40, 200, expect.any(Function));
  });

  it('refuses to write into a terminal that is shutting down', async () => {
    pty.isStopping.mockReturnValueOnce(true);
    await expect(rt.sendMessage('hello', { source: 'mcp' })).rejects.toMatchObject({ code: 'agent_stopping' });
    expect(pty.write).not.toHaveBeenCalled();
    expect(input.submitAfterPaste).not.toHaveBeenCalled();
  });

  it('leaves text unsubmitted when submit is false', async () => {
    await rt.sendMessage('draft', { source: 'mcp', submit: false });
    expect(input.submitAfterPaste).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'missing', 'between-writes'] as const)('guarded compact fences %s before terminal submission', async mode => {
    let live = mode !== 'revoked';
    if (mode === 'missing') pty.processIdentity.mockReturnValueOnce(undefined);
    if (mode === 'between-writes') pty.write.mockImplementationOnce(() => { live = false; });
    await expect(rt.compact(() => { if (!live) throw new Error('retired'); })).rejects.toThrow();
    expect(pty.write.mock.calls.map(call => call[1])).toEqual(mode === 'between-writes' ? ['/compact'] : []);
  });

  it('guarded compact checks the exact PTY identity at both command and CR', async () => {
    pty.processIdentity.mockReturnValueOnce('original-process').mockReturnValueOnce('original-process').mockReturnValueOnce('replacement-process');
    await expect(rt.compact(() => {})).rejects.toThrow('process changed');
    expect(pty.write.mock.calls.map(call => call[1])).toEqual(['/compact']);
  });

  it('guarded compact submits once under unchanged authority without changing zero-argument callers', async () => {
    const check = vi.fn(); await rt.compact(check);
    expect(check).toHaveBeenCalledTimes(2); expect(pty.write.mock.calls.map(call => call[1])).toEqual(['/compact', '\r']);
  });

  it.each(['revoked', 'missing', 'between-writes', 'after-cr'] as const)('guarded clear fences %s without replay or conversation marking', async mode => {
    let live = mode !== 'revoked';
    if (mode === 'missing') pty.processIdentity.mockReturnValueOnce(undefined);
    if (mode === 'between-writes') pty.write.mockImplementationOnce(() => { live = false; });
    if (mode === 'after-cr') pty.write.mockImplementationOnce(() => {}).mockImplementationOnce(() => { live = false; });
    await expect(rt.clearContext(() => { if (!live) throw new Error('retired'); })).rejects.toThrow();
    expect(pty.write.mock.calls.map(call => call[1])).toEqual(mode === 'between-writes' ? ['/clear'] : mode === 'after-cr' ? ['/clear', '\r'] : []);
    expect(registry.markConversationStart).not.toHaveBeenCalled();
  });

  it('guarded clear pins the process through conversation marking and submits only once', async () => {
    const check = vi.fn(); await rt.clearContext(check);
    expect(check).toHaveBeenCalledTimes(3);
    expect(pty.write.mock.calls.map(call => call[1])).toEqual(['/clear', '\r']);
    expect(registry.markConversationStart).toHaveBeenCalledOnce();
    pty.processIdentity.mockReturnValueOnce('old').mockReturnValueOnce('old').mockReturnValueOnce('replacement');
    await expect(rt.clearContext(() => {})).rejects.toThrow('process changed');
    expect(pty.write.mock.calls.map(call => call[1])).toEqual(['/clear', '\r', '/clear']);
  });

  it('sends slash commands, interrupts and stops through the terminal', async () => {
    await rt.clearContext();
    await rt.compact();
    await rt.interrupt();
    await rt.stop();
    await rt.stop({ graceful: false });
    expect(pty.write.mock.calls.map((c) => c[1])).toEqual(['/clear', '\r', '/compact', '\r', '\x03']);
    expect(pty.gracefulKill).toHaveBeenCalledWith('a1', '/quit\r');
    // Only /clear starts a new conversation.
    expect(registry.markConversationStart.mock.calls).toEqual([['a1']]);
    expect(pty.kill).toHaveBeenCalledWith('a1');
  });

  it.each(['voice', 'annex', 'mcp', 'system'] as const)('types nothing from %s while the CLI shows its own prompt', async (source) => {
    terminalPromptState.hookTimedOut('a1');
    try {
      await expect(rt.sendMessage('yes', { source })).rejects.toMatchObject({ code: 'agent_waiting_for_answer' });
      expect(pty.write).not.toHaveBeenCalled();
    } finally { terminalPromptState.clear('a1'); }
    await rt.sendMessage('yes', { source });
    expect(pty.write).toHaveBeenCalledWith('a1', 'yes');
  });

  it.each(['y', 'n'])('leaves an inert Antigravity terminal approval pending until local input %s', async (answer) => {
    registry.provider = 'antigravity-cli';
    pty.getBuffer.mockReturnValueOnce('Inert approval: Allow? [y/n]');
    terminalPromptState.hookTimedOut('a1');
    try {
      expect(rt.getState()).toBe('waiting_input');
      await rt.readTranscript({ tail: 1 });
      expect(pty.write).not.toHaveBeenCalled();
      expect(queue.resolvePermissionDetailed).not.toHaveBeenCalled();
      await rt.sendMessage(answer, { source: 'user', submit: false });
      expect(pty.write).toHaveBeenCalledExactlyOnceWith('a1', answer);
      expect(input.submitAfterPaste).not.toHaveBeenCalled();
    } finally { terminalPromptState.clear('a1'); }
  });

  it('resolves permissions through the hook queue', async () => {
    await rt.respondPermission('r1', 'allow');
    expect(queue.resolvePermissionDetailed).toHaveBeenCalledWith('r1', 'allow', { expectedAgentId: 'a1', source: 'desktop' });
    queue.resolvePermissionDetailed.mockReturnValueOnce({ status: 'rejected', reason: 'expired' } as never);
    await expect(rt.respondPermission('r2', 'deny')).rejects.toThrow(/expired/);
  });

  it('reads the terminal tail', async () => {
    expect(await rt.readTranscript({ tail: 2 })).toEqual({ kind: 'pty', text: 'two\nthree' });
  });

  it('flattens content blocks for the terminal', () => {
    expect(contentToText([{ type: 'text', text: 'see' }, { type: 'file', path: '/tmp/a.md' }])).toBe('see\n/tmp/a.md');
  });
});
