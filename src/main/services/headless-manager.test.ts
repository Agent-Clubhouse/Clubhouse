import { redactActiveRunText } from '../../shared/log-redaction';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import * as os from 'os';
import * as path from 'path';

// --- Mocks ---

// Mock electron
const mockSend = vi.fn();
const mockUserData = vi.hoisted(() => ({ dir: '/tmp/clubhouse-test' }));
vi.mock('electron', () => ({
  app: { getPath: () => mockUserData.dir },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { send: (...args: unknown[]) => mockSend(...args) },
    }],
  },
}));

// Mock fs
const mockWriteStream = {
  write: vi.fn(),
  end: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn(),
};
const mockCreateReadStream = vi.hoisted(() => vi.fn());
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    createWriteStream: vi.fn(() => mockWriteStream),
    createReadStream: mockCreateReadStream,
  };
});

// Mock fs/promises for async transcript APIs
const mockFsPromises = vi.hoisted(() => ({
  mkdir: vi.fn((): Promise<string | undefined> => Promise.resolve(undefined)),
  stat: vi.fn((): Promise<{ size: number }> => Promise.reject(new Error('ENOENT'))),
  readFile: vi.fn((): Promise<string> => Promise.reject(new Error('ENOENT'))),
}));
vi.mock('fs/promises', () => mockFsPromises);

// Mock shell environment; Windows launches use the real structured-spawn escaping.
vi.mock('../util/shell', async () => {
  const actual = await vi.importActual<typeof import('../util/shell')>('../util/shell');
  return {
    ...actual,
    getShellEnvironment: vi.fn(() => ({ PATH: '/usr/local/bin' })),
  };
});

// Mock log service
vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

// Mock annex event bus
const mockEmitHookEvent = vi.fn();
const mockEmitPtyExit = vi.fn();
vi.mock('./annex-event-bus', () => ({
  emitHookEvent: (...args: unknown[]) => mockEmitHookEvent(...args),
  emitPtyExit: (...args: unknown[]) => mockEmitPtyExit(...args),
}));

// Mock pty-manager for validateSpawnCwd
const mockValidateSpawnCwd = vi.fn(async () => '/resolved/path');
vi.mock('./pty-manager', () => ({
  validateSpawnCwd: (...args: unknown[]) => mockValidateSpawnCwd(...args),
}));

// Create a mock child process
function createMockProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stdin: { end: ReturnType<typeof vi.fn> } | null;
    stdout: EventEmitter | null;
    stderr: EventEmitter | null;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.pid = 12345;
  proc.exitCode = null; // matches real ChildProcess default
  proc.signalCode = null;
  proc.stdin = { end: vi.fn() };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();
  return proc;
}

let mockProcess: ReturnType<typeof createMockProcess>;

const mockCpSpawn = vi.fn(() => mockProcess);
vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => mockCpSpawn(...args),
}));

// The usage line's role and project lookups (usage-attribution-log.ts): not this file's subject.
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false }));
vi.mock('./project-store', () => ({ list: async () => [], projectPathKey: (p: string) => p, onProjectsChanged: () => () => {} }));
vi.mock('./app-event-sources', () => ({ knownAgent: () => undefined }));

// The real tree kill, watched: stopping a run must use it (#3160).
vi.mock('../orchestrators/adapters/structured-spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../orchestrators/adapters/structured-spawn')>();
  return { ...actual, killStructuredChild: vi.fn(actual.killStructuredChild), ownStructuredChildTree: vi.fn(actual.ownStructuredChildTree) };
});

import { IPC } from '../../shared/ipc-channels';
import { BACKGROUND_TREE_CLEANUP_ERROR, killStructuredChild, ownStructuredChildTree, StructuredTreeCleanupError, WindowsTreeCleanupError, structuredTreeCleanupError } from '../orchestrators/adapters/structured-spawn';
import { appLog } from './log-service';
import { onAppEvent, publishFromHookEvent, resetAppEventBus, type AppEvent } from './app-event-bus';
import { onAgentExit } from './agent-exit-broadcast';
import { beginQuickAgentRun, clearQuickAgentRuns } from './quick-agent-events';
import { HOST_SESSION_ENV_FIXTURE, USER_CLAUDE_CONFIG_FIXTURE } from '../util/__fixtures__/host-session-env';
import {
  spawnHeadless,
  isHeadless,
  kill,
  readTranscript,
  getTranscriptInfo,
  readTranscriptPage,
  setMaxTranscriptBytes,
  setMaxStderrBytes,
  startStaleSweep,
  stopStaleSweep,
  stopAll,
  _internal,
  resolveExitCode,
} from './headless-manager';

describe('headless-manager', () => {
  beforeEach(() => {
    resetAppEventBus();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T10:00:00Z'));
    mockProcess = createMockProcess();
    mockWriteStream.write.mockClear();
    mockWriteStream.end.mockClear();
    mockEmitHookEvent.mockClear();
    mockEmitPtyExit.mockClear();
  });

  afterEach(() => {
    // Clean up any active sessions by killing them
    if (isHeadless('test-agent')) {
      kill('test-agent');
      // Trigger close to clean up
      mockProcess.emit('close', 0);
    }
    // Reset transcript cap to default
    setMaxTranscriptBytes(10 * 1024 * 1024);
    setMaxStderrBytes(64 * 1024);
    stopStaleSweep();
    vi.useRealTimers();
  });
  it('observes exact created headless session/process identity, not a later session under the same ID', async () => {
    const observed = vi.fn();
    await spawnHeadless('test-agent', '/project', 'fake-cli', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, observed);
    const firstCurrent = observed.mock.calls[0][0] as () => boolean;
    expect(firstCurrent()).toBe(true);
    const previous = mockProcess; mockProcess = createMockProcess();
    await spawnHeadless('test-agent', '/project', 'fake-cli', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, observed);
    expect(firstCurrent()).toBe(false);
    expect((observed.mock.calls[1][0] as () => boolean)()).toBe(true);
    previous.emit('close', 0);
    expect((observed.mock.calls[1][0] as () => boolean)()).toBe(true);
  });
  it('withholds a headless creation observation when process creation fails, and ignores observer failures', async () => {
    const observed = vi.fn();
    mockCpSpawn.mockImplementationOnce(() => { throw new Error('cannot create'); });
    await expect(spawnHeadless('test-agent', '/project', 'fake-cli', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, observed)).rejects.toThrow('cannot create');
    expect(observed).not.toHaveBeenCalled();
    await expect(spawnHeadless('test-agent', '/project', 'fake-cli', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, () => { throw new Error('display failure'); })).resolves.toBeUndefined();
    expect(isHeadless('test-agent')).toBe(true);
  });

  it('scrubs stderr split over chunks before per-chunk and exit logging (#1919 QA)', async () => {
    const prompt = 'HEADLESS-SPLIT-PRIVATE-MISSION-1919';
    await spawnHeadless('test-agent', '/project', 'fake-cli', ['-p', prompt]);
    mockProcess.stderr!.emit('data', Buffer.from('warning: ' + prompt.slice(0, 20)));
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(prompt.slice(0, 20));
    mockProcess.stderr!.emit('data', Buffer.from(prompt.slice(20)));
    mockProcess.emit('close', 1);
    const logs = vi.mocked(appLog).mock.calls;
    expect(logs.find((c) => c[2] === 'Process exited')?.[3]?.meta?.stderr).toBe(`warning: <redacted: ${prompt.length} chars>`);
    expect(JSON.stringify(logs)).not.toContain(prompt.slice(0, 20));
  });

  it('scrubs planted mission/system prompts from spawn, stderr, process errors and exit logs (#1919)', async () => {
    const mission = 'HEADLESS-PRIVATE-MISSION-1919';
    const system = 'HEADLESS-PRIVATE-SYSTEM-1919';
    const args = ['-p', mission, '--append-system-prompt=' + system, '--model', 'opus'];
    await spawnHeadless('test-agent', '/project', 'fake-cli', args);
    expect(redactActiveRunText(`${mission} ${system}`)).not.toContain('PRIVATE');
    mockProcess.stderr!.emit('data', Buffer.from(`warning: ${mission} ${system}`));
    const streamError = mockWriteStream.on.mock.calls.find((call) => call[0] === 'error')?.[1] as (err: Error) => void;
    streamError(new Error(`stream failed: ${mission}`));
    mockProcess.emit('error', new Error(`failed: ${mission} ${system}`));
    expect(redactActiveRunText(`${mission} ${system}`)).toBe(`${mission} ${system}`);
    mockProcess.emit('close', 1);
    const logs = vi.mocked(appLog).mock.calls;
    for (const msg of ['Spawning headless agent', 'stderr', 'Process error', 'Process exited', 'transcript stream error']) {
      const log = logs.find((call) => call[2] === msg);
      expect(log, msg).toBeDefined();
      expect(JSON.stringify(log), msg).toContain('<redacted:');
    }
    expect(JSON.stringify(logs)).not.toContain(mission);
    expect(JSON.stringify(logs)).not.toContain(system);
    expect(logs.find((call) => call[2] === 'stderr')?.[3]?.meta?.message).toContain('warning:');
    expect(mockCpSpawn.mock.calls[0]?.[1]).toEqual(args);
    expect(JSON.stringify(mockSend.mock.calls)).toContain(mission);
  });

  // ============================================================
  describe('headless Action turn outcomes', () => {
    it('correlates an exit during replacement preparation with the run that actually spawned it', async () => {
      const identity = { agentId: 'test-agent', projectPath: '/project', name: 'Old run' };
      const old = beginQuickAgentRun(identity);
      const exited = vi.fn();
      const off = onAgentExit(exited);
      try {
        await spawnHeadless('test-agent', '/project', 'fake-cli', []);
        beginQuickAgentRun({ ...identity, name: 'Replacement' });
        mockProcess.emit('close', 1);
        expect(exited).toHaveBeenCalledExactlyOnceWith('test-agent', 1, old);
      } finally {
        off();
        clearQuickAgentRuns();
      }
    });

    it('ends a synchronous process creation failure and rethrows the original error', async () => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      const error = new Error('private spawn path');
      mockCpSpawn.mockImplementationOnce(() => { throw error; });
      await expect(spawnHeadless('test-agent', '/project', 'fake-cli', [])).rejects.toBe(error);
      expect(events).toMatchObject([
        { type: 'turn.started' }, { type: 'turn.ended', outcome: 'failed' }, { type: 'agent.error', message: 'process_error' },
      ]);
      expect(events).toHaveLength(3);
      expect(JSON.stringify(events)).not.toContain('private');
    });
    it.each(['text', 'stream-json'] as const)('ends an empty %s run exactly once', async (kind) => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      await spawnHeadless('test-agent', '/project', 'fake-cli', [], undefined, kind);
      mockProcess.emit('close', 0);
      mockProcess.emit('close', 0);
      mockProcess.emit('error', new Error('late private error'));
      expect(events).toMatchObject([
        { type: 'turn.started', via: 'headless', agentId: 'test-agent' },
        { type: 'turn.ended', via: 'headless', outcome: 'completed', agentId: 'test-agent' },
      ]);
      expect(events).toHaveLength(2);
    });

    it.each([
      [{ type: 'result', is_error: false, result: 'private output' }, 0, 'completed', undefined],
      [{ type: 'result', is_error: true, result: 'private error' }, 0, 'failed', 'provider_error'],
      [{ type: 'result', subtype: 'error_max_turns', result: 'private error' }, 0, 'failed', 'provider_error'],
      [{ type: 'result', is_error: false, result: 'private output' }, 2, 'failed', 'process_exit'],
    ] as const)('uses provider outcome and the final process exit %#', async (result, code, outcome, category) => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      await spawnHeadless('test-agent', '/project', 'fake-cli', []);
      publishFromHookEvent('test-agent', { kind: 'notification', rawName: 'UserPromptSubmit' });
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(result) + '\n'));
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(result) + '\n'));
      publishFromHookEvent('test-agent', { kind: 'stop', rawName: outcome === 'failed' ? 'StopFailure' : 'Stop', message: 'private hook error' });
      expect(events.filter((event) => event.type === 'turn.ended')).toHaveLength(0);
      mockProcess.emit('close', code);
      publishFromHookEvent('test-agent', { kind: 'stop', rawName: 'Stop' });
      expect(events.filter((event) => event.type === 'turn.started')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome }]);
      expect(events.filter((event) => event.type === 'agent.error')).toEqual(category
        ? [expect.objectContaining({ message: category, via: 'headless' })] : []);
      expect(JSON.stringify(events)).not.toContain('private');
    });

    it.each(['error', 'exit', 'signal', 'stop'] as const)('ends a run after %s without provider output', async (reason) => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      await spawnHeadless('test-agent', '/project', 'fake-cli', []);
      if (reason === 'error') mockProcess.emit('error', new Error('private ENOENT path'));
      else if (reason === 'exit') mockProcess.emit('close', 7);
      else if (reason === 'signal') mockProcess.emit('close', null, 'SIGTERM');
      else {
        kill('test-agent');
        mockProcess.emit('close', 1);
      }
      const ended = events.filter((event) => event.type === 'turn.ended');
      expect(ended).toMatchObject([{ outcome: reason === 'stop' ? 'interrupted' : 'failed' }]);
      expect(ended).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('private');
    });

    it('ends a replaced run as interrupted before the new run starts and ignores its late close', async () => {
      const events: AppEvent[] = [];
      onAppEvent((event) => events.push(event));
      const oldPrompt = 'OLD-HEADLESS-PRIVATE-PROMPT';
      const newPrompt = 'NEW-HEADLESS-PRIVATE-PROMPT';
      await spawnHeadless('test-agent', '/project', 'fake-cli', ['-p', oldPrompt]);
      expect(redactActiveRunText(oldPrompt)).not.toContain(oldPrompt);
      const old = mockProcess;
      mockProcess = createMockProcess();
      await spawnHeadless('test-agent', '/project', 'fake-cli', ['-p', newPrompt]);
      // Forget replaced runs without depending on a late (or missing) close.
      expect(redactActiveRunText(oldPrompt)).toBe(oldPrompt);
      expect(redactActiveRunText(newPrompt)).not.toContain(newPrompt);
      old.stdout!.emit('data', Buffer.from('{"type":"result","is_error":true}\n'));
      old.emit('close', 1);
      expect(redactActiveRunText(newPrompt)).not.toContain(newPrompt);
      mockProcess.emit('close', 0);
      expect(redactActiveRunText(newPrompt)).toBe(newPrompt);
      expect(events.filter((event) => event.type.startsWith('turn.'))).toMatchObject([
        { type: 'turn.started' }, { type: 'turn.ended', outcome: 'interrupted' },
        { type: 'turn.started' }, { type: 'turn.ended', outcome: 'completed' },
      ]);
      expect(events.filter((event) => event.type === 'turn.ended')).toHaveLength(2);
    });
  });

  // ============================================================
  // stream-json mode (existing behavior, regression tests)
  // ============================================================
  describe('stream-json mode', () => {
    it('creates session and tracks agent as headless', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('closes stdin immediately after spawn', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      expect(mockProcess.stdin!.end).toHaveBeenCalled();
    });

    it('parses JSONL from stdout and persists to transcript', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      // Transcript should be persisted to log stream
      expect(mockWriteStream.write).toHaveBeenCalledWith(
        expect.stringContaining('"type":"assistant"')
      );
    });

    it('reassembles multi-byte UTF-8 characters split across stdout chunks', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'cost €5 🎉' }] } };
      const bytes = Buffer.from(JSON.stringify(event) + '\n');
      const euroAt = bytes.indexOf(Buffer.from('€')) + 1;
      const emojiAt = bytes.indexOf(Buffer.from('🎉')) + 2;
      mockProcess.stdout!.emit('data', bytes.subarray(0, euroAt));
      mockProcess.stdout!.emit('data', bytes.subarray(euroAt, emojiAt));
      mockProcess.stdout!.emit('data', bytes.subarray(emojiAt));

      const write = mockWriteStream.write.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('"type":"assistant"'),
      );
      expect(write).toBeDefined();
      expect(JSON.parse(write![0] as string).message.content[0].text).toBe('cost €5 🎉');
    });

    it('emits pre_tool hook events for tool_use in assistant messages', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/foo.ts' } }],
        },
      };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({
          kind: 'pre_tool',
          toolName: 'Edit',
          toolInput: { file_path: '/foo.ts' },
        })
      );
    });

    it('emits stop hook event for result events', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'result', result: 'Done!', cost_usd: 0.05, duration_ms: 3000 };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({
          kind: 'stop',
          message: 'Done!',
        })
      );
    });

    it('emits PTY.EXIT on process close and cleans up session', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      expect(isHeadless('test-agent')).toBe(true);

      mockProcess.emit('close', 0);

      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 0);
      expect(isHeadless('test-agent')).toBe(false);
    });

    it('flushes parser on close to capture final incomplete line', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Send data without trailing newline — should be buffered
      const event = { type: 'result', result: 'Final' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event)));

      // Not yet written (no newline, still buffered in parser)
      const writesBefore = mockWriteStream.write.mock.calls.length;

      // Close flushes parser
      mockProcess.emit('close', 0);

      // Now the event should have been flushed and written
      expect(mockWriteStream.write.mock.calls.length).toBeGreaterThan(writesBefore);
    });

    it('does NOT emit text-mode notification for stream-json', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const notificationCalls = mockSend.mock.calls.filter(
        (call) => call[0] === IPC.AGENT.HOOK_EVENT &&
          call[2]?.message?.includes('text output')
      );
      expect(notificationCalls).toHaveLength(0);
    });

    it('forwards stderr as notification events', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.stderr!.emit('data', Buffer.from('Warning: something happened'));

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({
          kind: 'notification',
          message: 'Warning: something happened',
        })
      );
    });

    it('handles multiple events in a single chunk', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event1 = { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } };
      const event2 = { type: 'result', result: 'Done' };
      const chunk = JSON.stringify(event1) + '\n' + JSON.stringify(event2) + '\n';

      mockProcess.stdout!.emit('data', Buffer.from(chunk));

      // Both events should be written to transcript
      expect(mockWriteStream.write).toHaveBeenCalledTimes(2);
    });

    it('emits post_tool for tool_result in user messages', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu_123' }],
        },
      };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({ kind: 'post_tool' })
      );
    });

    it('registers an error handler on the log stream and logs via appLog on stream error', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Find the error handler registered on the write stream
      const errorCall = mockWriteStream.on.mock.calls.find(([event]) => event === 'error');
      expect(errorCall).toBeDefined();
      const errorHandler = errorCall![1] as (err: Error) => void;

      // Invoke the handler with a fake error
      errorHandler(new Error('ENOSPC: no space left on device'));

      expect(appLog).toHaveBeenCalledWith(
        'core:headless',
        'error',
        'transcript stream error',
        expect.objectContaining({ meta: expect.objectContaining({ agentId: 'test-agent' }) }),
      );
    });
  });

  // ============================================================
  // text mode (NEW — the core change in this stage)
  // ============================================================
  describe('text mode', () => {
    it('creates session and tracks agent as headless', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('emits initial notification for text mode', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({
          kind: 'notification',
          message: expect.stringContaining('text output'),
        })
      );
    });

    it('buffers stdout instead of parsing as JSONL', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      // Send plain text (not JSON)
      mockProcess.stdout!.emit('data', Buffer.from('Working on fixing the bug...\n'));
      mockProcess.stdout!.emit('data', Buffer.from('Done! The auth issue is resolved.'));

      // Should NOT attempt to parse as JSON — no transcript entries yet
      // (transcript entries only created on close for text mode)
      const transcriptWrites = mockWriteStream.write.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('"type"')
      );
      expect(transcriptWrites).toHaveLength(0);
    });

    it('does not crash on non-JSON stdout in text mode', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      // This would throw in stream-json mode if fed to JsonlParser incorrectly
      expect(() => {
        mockProcess.stdout!.emit('data', Buffer.from('This is {not} valid JSON!\n'));
        mockProcess.stdout!.emit('data', Buffer.from('Neither is <this>.\n'));
      }).not.toThrow();
    });

    it('synthesizes result event on close from buffered text', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      mockProcess.stdout!.emit('data', Buffer.from('Fixed the auth bug.\n'));
      mockProcess.stdout!.emit('data', Buffer.from('Updated 3 files.'));

      mockProcess.emit('close', 0);

      // Should write a synthesized result event to the transcript log
      const resultWrite = mockWriteStream.write.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('"type":"result"')
      );
      expect(resultWrite).toBeDefined();

      const resultEvent = JSON.parse(resultWrite![0] as string);
      expect(resultEvent.type).toBe('result');
      expect(resultEvent.result).toBe('Fixed the auth bug.\nUpdated 3 files.');
      expect(resultEvent.cost_usd).toBe(0);
      expect(resultEvent.duration_ms).toBeGreaterThanOrEqual(0);
    });

    it('reassembles multi-byte UTF-8 characters split across chunks in text mode', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      const bytes = Buffer.from('Total: €42 ✅');
      const splitAt = bytes.indexOf(Buffer.from('€')) + 2;
      mockProcess.stdout!.emit('data', bytes.subarray(0, splitAt));
      mockProcess.stdout!.emit('data', bytes.subarray(splitAt));
      mockProcess.emit('close', 0);

      const resultWrite = mockWriteStream.write.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('"type":"result"'),
      );
      expect(JSON.parse(resultWrite![0] as string).result).toBe('Total: €42 ✅');
    });

    it('flushes a trailing incomplete UTF-8 sequence when stdout ends', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      // Output truncated mid-character: the decoder holds the partial bytes
      // until 'end', then emits a replacement char rather than dropping them.
      const bytes = Buffer.from('done €');
      mockProcess.stdout!.emit('data', bytes.subarray(0, bytes.length - 1));
      mockProcess.stdout!.emit('end');
      mockProcess.emit('close', 0);

      const resultWrite = mockWriteStream.write.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('"type":"result"'),
      );
      expect(JSON.parse(resultWrite![0] as string).result).toBe('done \uFFFD');
    });

    it('emits stop hook event on close with truncated message', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      mockProcess.stdout!.emit('data', Buffer.from('Short result.'));
      mockProcess.emit('close', 0);

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({
          kind: 'stop',
          message: 'Short result.',
        })
      );
    });

    it('truncates stop message to 500 chars for large text output', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      const longOutput = 'x'.repeat(1000);
      mockProcess.stdout!.emit('data', Buffer.from(longOutput));
      mockProcess.emit('close', 0);

      const stopCall = mockSend.mock.calls.find(
        (call) => call[0] === IPC.AGENT.HOOK_EVENT && call[2]?.kind === 'stop'
      );
      expect(stopCall).toBeDefined();
      expect(stopCall![2].message.length).toBe(500);
    });

    it('does not synthesize result when text buffer is empty', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      // No stdout data emitted
      mockProcess.emit('close', 0);

      // Should not write any result event
      const resultWrite = mockWriteStream.write.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('"type":"result"')
      );
      expect(resultWrite).toBeUndefined();
    });

    it('emits PTY.EXIT on close just like stream-json mode', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      mockProcess.emit('close', 0);
      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 0);
    });

    it('cleans up session on close', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');
      expect(isHeadless('test-agent')).toBe(true);

      mockProcess.emit('close', 0);
      expect(isHeadless('test-agent')).toBe(false);
    });

    it('closes log stream on close', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      mockProcess.emit('close', 0);
      expect(mockWriteStream.end).toHaveBeenCalled();
    });

    it('still forwards stderr as notification in text mode', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      mockProcess.stderr!.emit('data', Buffer.from('Error: API key invalid'));

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'test-agent',
        expect.objectContaining({
          kind: 'notification',
          message: 'Error: API key invalid',
        })
      );
    });

    it('handles non-zero exit code', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      mockProcess.stdout!.emit('data', Buffer.from('partial output'));
      mockProcess.emit('close', 1);

      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 1);
      // Should still synthesize result from partial output
      const resultWrite = mockWriteStream.write.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('"type":"result"')
      );
      expect(resultWrite).toBeDefined();
    });

    it('reports a non-zero exit code when the process is killed by a signal', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);

      mockProcess.emit('close', null, 'SIGTERM');

      const expected = 128 + os.constants.signals.SIGTERM;
      expect(onExit).toHaveBeenCalledWith('test-agent', expected);
      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', expected);
      expect(mockEmitPtyExit).toHaveBeenCalledWith('test-agent', expected);
    });
  });

  // ============================================================
  // outputKind defaults
  // ============================================================
  describe('outputKind default', () => {
    it('defaults to stream-json when outputKind not specified', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Should behave as stream-json: parse JSONL, no text-mode notification
      const notificationCalls = mockSend.mock.calls.filter(
        (call) => call[0] === IPC.AGENT.HOOK_EVENT &&
          call[2]?.message?.includes('text output')
      );
      expect(notificationCalls).toHaveLength(0);

      // Valid JSONL should be parsed
      const event = { type: 'result', result: 'ok' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      expect(mockWriteStream.write).toHaveBeenCalledWith(
        expect.stringContaining('"type":"result"')
      );
    });
  });

  // ============================================================
  // Session lifecycle
  // ============================================================
  describe('session lifecycle', () => {
    it('kills existing session before spawning new one with same agentId', async () => {
      const proc1 = createMockProcess();
      mockProcess = proc1;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'text');

      const proc2 = createMockProcess();
      mockProcess = proc2;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test2'], {}, 'text');

      // First process should have been killed
      expect(proc1.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('kill() sends SIGTERM to process', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'text');
      kill('test-agent');
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('kill() stops the whole process tree, leaving stdin to its owner (#3160)', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'text');
      vi.mocked(killStructuredChild).mockClear();
      kill('test-agent');
      expect(killStructuredChild).toHaveBeenCalledWith(mockProcess, { endStdin: false });
    });

    it('keeps Windows owned-tree cleanup and escalation after its root exits', async () => {
      const platform = process.platform;
      const cleanup = vi.mocked(killStructuredChild);
      const original = cleanup.getMockImplementation()!;
      cleanup.mockResolvedValue(undefined);
      vi.mocked(ownStructuredChildTree).mockImplementationOnce(() => {});
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await spawnHeadless('test-agent', '/project', 'fake-agy', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, undefined, { provider: 'antigravity-cli', processGroup: true });
        mockProcess.exitCode = 0;
        mockProcess.emit('exit', 0, null);
        expect(ownStructuredChildTree).toHaveBeenCalledWith(mockProcess, expect.any(Number));
        cleanup.mockClear();
        kill('test-agent');
        expect(cleanup).toHaveBeenCalledWith(mockProcess, { endStdin: false, processGroup: true });
        await vi.advanceTimersByTimeAsync(5000);
        expect(cleanup).toHaveBeenLastCalledWith(mockProcess, { endStdin: false, processGroup: true, force: true });
        expect(mockProcess.kill).not.toHaveBeenCalled();
        mockProcess.emit('close', 0, null);
        await Promise.resolve();
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
        cleanup.mockImplementation(original);
      }
    });

    it.each([
      { cause: new Error('metadata query failed'), expected: 'Process tree cleanup is incomplete.', details: {} },
      { cause: new Error(BACKGROUND_TREE_CLEANUP_ERROR), expected: BACKGROUND_TREE_CLEANUP_ERROR, details: { cleanupStep: 'pipes', cleanupOutcome: 'open' } },
      { cause: new WindowsTreeCleanupError('discovery', 'timeout'), expected: 'Process tree cleanup is incomplete.', details: { cleanupStep: 'discovery', cleanupOutcome: 'timeout' } },
      { cause: new WindowsTreeCleanupError('taskkill', 'exit', 128), expected: 'Process tree cleanup is incomplete.', details: { cleanupStep: 'taskkill', cleanupOutcome: 'exit', cleanupExitCode: 128 } },
    ])('waits for Windows cleanup and reports $expected as a failed run', async ({ cause, expected, details }) => {
      const platform = process.platform;
      const cleanup = vi.mocked(killStructuredChild);
      const original = cleanup.getMockImplementation()!;
      let rejectCleanup!: (error: Error) => void;
      cleanup.mockReturnValue(new Promise<void>((_resolve, reject) => { rejectCleanup = reject; }));
      vi.mocked(ownStructuredChildTree).mockImplementationOnce(() => {});
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const onExit = vi.fn();
        await spawnHeadless('test-agent', '/project', 'fake-agy', [], undefined, 'stream-json', onExit, undefined, undefined, undefined, undefined, { provider: 'antigravity-cli', processGroup: true });
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'inert answer' }) + '\n'));
        mockProcess.exitCode = 0;
        mockProcess.emit('close', 0, null);
        expect(onExit).not.toHaveBeenCalled();
        rejectCleanup(cause);
        await Promise.resolve();
        await Promise.resolve();
        expect(onExit).toHaveBeenCalledWith('test-agent', 1);
        expect(mockWriteStream.write).toHaveBeenCalledWith(expect.stringContaining('"subtype":"error_cleanup"'));
        expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Process error', expect.objectContaining({ meta: expect.objectContaining({ error: expected, ...details }) }));
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
        cleanup.mockImplementation(original);
      }
    });

    it('logs the original Windows cleanup step before finalization can encounter a different failure', async () => {
      const platform = process.platform;
      const cleanup = vi.mocked(killStructuredChild);
      const original = cleanup.getMockImplementation()!;
      cleanup.mockRejectedValue(new WindowsTreeCleanupError('taskkill', 'exit', 128));
      vi.mocked(ownStructuredChildTree).mockImplementationOnce(() => {});
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await spawnHeadless('test-agent', '/project', 'fake-agy', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, undefined, { provider: 'antigravity-cli', processGroup: true });
        mockProcess.emit('error', structuredTreeCleanupError(new WindowsTreeCleanupError('discovery', 'timeout')));
        await Promise.resolve(); await Promise.resolve();
        expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Process tree cleanup failed', { meta: { agentId: 'test-agent', cleanupStep: 'discovery', cleanupOutcome: 'timeout' } });
        expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Process error', expect.objectContaining({ meta: expect.objectContaining({ cleanupStep: 'taskkill', cleanupOutcome: 'exit', cleanupExitCode: 128 }) }));
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
        cleanup.mockImplementation(original);
      }
    });

    it('logs a shared Windows tree cleanup failure once when observed repeatedly on proc error', async () => {
      const platform = process.platform;
      const cleanup = vi.mocked(killStructuredChild);
      const original = cleanup.getMockImplementation()!;
      const sharedCause = new WindowsTreeCleanupError('discovery', 'timeout', undefined, { elapsedMs: 10_000, attempt: 2, nodeIndex: 0 });
      cleanup.mockRejectedValue(sharedCause);
      vi.mocked(ownStructuredChildTree).mockImplementationOnce(() => {});
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await spawnHeadless('test-agent', '/project', 'fake-agy', [], undefined, 'stream-json', undefined, undefined, undefined, undefined, undefined, { provider: 'antigravity-cli', processGroup: true });
        mockProcess.emit('error', structuredTreeCleanupError(sharedCause));
        mockProcess.emit('error', structuredTreeCleanupError(sharedCause));
        await Promise.resolve(); await Promise.resolve();
        const cleanupLogs = vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Process tree cleanup failed');
        expect(cleanupLogs).toHaveLength(1);
        expect(cleanupLogs[0]?.[3]?.meta).toEqual({
          agentId: 'test-agent',
          cleanupStep: 'discovery',
          cleanupOutcome: 'timeout',
          cleanupElapsedMs: 10_000,
          cleanupAttempt: 2,
          cleanupNodeIndex: 0,
        });
        expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Process error', expect.objectContaining({
          meta: expect.objectContaining({
            error: 'Process tree cleanup is incomplete.',
            cleanupStep: 'discovery',
            cleanupOutcome: 'timeout',
            cleanupElapsedMs: 10_000,
            cleanupAttempt: 2,
            cleanupNodeIndex: 0,
          }),
        }));
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
        cleanup.mockImplementation(original);
      }
    });

    it('emits error_cleanup only for StructuredTreeCleanupError and not for a plain Error with the same message', async () => {
      const cause = new WindowsTreeCleanupError('discovery', 'timeout');
      const wrapped = structuredTreeCleanupError(cause);
      expect(wrapped).toBeInstanceOf(Error);
      expect(wrapped).toBeInstanceOf(StructuredTreeCleanupError);
      expect(wrapped.name).toBe('StructuredTreeCleanupError');
      expect(wrapped.message).toBe('Process tree cleanup is incomplete.');
      expect((wrapped as Error & { cause?: unknown }).cause).toBe(cause);
      expect(Object.getOwnPropertyDescriptor(wrapped, 'cause')?.enumerable).toBe(false);

      await spawnHeadless('plain-error-agent', '/project', 'fake-agy', [], undefined, 'stream-json');
      mockProcess.emit('error', new Error('Process tree cleanup is incomplete.'));
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWriteStream.write).not.toHaveBeenCalledWith(expect.stringContaining('"subtype":"error_cleanup"'));

      vi.mocked(mockWriteStream.write).mockClear();
      mockProcess = createMockProcess();
      await spawnHeadless('typed-cleanup-agent', '/project', 'fake-agy', [], undefined, 'stream-json');
      mockProcess.emit('error', wrapped);
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWriteStream.write).toHaveBeenCalledWith(expect.stringContaining('"subtype":"error_cleanup"'));
    });

    it('on Windows, a stopped run that the tree kill ends with code 1 is reported as stopped (#3160)', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const onExit = vi.fn();
        await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);
        kill('test-agent');
        // taskkill /F ends it with code 1 and no signal.
        mockProcess.emit('close', 1, null);
        const stopped = 128 + os.constants.signals.SIGTERM;
        expect(onExit).toHaveBeenCalledWith('test-agent', stopped);
        expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', stopped);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('on Windows, a run that had already exited with code 1 when stopped is still a failure', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const onExit = vi.fn();
        await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);
        // It failed, but a child still holds stdout, so close hasn't come (#2813).
        mockProcess.exitCode = 1;
        kill('test-agent');
        mockProcess.emit('close', 1, null);
        expect(onExit).toHaveBeenCalledWith('test-agent', 1);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('on Windows, a run that exits with code 1 without being stopped is still a failure', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const onExit = vi.fn();
        await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);
        mockProcess.emit('close', 1, null);
        expect(onExit).toHaveBeenCalledWith('test-agent', 1);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('kill() is a no-op for unknown agentId', async () => {
      expect(() => kill('nonexistent-agent')).not.toThrow();
    });

    it('handles process error event', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);

      mockProcess.emit('error', new Error('spawn failed'));

      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 1, 'spawn failed');
      expect(isHeadless('test-agent')).toBe(false);
    });

    it('error handler calls onExit callback', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);

      mockProcess.emit('error', new Error('spawn failed'));

      expect(onExit).toHaveBeenCalledWith('test-agent', 1);
    });

    it('does not double-cleanup when both error and close fire', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);

      // Both events fire (race condition)
      mockProcess.emit('error', new Error('spawn failed'));
      mockProcess.emit('close', 1);

      // onExit and logStream.end should each be called exactly once
      expect(onExit).toHaveBeenCalledTimes(1);
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
    });

    it('does not double-cleanup when close fires before error', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);

      // close fires first, then error
      mockProcess.emit('close', 0);
      mockProcess.emit('error', new Error('late error'));

      expect(onExit).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith('test-agent', 0);
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);

      // PTY.EXIT should only be broadcast once
      const exitCalls = mockSend.mock.calls.filter(
        (call) => call[0] === IPC.PTY.EXIT
      );
      expect(exitCalls).toHaveLength(1);
    });
  });

  // ============================================================
  // Transcript reading
  // ============================================================
  describe('readTranscript', () => {
    it('returns null for unknown agent', async () => {
      expect(await readTranscript('unknown-agent')).toBeNull();
    });

    it('resolves the logs dir from userData at call time, not module load (isolated profiles)', async () => {
      const original = mockUserData.dir;
      // Simulates index.ts applying CLUBHOUSE_USER_DATA after this module was imported
      mockUserData.dir = path.join(os.tmpdir(), 'clubhouse-isolated-profile');
      try {
        await readTranscript('disk-agent');
        expect(mockFsPromises.readFile).toHaveBeenCalledWith(
          path.join(mockUserData.dir, 'agent-logs', 'disk-agent.jsonl'),
          'utf-8',
        );
      } finally {
        mockUserData.dir = original;
      }
    });

    it('returns in-memory transcript for active session', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'result', result: 'ok' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      const transcript = await readTranscript('test-agent');
      expect(transcript).not.toBeNull();
      expect(transcript).toContain('"type":"result"');
    });

    it('returns in-memory transcript for text mode active session', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      // In text mode, transcript is empty until close
      const transcript = await readTranscript('test-agent');
      expect(transcript).toBe(''); // empty array mapped to empty string
    });

    it('uses pre-cached serialized lines instead of re-serializing (#637)', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const events = [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } },
        { type: 'result', result: 'Done' },
      ];
      for (const event of events) {
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // Spy on JSON.stringify to verify it is NOT called during readTranscript
      const stringifySpy = vi.spyOn(JSON, 'stringify');
      stringifySpy.mockClear();

      const transcript = await readTranscript('test-agent');

      // readTranscript should not call JSON.stringify (it uses pre-cached lines)
      expect(stringifySpy).not.toHaveBeenCalled();

      // Verify content is still correct
      const lines = transcript!.split('\n').filter(l => l.trim());
      expect(lines.length).toBe(2);
      expect(lines[0]).toContain('"type":"assistant"');
      expect(lines[1]).toContain('"type":"result"');

      stringifySpy.mockRestore();
    });
  });

  // ============================================================
  // Environment handling
  // ============================================================
  describe('environment', () => {
    it('passes extra env vars and removes CLAUDECODE/CLAUDE_CODE_ENTRYPOINT', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test'], {
        ANTHROPIC_API_KEY: 'sk-test',
        CLUBHOUSE_AGENT_ID: 'test-agent',
        CLUBHOUSE_SCRATCH_DIR: '/test/scratch/test-agent',
      });

      // Not a batch shim, so it's spawned directly on every platform.
      expect(mockCpSpawn).toHaveBeenCalledWith(
        '/usr/local/bin/claude',
        ['-p', 'test'],
        expect.objectContaining({
          cwd: '/project',
          env: expect.objectContaining({
            ANTHROPIC_API_KEY: 'sk-test',
            CLUBHOUSE_AGENT_ID: 'test-agent',
            CLUBHOUSE_SCRATCH_DIR: '/test/scratch/test-agent',
          }),
        })
      );

      // CLAUDECODE and CLAUDE_CODE_ENTRYPOINT should be removed
      const envArg = (mockCpSpawn.mock.calls[0] as any[])[2].env;
      expect(envArg.CLAUDECODE).toBeUndefined();
      expect(envArg.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    });
  });

  // ============================================================
  // Windows shell wrapping
  // ============================================================
  describe('Windows spawn options', () => {
    it('runs a batch shim through cmd.exe with windowsVerbatimArguments on Windows', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await spawnHeadless('test-agent', '/project', 'C:\\npm\\claude.cmd', ['-p', 'test']);

        const spawnArgs = (mockCpSpawn.mock.calls[0] as any[]);
        expect(spawnArgs[0]).toBe('cmd.exe');
        expect(spawnArgs[1].slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
        expect(spawnArgs[1][4]).toContain('claude.cmd');
        expect(spawnArgs[1][4]).toContain('-p');
        expect(spawnArgs[2].windowsVerbatimArguments).toBe(true);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('spawns a non-batch binary directly without shell', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const spawnArgs = (mockCpSpawn.mock.calls[0] as any[]);
      expect(spawnArgs[0]).toBe('/usr/local/bin/claude');
      expect(spawnArgs[1]).toEqual(['-p', 'test']);
      const spawnOpts = spawnArgs[2];
      expect(spawnOpts.shell).toBeUndefined();
      expect(spawnOpts.windowsVerbatimArguments).toBeUndefined();
    });

    it('properly quotes arguments with spaces in Windows command line', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await spawnHeadless('test-agent', '/project', 'C:\\npm\\claude.cmd', ['-p', 'Fix the login bug', '--verbose']);

        const cmdLine = (mockCpSpawn.mock.calls[0] as any[])[1][4] as string;
        // Caret-escaped twice: once for cmd.exe /c, once for the shim's %* line.
        expect(cmdLine).toContain('^^^"Fix the login bug^^^"');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('caret-escapes percent signs in Windows command strings so %USERNAME% stays literal', async () => {
      const originalPlatform = process.platform;
      const originalUsername = process.env.USERNAME;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.USERNAME = 'builder';
      try {
        await spawnHeadless('test-agent', '/project', 'C:\\npm\\claude.cmd', ['%USERNAME%']);

        const cmdLine = (mockCpSpawn.mock.calls[0] as any[])[1][4] as string;
        expect(cmdLine).toContain('^^^%USERNAME^^^%');
        expect(cmdLine).not.toContain('%%');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        if (originalUsername === undefined) {
          delete process.env.USERNAME;
        } else {
          process.env.USERNAME = originalUsername;
        }
      }
    });
  });

  // ============================================================
  // Annex event bus bridge (headless → WebSocket pipeline)
  // ============================================================
  describe('annex event bus bridge', () => {
    it('emits hook events to annex event bus for stream-json tool_use', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/foo.ts' } }],
        },
      };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'test-agent',
        expect.objectContaining({ kind: 'pre_tool', toolName: 'Edit' })
      );
    });

    it('emits hook events to annex event bus for result/stop', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'result', result: 'Done!', cost_usd: 0.05, duration_ms: 3000 };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'test-agent',
        expect.objectContaining({ kind: 'stop', message: 'Done!' })
      );
    });

    it('emits hook events to annex event bus for post_tool (user tool_result)', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu_123' }] },
      };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'test-agent',
        expect.objectContaining({ kind: 'post_tool' })
      );
    });

    it('emits text-mode initial notification to annex event bus', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'test-agent',
        expect.objectContaining({
          kind: 'notification',
          message: expect.stringContaining('text output'),
        })
      );
    });

    it('emits stderr notification to annex event bus', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.stderr!.emit('data', Buffer.from('Warning: rate limit'));

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'test-agent',
        expect.objectContaining({
          kind: 'notification',
          message: 'Warning: rate limit',
        })
      );
    });

    it('emits text-mode stop event to annex event bus on close', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'test'], {}, 'text');
      mockEmitHookEvent.mockClear(); // clear initial notification

      mockProcess.stdout!.emit('data', Buffer.from('Fixed it.'));
      mockProcess.emit('close', 0);

      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'test-agent',
        expect.objectContaining({ kind: 'stop', message: 'Fixed it.' })
      );
    });

    it('emits emitPtyExit to annex event bus on normal close', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.emit('close', 0);

      expect(mockEmitPtyExit).toHaveBeenCalledWith('test-agent', 0);
    });

    it('emits emitPtyExit to annex event bus on non-zero close', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.emit('close', 1);

      expect(mockEmitPtyExit).toHaveBeenCalledWith('test-agent', 1);
    });

    it('emits emitPtyExit to annex event bus on process error', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.emit('error', new Error('spawn failed'));

      expect(mockEmitPtyExit).toHaveBeenCalledWith('test-agent', 1);
    });

    it('emits emitPtyExit only once when both error and close fire', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.emit('error', new Error('spawn failed'));
      mockProcess.emit('close', 1);

      expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // Transcript memory cap (Issue #319)
  // ============================================================
  describe('transcript memory cap', () => {
    it('tracks transcriptBytes as events are pushed', async () => {
      setMaxTranscriptBytes(1024 * 1024); // 1MB — high enough to not trigger eviction
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } };

      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      // readTranscript returns the in-memory transcript; verify it has content
      const transcript = await readTranscript('test-agent');
      expect(transcript).toContain('"type":"assistant"');

      // Push a second event and verify both are present
      const event2 = { type: 'result', result: 'Done' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event2) + '\n'));

      const transcript2 = await readTranscript('test-agent');
      expect(transcript2).toContain('"type":"assistant"');
      expect(transcript2).toContain('"type":"result"');
    });

    it('evicts old events when transcript exceeds cap', async () => {
      // Set a very small cap to trigger eviction quickly
      setMaxTranscriptBytes(500);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push events that collectively exceed 500 bytes
      for (let i = 0; i < 10; i++) {
        const event = { type: 'assistant', message: { content: [{ type: 'text', text: `Message ${i} ${'x'.repeat(100)}` }] } };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // The in-memory transcript should have fewer than 10 events due to eviction
      const transcript = await readTranscript('test-agent');
      // Since transcriptEvicted is true, readTranscript tries disk first.
      // Mock fsPromises.readFile rejects ENOENT, so it falls through to partial in-memory.
      // Count events in the returned string
      const lines = transcript!.split('\n').filter(l => l.trim());
      expect(lines.length).toBeLessThan(10);
      expect(lines.length).toBeGreaterThan(0);
    });

    it('keeps most recent events after eviction', async () => {
      setMaxTranscriptBytes(500);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push numbered events
      for (let i = 0; i < 10; i++) {
        const event = { type: 'result', result: `event-${i}-${'x'.repeat(80)}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // readTranscript falls through to partial in-memory (disk mock rejects)
      const transcript = await readTranscript('test-agent');
      // The last event should still be present
      expect(transcript).toContain('event-9');
      // Early events should have been evicted
      expect(transcript).not.toContain('event-0');
    });

    it('logs warning on first eviction', async () => {
      setMaxTranscriptBytes(200);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push enough data to trigger eviction
      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `msg-${i}-${'x'.repeat(100)}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // appLog should have been called with 'warn' about eviction
      expect(appLog).toHaveBeenCalledWith(
        'core:headless',
        'warn',
        expect.stringContaining('evicting old events'),
        expect.objectContaining({
          meta: expect.objectContaining({
            agentId: 'test-agent',
            evictedCount: expect.any(Number),
          }),
        })
      );
    });

    it('readTranscript falls back to disk when transcript is evicted', async () => {
      setMaxTranscriptBytes(200);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push enough data to trigger eviction
      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `msg-${i}-${'x'.repeat(100)}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // Now make fsPromises.readFile return full transcript data
      const fullTranscript = '{"type":"result","result":"full-disk-data"}\n';
      mockFsPromises.readFile.mockResolvedValueOnce(fullTranscript);

      const result = await readTranscript('test-agent');
      expect(result).toBe(fullTranscript);
      expect(mockFsPromises.readFile).toHaveBeenCalledWith(
        expect.stringContaining('test-agent.jsonl'),
        'utf-8'
      );
    });

    it('does not evict when under the cap', async () => {
      setMaxTranscriptBytes(1024 * 1024); // 1MB
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push a few small events — well under 1MB
      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `ok-${i}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      const transcript = await readTranscript('test-agent');
      const lines = transcript!.split('\n').filter(l => l.trim());
      expect(lines.length).toBe(5); // All events retained

      // No eviction warning should be logged
      expect(appLog).not.toHaveBeenCalledWith(
        'core:headless',
        'warn',
        expect.stringContaining('evicting'),
        expect.anything()
      );
    });

    it('setMaxTranscriptBytes changes the cap', async () => {
      // Start with a high cap
      setMaxTranscriptBytes(1024 * 1024);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push small events (~40 bytes each) under the high cap
      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `m${i}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // All 5 should be in memory
      let transcript = await readTranscript('test-agent');
      let lines = transcript!.split('\n').filter(l => l.trim());
      expect(lines.length).toBe(5);

      // Lower the cap — next event will push us over and trigger eviction
      // Each event is ~40 bytes, total ~240 bytes for 6 events.
      // With cap=150, target=112. Eviction removes oldest until under 112.
      setMaxTranscriptBytes(150);

      const event = { type: 'result', result: 'trigger' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      // Some old events should be evicted now
      transcript = await readTranscript('test-agent');
      lines = transcript!.split('\n').filter(l => l.trim());
      expect(lines.length).toBeLessThan(6);
      expect(lines.length).toBeGreaterThan(0);
      expect(transcript).toContain('trigger');
    });
  });

  describe('stderr memory cap', () => {
    it('retains recent stderr output when the buffer exceeds the cap', async () => {
      setMaxStderrBytes(70);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.stderr!.emit('data', Buffer.from(`first-${'x'.repeat(30)}`));
      mockProcess.stderr!.emit('data', Buffer.from(`second-${'y'.repeat(30)}`));
      mockProcess.stderr!.emit('data', Buffer.from(`third-${'z'.repeat(30)}`));

      mockProcess.emit('close', 1);

      expect(appLog).toHaveBeenCalledWith(
        'core:headless',
        'info',
        'Process exited',
        expect.objectContaining({
          meta: expect.objectContaining({
            agentId: 'test-agent',
            stderr: expect.stringContaining('third-'),
          }),
        }),
      );

      expect(appLog).not.toHaveBeenCalledWith(
        'core:headless',
        'info',
        'Process exited',
        expect.objectContaining({
          meta: expect.objectContaining({
            stderr: expect.stringContaining('first-'),
          }),
        }),
      );
    });

    it('setMaxStderrBytes changes the retention cap', async () => {
      setMaxStderrBytes(20);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      mockProcess.stderr!.emit('data', Buffer.from('alpha-alpha-alpha'));
      mockProcess.stderr!.emit('data', Buffer.from('beta'));
      mockProcess.emit('close', 1);

      expect(appLog).toHaveBeenCalledWith(
        'core:headless',
        'info',
        'Process exited',
        expect.objectContaining({
          meta: expect.objectContaining({
            stderr: 'beta',
          }),
        }),
      );
    });
  });

  // ============================================================
  // getTranscriptInfo (paginated API)
  // ============================================================
  describe('getTranscriptInfo', () => {
    beforeEach(() => {
      mockFsPromises.stat.mockReset();
      mockFsPromises.stat.mockRejectedValue(new Error('ENOENT'));
      mockCreateReadStream.mockImplementation(() =>
        new Readable({ read() { this.destroy(new Error('ENOENT')); } }),
      );
    });

    it('returns null for unknown agent with no transcript on disk', async () => {
      const info = await getTranscriptInfo('unknown-agent');
      expect(info).toBeNull();
    });

    it('returns in-memory info for active session', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event1 = { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } };
      const event2 = { type: 'result', result: 'Done' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event1) + '\n'));
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event2) + '\n'));

      const info = await getTranscriptInfo('test-agent');
      expect(info).not.toBeNull();
      expect(info!.totalEvents).toBe(2);
      expect(info!.fileSizeBytes).toBeGreaterThan(0);
    });

    it('returns disk info for completed session', async () => {
      const diskData = '{"type":"result","result":"ok"}\n{"type":"assistant","message":{}}\n';
      mockFsPromises.stat.mockResolvedValue({ size: diskData.length });
      mockCreateReadStream.mockReturnValue(Readable.from([diskData]));

      const info = await getTranscriptInfo('completed-agent');
      expect(info).not.toBeNull();
      expect(info!.totalEvents).toBe(2);
      expect(info!.fileSizeBytes).toBe(diskData.length);
    });

    it('uses running counters when session has evicted events (no disk I/O)', async () => {
      setMaxTranscriptBytes(200);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      // Push enough to trigger eviction
      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `msg-${i}-${'x'.repeat(100)}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // Should NOT read from disk — running counters are used instead
      const info = await getTranscriptInfo('test-agent');
      expect(info).not.toBeNull();
      expect(info!.totalEvents).toBe(5);
      expect(info!.fileSizeBytes).toBeGreaterThan(0);
      // Verify no disk reads were attempted
      expect(mockFsPromises.stat).not.toHaveBeenCalled();
      expect(mockCreateReadStream).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // readTranscriptPage (paginated API)
  // ============================================================
  describe('readTranscriptPage', () => {
    beforeEach(() => {
      mockCreateReadStream.mockImplementation(() =>
        new Readable({ read() { this.destroy(new Error('ENOENT')); } }),
      );
    });

    it('returns null for unknown agent with no transcript on disk', async () => {
      const page = await readTranscriptPage('unknown-agent', 0, 10);
      expect(page).toBeNull();
    });

    it('returns sliced events from in-memory session', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `event-${i}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      const page = await readTranscriptPage('test-agent', 1, 2);
      expect(page).not.toBeNull();
      expect(page!.totalEvents).toBe(5);
      expect(page!.events).toHaveLength(2);
      expect(page!.events[0].result).toBe('event-1');
      expect(page!.events[1].result).toBe('event-2');
    });

    it('returns empty events when offset exceeds total', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      const event = { type: 'result', result: 'only' };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

      const page = await readTranscriptPage('test-agent', 10, 5);
      expect(page).not.toBeNull();
      expect(page!.totalEvents).toBe(1);
      expect(page!.events).toHaveLength(0);
    });

    it('reads page from disk for completed session', async () => {
      const diskData = Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({ type: 'result', result: `disk-${i}` })
      ).join('\n') + '\n';

      mockCreateReadStream.mockReturnValue(Readable.from([diskData]));

      const page = await readTranscriptPage('completed-agent', 2, 2);
      expect(page).not.toBeNull();
      expect(page!.totalEvents).toBe(5);
      expect(page!.events).toHaveLength(2);
      expect(page!.events[0].result).toBe('disk-2');
      expect(page!.events[1].result).toBe('disk-3');
    });

    it('clamps page to available events', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      for (let i = 0; i < 3; i++) {
        const event = { type: 'result', result: `e-${i}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      // Request more events than available starting from offset 1
      const page = await readTranscriptPage('test-agent', 1, 100);
      expect(page!.events).toHaveLength(2);
      expect(page!.events[0].result).toBe('e-1');
      expect(page!.events[1].result).toBe('e-2');
    });

    it('falls back to disk when session has evicted events', async () => {
      setMaxTranscriptBytes(200);
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);

      for (let i = 0; i < 5; i++) {
        const event = { type: 'result', result: `msg-${i}-${'x'.repeat(100)}` };
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
      }

      const diskEvents = Array.from({ length: 5 }, (_, i) =>
        JSON.stringify({ type: 'result', result: `disk-${i}` })
      ).join('\n') + '\n';
      mockCreateReadStream.mockReturnValue(Readable.from([diskEvents]));

      const page = await readTranscriptPage('test-agent', 0, 3);
      expect(page).not.toBeNull();
      expect(page!.totalEvents).toBe(5);
      expect(page!.events).toHaveLength(3);
      expect(page!.events[0].result).toBe('disk-0');
    });

    it('only parses lines within the requested page window', async () => {
      // Build a transcript where we can verify selective parsing by checking
      // that only the requested page events are returned, while totalEvents
      // reflects the full line count (proving lines outside the window were
      // counted but not necessarily parsed).
      const diskData = Array.from({ length: 100 }, (_, i) =>
        JSON.stringify({ type: 'result', result: `event-${i}` })
      ).join('\n') + '\n';

      mockCreateReadStream.mockReturnValue(Readable.from([diskData]));

      const page = await readTranscriptPage('completed-agent', 50, 5);
      expect(page).not.toBeNull();
      expect(page!.totalEvents).toBe(100);
      expect(page!.events).toHaveLength(5);
      expect(page!.events[0].result).toBe('event-50');
      expect(page!.events[4].result).toBe('event-54');
    });

    it('skips malformed JSON lines gracefully', async () => {
      const diskData = [
        '{"type":"result","result":"good-0"}',
        'NOT VALID JSON',
        '{"type":"result","result":"good-1"}',
        '{"type":"result","result":"good-2"}',
      ].join('\n') + '\n';

      mockCreateReadStream.mockReturnValue(Readable.from([diskData]));

      const page = await readTranscriptPage('completed-agent', 0, 10);
      expect(page).not.toBeNull();
      // totalEvents counts all non-empty lines (including malformed)
      expect(page!.totalEvents).toBe(4);
      // But events only contains successfully parsed lines
      expect(page!.events).toHaveLength(3);
      expect(page!.events[0].result).toBe('good-0');
      expect(page!.events[2].result).toBe('good-2');
    });
  });

  // ============================================================
  // kill() timer race condition (Issue #326)
  // ============================================================
  describe('kill() — process identity guard', () => {
    it.each(['throws', 'returns false'])('keeps a headless session tracked when its final kill %s', async (failure) => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);
      mockProcess.kill.mockImplementation(() => {
        if (failure === 'throws') throw new Error('signal denied');
        return false;
      });
      kill('test-agent');
      vi.advanceTimersByTime(5000);
      expect(isHeadless('test-agent')).toBe(true);
      mockProcess.kill.mockReset();
      kill('test-agent');
      vi.advanceTimersByTime(5000);
      mockProcess.emit('close', null, 'SIGKILL');
      expect(isHeadless('test-agent')).toBe(false);
    });

    it('does not delete replacement session when old kill timer fires', async () => {
      // Spawn agent → kill it → spawn replacement
      const proc1 = createMockProcess();
      mockProcess = proc1;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);
      expect(isHeadless('test-agent')).toBe(true);

      // Kill the first session (starts 5s force-kill timer)
      kill('test-agent');

      // Simulate old process exiting naturally via close event
      proc1.emit('close', 0);

      // Spawn a replacement session with the same agentId
      const proc2 = createMockProcess();
      mockProcess = proc2;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test2']);
      expect(isHeadless('test-agent')).toBe(true);

      // Advance past the 5s force-kill timer from the first kill()
      vi.advanceTimersByTime(5000);

      // The replacement session MUST still exist
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('force-kills the correct process when timer fires on same session', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);

      kill('test-agent');
      mockProcess.kill.mockClear();

      // Advance to 5s force-kill timer
      vi.advanceTimersByTime(5000);

      // Process should have received SIGKILL
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
      // The session stays until the exit can be reported
      expect(isHeadless('test-agent')).toBe(true);
      mockProcess.emit('close', null, 'SIGKILL');
      expect(isHeadless('test-agent')).toBe(false);
    });

    it('clears kill timer when process exits via close event', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);

      kill('test-agent');
      mockProcess.kill.mockClear();

      // Simulate process exiting naturally before the 5s timer
      mockProcess.emit('close', 0);
      expect(isHeadless('test-agent')).toBe(false);

      // Advance past timer — should not throw or send extra SIGKILL
      vi.advanceTimersByTime(5000);
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL');
    });

    it('double kill() clears the first timer', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);

      // Kill twice rapidly
      kill('test-agent');
      kill('test-agent');
      mockProcess.kill.mockClear();

      // Advance to 5s — only one SIGKILL should fire
      vi.advanceTimersByTime(5000);
      const sigkillCalls = mockProcess.kill.mock.calls.filter(
        (c: string[]) => c[0] === 'SIGKILL'
      );
      expect(sigkillCalls.length).toBeLessThanOrEqual(1);
    });
  });

  // ============================================================
  // close/error handler race condition (CQ-2)
  // ============================================================
  describe('close/error handler — session replacement guard', () => {
    it('old process close handler does not delete replacement session', async () => {
      // Spawn first session
      const proc1 = createMockProcess();
      mockProcess = proc1;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);
      expect(isHeadless('test-agent')).toBe(true);

      // Spawn replacement — this kills the old process and creates new session
      const proc2 = createMockProcess();
      mockProcess = proc2;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test2']);
      expect(isHeadless('test-agent')).toBe(true);

      // Old process close handler fires AFTER replacement is stored
      proc1.emit('close', 0);

      // The replacement session MUST still exist
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('old process close handler does not broadcast PTY.EXIT for replaced session', async () => {
      const proc1 = createMockProcess();
      mockProcess = proc1;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);

      const proc2 = createMockProcess();
      mockProcess = proc2;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test2']);

      mockSend.mockClear();
      mockEmitPtyExit.mockClear();

      // Old process closes after replacement
      proc1.emit('close', 0);

      // No exit broadcast should have been sent
      const exitCalls = mockSend.mock.calls.filter(
        (call) => call[0] === IPC.PTY.EXIT
      );
      expect(exitCalls).toHaveLength(0);
      expect(mockEmitPtyExit).not.toHaveBeenCalled();
    });

    it('old process close handler does not call onExit for replaced session', async () => {
      const onExit = vi.fn();
      const proc1 = createMockProcess();
      mockProcess = proc1;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);

      const proc2 = createMockProcess();
      mockProcess = proc2;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test2'], {}, 'stream-json', onExit);

      // Old process closes after replacement
      proc1.emit('close', 0);

      // onExit should NOT have been called for the replaced session
      expect(onExit).not.toHaveBeenCalled();
    });

    it('old process error handler does not delete replacement session', async () => {
      const proc1 = createMockProcess();
      mockProcess = proc1;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);

      const proc2 = createMockProcess();
      mockProcess = proc2;
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test2']);

      // Old process error fires after replacement
      proc1.emit('error', new Error('spawn failed'));

      // The replacement session MUST still exist
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('current session close handler still cleans up normally', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], {}, 'stream-json', onExit);
      expect(isHeadless('test-agent')).toBe(true);

      mockProcess.emit('close', 0);

      expect(isHeadless('test-agent')).toBe(false);
      expect(onExit).toHaveBeenCalledWith('test-agent', 0);
    });
  });

  // ============================================================
  // Stale session sweep (Issue #326)
  // ============================================================
  describe('stale session sweep', () => {
    describe('finalization faults (#2839)', () => {
      const faults = (['close', 'error', 'sweep'] as const).flatMap(route =>
        (['normalizer', 'JSON write', 'text write', 'parser end'] as const).map(fault => ({ route, fault })));
      it.each(faults)('keeps mandatory cleanup after throwing $fault on $route', async ({ route, fault }) => {
        const onExit = vi.fn();
        mockProcess = createMockProcess();
        const normalize = vi.fn(() => { throw new Error('tail normalization failed'); });
        await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined,
          fault === 'text write' ? 'text' : 'stream-json', onExit, undefined,
          fault === 'normalizer' ? () => normalize : undefined);
        const session = _internal.sessions.get('test-agent')!;
        const parser = session.parser;
        const flush = parser ? vi.spyOn(parser, 'flush') : undefined;
        const parserEnd = () => { throw new Error('tail listener failed'); };
        if (fault === 'parser end') parser!.on('end', parserEnd);
        mockProcess.stdout!.emit('data', Buffer.from(fault === 'text write' ? 'text tail' : '{"type":"result"}'));
        if (fault === 'text write' || fault === 'JSON write') mockWriteStream.write.mockImplementationOnce(() => { throw new Error('tail write failed'); });
        mockWriteStream.end.mockClear();
        mockEmitPtyExit.mockClear();
        vi.mocked(appLog).mockClear();
        const finish = () => {
          if (route === 'close') mockProcess.emit('close', 2, null);
          else if (route === 'error') mockProcess.emit('error', new Error('primary process error'));
          else {
            mockProcess.exitCode = 2;
            mockProcess.emit('exit', 2, null);
            startStaleSweep();
            vi.advanceTimersByTime(30_000);
            stopStaleSweep();
          }
        };
        expect(finish).not.toThrow();
        expect(isHeadless('test-agent')).toBe(false);
        expect(onExit).toHaveBeenCalledExactlyOnceWith('test-agent', route === 'error' ? 1 : 2);
        expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
        if (route === 'error') expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 1, 'primary process error');
        expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
        expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Headless finalization step failed', expect.objectContaining({
          meta: expect.objectContaining({ agentId: 'test-agent', step: fault === 'text write' ? 'text result' : fault === 'parser end' ? 'parser flush' : 'transcript event' }),
        }));
        for (const stream of [mockProcess.stdout!, mockProcess.stderr!]) {
          expect(stream.listenerCount('data')).toBe(0);
          expect(stream.listenerCount('end')).toBe(0);
        }
        expect(parser?.listenerCount('line') ?? 0).toBe(0);
        mockProcess.emit('close', 2, null);
        mockProcess.emit('error', new Error('late error'));
        expect(flush?.mock.calls.length ?? 1).toBe(1);
        expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
        expect(onExit).toHaveBeenCalledTimes(1);
        expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
        parser?.off('end', parserEnd);
      });

      const replacements = (['stream-json', 'text'] as const).flatMap(kind => [false, true].map(closed => ({ kind, closed })));
      it.each(replacements)('refuses old $kind tail hooks after replacement (replacement closed: $closed)', async ({ kind, closed }) => {
        const oldExit = vi.fn();
        await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, kind, oldExit);
        const oldProcess = mockProcess;
        oldProcess.stdout!.emit('data', Buffer.from(kind === 'text' ? 'old tail' : '{"type":"result","result":"old tail"}'));
        oldProcess.stderr!.emit('data', Buffer.from([0xe2]));
        mockProcess = createMockProcess();
        await spawnHeadless('test-agent', '/project', '/fake/cli', []);
        const replacement = _internal.sessions.get('test-agent');
        if (closed) mockProcess.emit('close', 0, null);
        mockSend.mockClear();
        mockEmitHookEvent.mockClear();
        mockEmitPtyExit.mockClear();
        oldProcess.emit('close', 0, null);
        expect(_internal.sessions.get('test-agent')).toBe(closed ? undefined : replacement);
        expect(mockEmitHookEvent).not.toHaveBeenCalled();
        expect(mockSend).not.toHaveBeenCalled();
        expect(mockEmitPtyExit).not.toHaveBeenCalled();
        expect(oldExit).not.toHaveBeenCalled();
      });

      it('continues after throwing stderr-tail and registry listeners while keeping the primary error', async () => {
        const onExit = vi.fn(() => { throw new Error('registry callback failed'); });
        await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', onExit);
        mockProcess.stderr!.emit('data', Buffer.from([0xe2]));
        mockEmitHookEvent.mockImplementationOnce(() => { throw new Error('stderr tail listener failed'); });
        expect(() => mockProcess.emit('error', new Error('primary failure'))).not.toThrow();
        expect(isHeadless('test-agent')).toBe(false);
        expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
        expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 1, 'primary failure');
        expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
        for (const step of ['stderr finish', 'registry exit']) {
          expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Headless finalization step failed', expect.objectContaining({ meta: expect.objectContaining({ step }) }));
        }
        mockProcess.emit('close', 0, null);
        expect(onExit).toHaveBeenCalledTimes(1);
        expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
      });

      it('releases transcript tracking and attempts destroy when end throws', async () => {
        const pending = _internal.closingTranscripts.size;
        const onExit = vi.fn();
        await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', onExit);
        mockWriteStream.end.mockImplementationOnce(() => { throw new Error('end failed'); });
        expect(() => mockProcess.emit('close', 3, null)).not.toThrow();
        await Promise.resolve();
        expect(_internal.closingTranscripts.size).toBe(pending);
        expect(mockWriteStream.destroy).toHaveBeenCalledTimes(1);
        expect(isHeadless('test-agent')).toBe(false);
        expect(onExit).toHaveBeenCalledExactlyOnceWith('test-agent', 3);
        expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
        expect(appLog).toHaveBeenCalledWith('core:headless', 'error', 'Headless finalization step failed', expect.objectContaining({ meta: expect.objectContaining({ step: 'transcript end', error: 'end failed' }) }));
      });
    });

    it('lets close drain final output when exit occurs just before a sweep (#2839)', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', onExit);
      startStaleSweep();
      vi.advanceTimersByTime(29_999);
      mockProcess.exitCode = 0;
      mockProcess.emit('exit', 0, null);
      vi.advanceTimersByTime(1);
      expect(isHeadless('test-agent')).toBe(true);
      expect(onExit).not.toHaveBeenCalled();
      mockProcess.stdout!.emit('data', Buffer.from('{"type":"result","result":"drained"}'));
      mockProcess.stderr!.emit('data', Buffer.from('last diagnostic'));
      mockProcess.emit('close', 0, null);
      expect(mockWriteStream.write).toHaveBeenCalledWith(expect.stringContaining('"result":"drained"'));
      expect(onExit).toHaveBeenCalledExactlyOnceWith('test-agent', 0);
      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 0, 'last diagnostic');
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
    });

    it('finalizes a missed exit once after observation grace and refuses late output (#2839)', async () => {
      const pendingTranscripts = _internal.closingTranscripts.size;
      let finishTranscript!: () => void;
      mockWriteStream.end.mockImplementationOnce((cb: () => void) => { finishTranscript = cb; });
      const onExit = vi.fn(() => ({ writes: [...mockWriteStream.write.mock.calls], ends: mockWriteStream.end.mock.calls.length }));
      await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', onExit);
      const session = _internal.sessions.get('test-agent')!;
      const flush = vi.spyOn(session.parser!, 'flush');
      mockProcess.stdout!.emit('data', Buffer.from('{"type":"result","result":"last line"}'));
      mockProcess.stderr!.emit('data', Buffer.from('stderr tail'));
      mockProcess.exitCode = 1; // Even the exit event is missing.
      startStaleSweep();
      vi.advanceTimersByTime(30_000);
      expect(isHeadless('test-agent')).toBe(true);
      expect(onExit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30_000);
      expect(isHeadless('test-agent')).toBe(false);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(session.parser!.listenerCount('line')).toBe(0);
      expect(mockProcess.listenerCount('exit')).toBe(0);
      expect(onExit).toHaveBeenCalledExactlyOnceWith('test-agent', 1);
      expect(onExit.mock.results[0].value).toEqual({ writes: [[expect.stringContaining('"result":"last line"')]], ends: 1 });
      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 1, 'stderr tail');
      expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
      for (const stream of [mockProcess.stdout!, mockProcess.stderr!]) {
        expect(stream.listenerCount('data')).toBe(0);
        expect(stream.listenerCount('end')).toBe(0);
      }
      const writes = mockWriteStream.write.mock.calls.length;
      const hooks = mockEmitHookEvent.mock.calls.length;
      mockProcess.stdout!.emit('data', Buffer.from('{"type":"result","result":"too late"}\n'));
      mockProcess.stderr!.emit('data', Buffer.from('too late'));
      mockProcess.stdout!.emit('end');
      mockProcess.stderr!.emit('end');
      mockProcess.emit('close', 1, null);
      mockProcess.emit('error', new Error('late error'));
      vi.advanceTimersByTime(60_000);
      expect(mockWriteStream.write).toHaveBeenCalledTimes(writes);
      expect(mockEmitHookEvent).toHaveBeenCalledTimes(hooks);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledTimes(1);
      expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
      expect(_internal.closingTranscripts.size).toBe(pendingTranscripts + 1);
      finishTranscript();
      await Promise.resolve();
      expect(_internal.closingTranscripts.size).toBe(pendingTranscripts);
    });

    it.each([false, true])('sweep synthesizes text once and drains decoders (pipes ended: %s) (#2839)', async (pipesEnded) => {
      await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'text');
      mockProcess.stdout!.emit('data', Buffer.from([0x68, 0x69, 0xe2]));
      mockProcess.stderr!.emit('data', Buffer.from([0x65, 0xe2]));
      if (pipesEnded) {
        mockProcess.stdout!.emit('end');
        mockProcess.stderr!.emit('end');
      }
      mockProcess.exitCode = 0;
      mockProcess.emit('exit', 0, null);
      startStaleSweep();
      vi.advanceTimersByTime(30_000);
      const results = mockWriteStream.write.mock.calls.map(([line]) => JSON.parse(line));
      expect(results).toEqual([expect.objectContaining({ type: 'result', result: 'hi�' })]);
      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 0, 'e\n�');
      mockProcess.emit('close', 0, null);
      expect(mockWriteStream.write).toHaveBeenCalledTimes(1);
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
      expect(mockEmitHookEvent.mock.calls.filter(([, event]) => event.kind === 'stop')).toHaveLength(1);
    });

    it.each(['close', 'error'] as const)('finalizes %s once, preserving unrelated stream listeners (#2839)', async (first) => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', onExit);
      const session = _internal.sessions.get('test-agent')!;
      const flush = vi.spyOn(session.parser!, 'flush');
      const unrelated = vi.fn();
      for (const stream of [mockProcess.stdout!, mockProcess.stderr!]) {
        stream.on('data', unrelated);
        stream.on('end', unrelated);
      }
      mockProcess.stdout!.emit('data', Buffer.from('{"type":"result","result":"buffered"}'));
      if (first === 'close') mockProcess.emit('close', 0, null);
      else mockProcess.emit('error', new Error('process failed'));
      mockProcess.emit('close', 0, null);
      mockProcess.emit('error', new Error('late error'));
      expect(flush).toHaveBeenCalledTimes(1);
      expect(session.parser!.listenerCount('line')).toBe(0);
      expect(mockWriteStream.write).toHaveBeenCalledTimes(1);
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledExactlyOnceWith('test-agent', first === 'error' ? 1 : 0);
      expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
      for (const stream of [mockProcess.stdout!, mockProcess.stderr!]) {
        expect(stream.listeners('data')).toEqual([unrelated]);
        expect(stream.listeners('end')).toEqual([unrelated]);
      }
      mockProcess.stdout!.emit('data', Buffer.from('{"type":"result"}\n'));
      mockProcess.stderr!.emit('data', Buffer.from('late diagnostic'));
      expect(mockWriteStream.write).toHaveBeenCalledTimes(1);
    });

    it('a swept session cannot finalize a later replacement again (#2839)', async () => {
      const oldExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', oldExit);
      const oldProcess = mockProcess;
      oldProcess.signalCode = 'SIGTERM';
      oldProcess.emit('exit', null, 'SIGTERM');
      startStaleSweep();
      vi.advanceTimersByTime(30_000);
      expect(oldExit).toHaveBeenCalledTimes(1);
      mockProcess = createMockProcess();
      const replacementExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/fake/cli', [], undefined, 'stream-json', replacementExit);
      const replacement = _internal.sessions.get('test-agent');
      mockSend.mockClear();
      mockEmitPtyExit.mockClear();
      mockWriteStream.end.mockClear();
      oldProcess.stdout!.emit('data', Buffer.from('{"type":"result"}\n'));
      oldProcess.emit('close', null, 'SIGTERM');
      oldProcess.emit('error', new Error('late error'));
      vi.advanceTimersByTime(60_000);
      expect(_internal.sessions.get('test-agent')).toBe(replacement);
      expect(replacementExit).not.toHaveBeenCalled();
      expect(oldExit).toHaveBeenCalledTimes(1);
      expect(mockEmitPtyExit).not.toHaveBeenCalled();
      expect(mockSend.mock.calls.filter(([channel]) => channel === IPC.PTY.EXIT)).toHaveLength(0);
      expect(mockWriteStream.end).not.toHaveBeenCalled();
    });

    it('startStaleSweep and stopStaleSweep are idempotent', async () => {
      startStaleSweep();
      startStaleSweep();
      stopStaleSweep();
      stopStaleSweep();
    });

    it('sweep cleans up sessions whose processes have exited without close event', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);
      expect(isHeadless('test-agent')).toBe(true);

      // Simulate process exiting without firing close/error event
      // by setting exitCode directly (as Node.js does when process exits)
      (mockProcess as any).exitCode = 1;

      startStaleSweep();
      vi.advanceTimersByTime(60_000); // First observation plus a full drain grace.

      // Sweep should have detected the stale session
      expect(isHeadless('test-agent')).toBe(false);
    });

    it('sweep does not remove sessions with live processes', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);
      expect(isHeadless('test-agent')).toBe(true);
      // exitCode is null for running processes (set by createMockProcess)
      expect(mockProcess.exitCode).toBeNull();

      startStaleSweep();
      vi.advanceTimersByTime(30_000);

      // Session should still exist — process hasn't exited
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('sweep invokes onExit callback so registry is cleaned up (#566)', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], undefined, 'stream-json', onExit);
      expect(isHeadless('test-agent')).toBe(true);

      // Simulate process exiting without firing close event
      (mockProcess as any).exitCode = 1;

      startStaleSweep();
      vi.advanceTimersByTime(60_000);

      // Session should be cleaned up and onExit should have been called
      expect(isHeadless('test-agent')).toBe(false);
      expect(onExit).toHaveBeenCalledWith('test-agent', 1);
    });

    it('sweep treats a process killed by a signal as exited (#2813)', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], undefined, 'stream-json', onExit);

      (mockProcess as any).signalCode = 'SIGTERM';

      startStaleSweep();
      vi.advanceTimersByTime(60_000);

      expect(isHeadless('test-agent')).toBe(false);
      expect(onExit).toHaveBeenCalledWith('test-agent', 128 + os.constants.signals.SIGTERM);
    });

    it('does not escalate to SIGKILL once SIGTERM has ended the process (#2813)', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test']);
      kill('test-agent');
      (mockProcess as any).signalCode = 'SIGTERM';
      mockProcess.kill.mockClear();

      vi.advanceTimersByTime(5000);

      expect(mockProcess.kill).not.toHaveBeenCalled();
      expect(vi.mocked(appLog).mock.calls.filter((c) => c[2] === 'Failed to kill headless process')).toEqual([]);
      expect(isHeadless('test-agent')).toBe(true);
    });

    it('a close after the sweep does not report the exit twice (#2813)', async () => {
      const onExit = vi.fn();
      await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'test'], undefined, 'stream-json', onExit);
      (mockProcess as any).exitCode = 0;

      startStaleSweep();
      vi.advanceTimersByTime(60_000);
      expect(isHeadless('test-agent')).toBe(false);
      mockProcess.emit('close', 0);

      expect(onExit).toHaveBeenCalledTimes(1);
      expect(mockEmitPtyExit).toHaveBeenCalledTimes(1);
      expect(mockWriteStream.end).toHaveBeenCalledTimes(1);
    });

    describe('live run diagnostics (#2813)', () => {
      const liveReports = () => vi.mocked(appLog).mock.calls.filter((c) => c[2] === 'Headless run still live and quiet');
      const reportMeta = (call: ReturnType<typeof liveReports>[number]) => call[3]?.meta as Record<string, unknown>;
      const PROMPT = 'super secret prompt';

      it('reports a quiet run with its pid, last event and result, then backs off', async () => {
        await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', PROMPT]);
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify({ type: 'assistant.message', data: { content: PROMPT } }) + '\n'));
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: PROMPT }) + '\n'));

        startStaleSweep();
        vi.advanceTimersByTime(30_000);
        expect(liveReports()).toHaveLength(0);

        vi.advanceTimersByTime(30_000);
        expect(liveReports()).toHaveLength(1);
        expect(liveReports()[0][1]).toBe('warn');
        expect(reportMeta(liveReports()[0])).toMatchObject({
          agentId: 'test-agent',
          pid: 12345,
          resultSeen: true,
          msSinceLastEvent: 60_000,
          msSinceResult: 60_000,
          events: 2,
          rawEventTypes: { 'assistant.message': 1, result: 1 },
        });
        expect(JSON.stringify(liveReports()[0][3])).not.toContain(PROMPT);

        // The next report waits for twice the quiet time.
        vi.advanceTimersByTime(30_000);
        expect(liveReports()).toHaveLength(1);
        vi.advanceTimersByTime(30_000);
        expect(liveReports()).toHaveLength(2);
      });

      it('logs a run with no result at info, and starts over when output resumes', async () => {
        await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'x']);

        startStaleSweep();
        vi.advanceTimersByTime(60_000);
        expect(liveReports()).toHaveLength(1);
        expect(liveReports()[0][1]).toBe('info');
        expect(reportMeta(liveReports()[0])).toMatchObject({ resultSeen: false, msSinceLastEvent: null, msSinceResult: null });

        mockProcess.stdout!.emit('data', Buffer.from('{"type":"session.info"}\n'));
        vi.advanceTimersByTime(30_000);
        expect(liveReports()).toHaveLength(1);
        vi.advanceTimersByTime(30_000);
        expect(liveReports()).toHaveLength(2);
      });

      it('keeps the set of raw event types bounded', async () => {
        await spawnHeadless('test-agent', '/project', '/usr/bin/copilot', ['-p', 'x']);
        const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: `t${i}` })).join('\n') + '\n';
        mockProcess.stdout!.emit('data', Buffer.from(lines));

        startStaleSweep();
        vi.advanceTimersByTime(60_000);

        const types = reportMeta(liveReports()[0]).rawEventTypes as Record<string, number>;
        expect(Object.keys(types)).toHaveLength(33);
        expect(types['(other)']).toBe(8);
      });

      it('adds the same facts to the exit line', async () => {
        await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'x']);
        mockProcess.stdout!.emit('data', Buffer.from('{"type":"result","result":"done"}\n'));
        mockProcess.emit('close', 0);

        const line = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'Process exited');
        expect(line?.[3]?.meta).toMatchObject({ pid: 12345, resultSeen: true, rawEventTypes: { result: 1 }, exitCode: 0 });
      });

      it('writes one usage line for the run, with what it reported and no text', async () => {
        await spawnHeadless('test-agent', '/project', '/usr/bin/claude', ['-p', 'x']);
        mockProcess.stdout!.emit('data', Buffer.from([
          JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'private words' }], usage: { input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 2 } } }),
          JSON.stringify({ type: 'result', result: 'done' }),
        ].join('\n') + '\n'));
        mockProcess.emit('close', 0);

        const lines = vi.mocked(appLog).mock.calls.filter((c) => c[0] === 'core:usage');
        expect(lines).toHaveLength(1);
        expect(lines[0][2]).toBe('Usage turn');
        expect(lines[0][3]?.meta).toMatchObject({ agentId: 'test-agent', kind: 'run', driver: 'headless', input: 10, cachedInput: 7, output: 2, source: 'summed_calls', stopReason: 'completed' });
        expect(JSON.stringify(lines)).not.toContain('private words');
      });

      it('names the CLI, model and effort a durable agent run started with, having no quick-run record', async () => {
        await spawnHeadless('test-agent', '/project', '/usr/bin/codex', ['exec'], undefined, 'stream-json', undefined, undefined, undefined, undefined, undefined, { provider: 'codex-cli', model: 'gpt-x', effort: 'high' });
        mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'done', message: { usage: { input_tokens: 5, output_tokens: 1 } } }) + '\n'));
        mockProcess.emit('close', 0);

        const [line] = vi.mocked(appLog).mock.calls.filter((c) => c[0] === 'core:usage');
        expect(line[3]?.meta).toMatchObject({ provider: 'codex-cli', model: 'gpt-x', effort: 'high', requested: true, input: 5, output: 1 });
      });
    });
  });

  // ============================================================
  // command prefix
  // ============================================================
  describe('command prefix', () => {
    it('wraps spawn via shell with prefix on Unix', async () => {
      if (process.platform === 'win32') return;

      await spawnHeadless(
        'test-agent', '/project', '/usr/local/bin/claude',
        ['-p', 'test'], undefined, 'stream-json', undefined,
        '. ./init.sh',
      );

      expect(mockCpSpawn).toHaveBeenCalledWith(
        'sh',
        ['-c', '. ./init.sh && exec "$@"', '_', '/usr/local/bin/claude', '-p', 'test'],
        expect.objectContaining({
          cwd: '/project',
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      );
    });

    it('prepends prefix in cmd.exe command line on Windows', async () => {
      if (process.platform !== 'win32') return;

      await spawnHeadless(
        'test-agent', '/project', 'C:\\path\\claude.cmd',
        ['-p', 'test'], undefined, 'stream-json', undefined,
        '. .\\init.ps1',
      );

      const callArgs = mockCpSpawn.mock.calls[0];
      expect(callArgs[0]).toBe('cmd.exe');
      const cmdLine = callArgs[1][4] as string;
      expect(cmdLine).toContain('. .\\init.ps1 & ');
    });

    it('spawns directly when no prefix is set', async () => {
      if (process.platform === 'win32') return;

      await spawnHeadless(
        'test-agent', '/project', '/usr/local/bin/claude',
        ['-p', 'test'], undefined, 'stream-json', undefined,
        undefined,
      );

      expect(mockCpSpawn).toHaveBeenCalledWith(
        '/usr/local/bin/claude',
        ['-p', 'test'],
        expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
      );
    });
  });
});

// ============================================================
// Extracted helper unit tests
// ============================================================

describe('headless-manager _internal helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T10:00:00Z'));
    mockProcess = createMockProcess();
    mockWriteStream.write.mockClear();
    mockWriteStream.end.mockClear();
    mockEmitHookEvent.mockClear();
    mockEmitPtyExit.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('prepareSpawnEnv', () => {
    it('merges shell environment with extra env and cleans the result', () => {
      const result = _internal.prepareSpawnEnv({ API_KEY: 'secret' });

      // cleanSpawnEnv removes CLAUDECODE and CLAUDE_CODE_ENTRYPOINT
      expect(result).toHaveProperty('PATH', '/usr/local/bin');
      expect(result).toHaveProperty('API_KEY', 'secret');
      expect(result).not.toHaveProperty('CLAUDECODE');
    });

    it('strips inherited Claude Code host-session vars and keeps user Claude config', async () => {
      const shell = await import('../util/shell');
      vi.mocked(shell.getShellEnvironment).mockReturnValueOnce({ PATH: '/usr/local/bin', ...HOST_SESSION_ENV_FIXTURE });
      const result = _internal.prepareSpawnEnv({ ...USER_CLAUDE_CONFIG_FIXTURE, CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/host.sock' });
      for (const key of Object.keys(HOST_SESSION_ENV_FIXTURE)) expect(result).not.toHaveProperty(key);
      expect(result).toMatchObject({ PATH: '/usr/local/bin', ...USER_CLAUDE_CONFIG_FIXTURE });
    });

    it('works without extra env', () => {
      const result = _internal.prepareSpawnEnv();
      expect(result).toHaveProperty('PATH', '/usr/local/bin');
    });
  });

  describe('spawnProcess', () => {
    const env = { PATH: '/usr/bin' };
    const cwd = '/test/project';

    it('spawns directly when no commandPrefix on non-Windows', () => {
      if (process.platform === 'win32') return;

      _internal.spawnProcess('/usr/bin/claude', ['--flag'], cwd, env);

      expect(mockCpSpawn).toHaveBeenCalledWith('/usr/bin/claude', ['--flag'], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    });

    it('spawns via shell with commandPrefix on non-Windows', () => {
      if (process.platform === 'win32') return;

      _internal.spawnProcess('/usr/bin/claude', ['--flag'], cwd, env, '. ./init.sh');

      expect(mockCpSpawn).toHaveBeenCalledWith(
        'sh',
        ['-c', '. ./init.sh && exec "$@"', '_', '/usr/bin/claude', '--flag'],
        { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    });

    it('returns the spawned ChildProcess', () => {
      const proc = _internal.spawnProcess('/usr/bin/claude', [], cwd, env);
      expect(proc).toBe(mockProcess);
    });
  });

  describe('createSessionRecord', () => {
    it('creates a session with stream-json parser', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');

      expect(session.agentId).toBe('agent-1');
      expect(session.process).toBe(mockProcess);
      expect(session.outputKind).toBe('stream-json');
      expect(session.parser).not.toBeNull();
      expect(session.transcript).toEqual([]);
      expect(session.transcriptLines).toEqual([]);
      expect(session.transcriptEventSizes).toEqual([]);
      expect(session.transcriptBytes).toBe(0);
      expect(session.transcriptEvicted).toBe(false);
      expect(session.totalTranscriptEvents).toBe(0);
      expect(session.totalTranscriptBytesWritten).toBe(0);
      expect(session.transcriptPath).toBe('/tmp/t.jsonl');
      expect(session.startedAt).toBeGreaterThan(0);
    });

    it('creates a session without parser for text mode', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'text', '/tmp/t.jsonl');

      expect(session.parser).toBeNull();
      expect(session.outputKind).toBe('text');
    });
  });

  describe('appendTranscriptEvent', () => {
    it('appends event to session arrays and writes to log stream', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');
      const event = { type: 'assistant', message: { role: 'assistant', content: [] } };

      _internal.appendTranscriptEvent(session, event, mockWriteStream as any);

      expect(session.transcript).toHaveLength(1);
      expect(session.transcript[0]).toBe(event);
      expect(session.transcriptLines).toHaveLength(1);
      expect(session.transcriptEventSizes).toHaveLength(1);
      expect(session.transcriptBytes).toBeGreaterThan(0);
      expect(session.totalTranscriptEvents).toBe(1);
      expect(session.totalTranscriptBytesWritten).toBeGreaterThan(0);
      expect(mockWriteStream.write).toHaveBeenCalledWith(JSON.stringify(event) + '\n');
    });

    it('accumulates bytes across multiple events', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');

      _internal.appendTranscriptEvent(session, { type: 'assistant' }, mockWriteStream as any);
      const bytesAfterFirst = session.transcriptBytes;

      _internal.appendTranscriptEvent(session, { type: 'result', result: 'done' }, mockWriteStream as any);
      expect(session.transcriptBytes).toBeGreaterThan(bytesAfterFirst);
      expect(session.totalTranscriptEvents).toBe(2);
      expect(session.transcript).toHaveLength(2);
    });
  });

  describe('emitTextModeNotification', () => {
    it('broadcasts notification for text output mode', () => {
      _internal.emitTextModeNotification('agent-1', 'text');

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'agent-1',
        expect.objectContaining({
          kind: 'notification',
          message: 'Agent running (text output — live events unavailable)',
        }),
      );
      expect(mockEmitHookEvent).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({ kind: 'notification' }),
      );
    });

    it('does nothing for stream-json mode', () => {
      _internal.emitTextModeNotification('agent-1', 'stream-json');

      expect(mockSend).not.toHaveBeenCalled();
      expect(mockEmitHookEvent).not.toHaveBeenCalled();
    });
  });

  describe('setupTranscriptPipeline', () => {
    it('wires parser line events to transcript and log stream', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');
      _internal.setupTranscriptPipeline(session, mockWriteStream as any, 'agent-1');

      const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } };
      session.parser!.emit('line', event);

      expect(session.transcript).toHaveLength(1);
      expect(mockWriteStream.write).toHaveBeenCalledWith(JSON.stringify(event) + '\n');
    });

    it('emits hook events for tool_use blocks', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');
      _internal.sessions.set('agent-1', session);
      _internal.setupTranscriptPipeline(session, mockWriteStream as any, 'agent-1');

      const event = {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/foo' } }],
        },
      };
      session.parser!.emit('line', event);

      expect(mockSend).toHaveBeenCalledWith(
        IPC.AGENT.HOOK_EVENT,
        'agent-1',
        expect.objectContaining({ kind: 'pre_tool', toolName: 'Read' }),
      );
      _internal.sessions.delete('agent-1');
    });

    it('does nothing when session has no parser (text mode)', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'text', '/tmp/t.jsonl');
      _internal.setupTranscriptPipeline(session, mockWriteStream as any, 'agent-1');

      // No parser means no listeners attached — nothing to emit
      expect(session.parser).toBeNull();
      expect(mockWriteStream.write).not.toHaveBeenCalled();
    });
  });

  // ── BUG-04: CWD Validation ──────────────────────────────────────────

  describe('spawnHeadless CWD validation', () => {
    // Otherwise the stale-session sweep in another test reports these runs too.
    afterEach(() => { mockProcess.emit('close', 0); });

    it('beforeSpawn: a run revoked while the cwd is checked never spawns, and the run it would replace is left alone (#3613 P5)', async () => {
      await spawnHeadless('fence-cwd', '/valid/path', '/usr/bin/agent', []);
      mockCpSpawn.mockClear();
      vi.mocked(killStructuredChild).mockClear();
      let allowed = true;
      let releaseCwd!: () => void;
      mockValidateSpawnCwd.mockImplementationOnce(() => new Promise((resolve) => { releaseCwd = () => resolve('/valid/path'); }));
      const spawning = spawnHeadless('fence-cwd', '/valid/path', '/usr/bin/agent', [], undefined, 'stream-json', undefined, undefined, undefined,
        () => { if (!allowed) throw new Error('authorization_revoked'); });
      await vi.waitFor(() => expect(releaseCwd).toBeTypeOf('function'));
      allowed = false;
      releaseCwd();
      await expect(spawning).rejects.toThrow('authorization_revoked');
      expect(mockCpSpawn).not.toHaveBeenCalled();
      expect(killStructuredChild).not.toHaveBeenCalled();
    });

    it('beforeSpawn: a run revoked while its logs directory is made (the last await) never spawns (#3613 P5)', async () => {
      let allowed = true;
      let releaseLogs!: () => void;
      // ensureLogsDir is fs.promises.mkdir: held open, as a slow disk would.
      mockFsPromises.mkdir.mockImplementationOnce(() => new Promise((resolve) => { releaseLogs = () => resolve(undefined); }));
      const beforeSpawn = vi.fn(() => { if (!allowed) throw new Error('authorization_revoked'); });
      const spawning = spawnHeadless('fence-last', '/valid/path', '/usr/bin/agent', [], undefined, 'stream-json', undefined, undefined, undefined, beforeSpawn);
      await vi.waitFor(() => expect(releaseLogs).toBeTypeOf('function'));
      // The cwd check is behind it, and passed.
      expect(beforeSpawn).toHaveBeenCalledTimes(1);
      allowed = false;
      releaseLogs();
      await expect(spawning).rejects.toThrow('authorization_revoked');
      expect(beforeSpawn).toHaveBeenCalledTimes(2);
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });

    it('beforeSpawn: still allowed, the run spawns as before (#3613 P5)', async () => {
      const beforeSpawn = vi.fn();
      await spawnHeadless('fence-ok', '/valid/path', '/usr/bin/agent', [], undefined, 'stream-json', undefined, undefined, undefined, beforeSpawn);
      expect(beforeSpawn).toHaveBeenCalledTimes(2);
      expect(mockCpSpawn).toHaveBeenCalledOnce();
    });

    it('calls validateSpawnCwd before spawning', async () => {
      await spawnHeadless('cwd-test', '/valid/path', '/usr/bin/agent', []);
      expect(mockValidateSpawnCwd).toHaveBeenCalledWith('/valid/path');
      // Spawn should proceed after validation passes
      expect(mockCpSpawn).toHaveBeenCalled();
    });

    it('rejects relative paths', async () => {
      mockValidateSpawnCwd.mockRejectedValueOnce(new Error('PTY cwd must be an absolute path, received: relative/path'));
      await expect(
        spawnHeadless('cwd-rel', 'relative/path', '/usr/bin/agent', []),
      ).rejects.toThrow('must be an absolute path');
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });

    it('rejects non-existent directories', async () => {
      mockValidateSpawnCwd.mockRejectedValueOnce(new Error('PTY cwd does not exist or is not accessible: /nonexistent'));
      await expect(
        spawnHeadless('cwd-noent', '/nonexistent', '/usr/bin/agent', []),
      ).rejects.toThrow('does not exist');
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });

    it('rejects sensitive system directories', async () => {
      mockValidateSpawnCwd.mockRejectedValueOnce(new Error('PTY cwd points to a restricted system directory: /etc'));
      await expect(
        spawnHeadless('cwd-etc', '/etc', '/usr/bin/agent', []),
      ).rejects.toThrow('restricted system directory');
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });
  });
});

describe('resolveExitCode', () => {
  it('passes a numeric exit code through', () => {
    expect(resolveExitCode(0, null)).toBe(0);
    expect(resolveExitCode(2, null)).toBe(2);
  });

  it('maps signal termination to 128 + signal number', () => {
    expect(resolveExitCode(null, 'SIGTERM')).toBe(128 + os.constants.signals.SIGTERM);
    expect(resolveExitCode(null, 'SIGKILL')).toBe(128 + os.constants.signals.SIGKILL);
  });

  it('treats a missing code and signal as a clean exit', () => {
    expect(resolveExitCode(null, null)).toBe(0);
  });
});

describe('headless-manager run monitor data (#2033)', () => {
  const NOW = new Date('2026-01-15T10:00:00Z').getTime();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockProcess = createMockProcess();
  });

  afterEach(() => {
    if (isHeadless('test-agent')) {
      kill('test-agent');
      mockProcess.emit('close', 0);
    }
    vi.useRealTimers();
  });

  function hookEvents(): Array<Record<string, unknown>> {
    return mockSend.mock.calls
      .filter((c) => c[0] === IPC.AGENT.HOOK_EVENT)
      .flatMap((c) => (Array.isArray(c[2]) ? c[2] : [c[2]])) as Array<Record<string, unknown>>;
  }

  describe('_ts stamps', () => {
    it('stamps each appended event with the receive time and persists it', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');
      _internal.appendTranscriptEvent(session, { type: 'assistant' }, mockWriteStream as any);

      expect(session.transcript[0]._ts).toBe(NOW);
      expect(JSON.parse(session.transcriptLines[0])._ts).toBe(NOW);
      expect(mockWriteStream.write).toHaveBeenCalledWith(expect.stringContaining(`"_ts":${NOW}`));
    });

    it('keeps an existing numeric _ts', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');
      _internal.appendTranscriptEvent(session, { type: 'result', _ts: 42 }, mockWriteStream as any);
      expect(session.transcript[0]._ts).toBe(42);
    });

    it('replaces a non-numeric _ts', () => {
      const session = _internal.createSessionRecord('agent-1', mockProcess as any, 'stream-json', '/tmp/t.jsonl');
      _internal.appendTranscriptEvent(session, { type: 'result', _ts: 'soon' as unknown as number }, mockWriteStream as any);
      expect(session.transcript[0]._ts).toBe(NOW);
    });

    it('returns stamped events from readTranscriptPage', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init' }) + '\n'));
      vi.setSystemTime(NOW + 1500);
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'ok' }) + '\n'));

      const page = await readTranscriptPage('test-agent', 0, 10);
      expect(page!.events.map((e) => e._ts)).toEqual([NOW, NOW + 1500]);
    });
  });

  describe('tool_use_id pairing', () => {
    it('carries toolUseId on pre_tool and post_tool, names the tool on post_tool, and uses _ts', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      const pre = {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: '/a.ts' } }] },
      };
      const post = {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      };
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(pre) + '\n'));
      vi.setSystemTime(NOW + 2000);
      mockProcess.stdout!.emit('data', Buffer.from(JSON.stringify(post) + '\n'));

      const events = hookEvents();
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'pre_tool', toolName: 'Edit', toolUseId: 'toolu_1', toolInput: { file_path: '/a.ts' }, timestamp: NOW,
      }));
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'post_tool', toolName: 'Edit', toolUseId: 'toolu_1', timestamp: NOW + 2000,
      }));
    });

    it('omits toolUseId and toolName when the blocks carry no id', () => {
      const out = _internal.mapToHookEvent(
        { type: 'user', message: { content: [{ type: 'tool_result' }] } },
        new Map(),
        new Map(),
      );
      expect(out).toEqual([{ kind: 'post_tool', timestamp: NOW }]);
    });

    it('emits one pre_tool per id when a provider repeats the tool_use (Codex file_change)', () => {
      const names = new Map<string, string>();
      const use = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'i1', name: 'apply_patch', input: { path: 'a' } }] } };
      const first = _internal.mapToHookEvent(use, new Map(), names);
      const repeat = _internal.mapToHookEvent(use, new Map(), names);
      const done = _internal.mapToHookEvent(
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'i1', content: 'a' }] } },
        new Map(),
        names,
      );
      expect(first).toHaveLength(1);
      expect(repeat).toHaveLength(0);
      expect(done).toEqual([{ kind: 'post_tool', toolName: 'apply_patch', toolUseId: 'i1', timestamp: NOW }]);
      expect(names.size).toBe(0);
    });

    it('pairs Codex tool events through the normalizer', async () => {
      const { createCodexHeadlessNormalizer } = await import('../orchestrators/codex-headless-events');
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/codex', ['exec'], {}, 'stream-json', undefined, undefined, createCodexHeadlessNormalizer);
      const lines = [
        { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } },
        { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', exit_code: 0, aggregated_output: 'a' } },
      ];
      mockProcess.stdout!.emit('data', Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n'));

      const events = hookEvents();
      expect(events).toContainEqual(expect.objectContaining({ kind: 'pre_tool', toolName: 'shell', toolUseId: 'c1' }));
      expect(events).toContainEqual(expect.objectContaining({ kind: 'post_tool', toolName: 'shell', toolUseId: 'c1' }));
    });

    it('passes provider events without ids through unchanged (Copilot raw stream-json)', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/copilot', ['-p', 'x']);
      mockProcess.stdout!.emit('data', Buffer.from('{"type":"session.start"}\n42\n'));
      const page = await readTranscriptPage('test-agent', 0, 10);
      expect(page!.events[0]).toEqual({ type: 'session.start', _ts: NOW });
      expect(page!.events[1]).toBe(42);
    });
  });

  describe('stderr tail on exit', () => {
    it('passes the stderr tail as lastOutput on close', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      mockProcess.stderr!.emit('data', Buffer.from('Error: bad auth'));
      mockProcess.stderr!.emit('data', Buffer.from('exiting'));
      mockProcess.emit('close', 1);

      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 1, 'Error: bad auth\nexiting');
    });

    it('omits lastOutput when nothing was written to stderr', async () => {
      await spawnHeadless('test-agent', '/project', '/usr/local/bin/claude', ['-p', 'test']);
      mockProcess.emit('close', 0);

      expect(mockSend).toHaveBeenCalledWith(IPC.PTY.EXIT, 'test-agent', 0);
    });

    it('keeps only the last 4 KB', () => {
      const tail = _internal.stderrTail({
        stdoutBytes: 0,
        stderrChunks: ['a'.repeat(3000), 'b'.repeat(3000)],
        stderrChunkSizes: [3000, 3000],
        stderrBytes: 6000,
      });
      expect(tail).toHaveLength(4096);
      expect(tail!.endsWith('b'.repeat(3000))).toBe(true);
    });

    it('does not start the tail with a broken multi-byte character', () => {
      const tail = _internal.stderrTail({
        stdoutBytes: 0,
        stderrChunks: ['€'.repeat(2000)],
        stderrChunkSizes: [6000],
        stderrBytes: 6000,
      });
      expect(tail!.startsWith('€')).toBe(true);
      expect(Buffer.byteLength(tail!, 'utf-8')).toBeLessThanOrEqual(4096);
    });
  });
});

describe('headless-manager stopAll (#2053)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockProcess = createMockProcess();
  });

  beforeEach(async () => {
    // Earlier suites can leave runs whose mock processes never close: clear
    // their kill timers and sessions so they don't hold these up.
    const sweep = stopAll(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await sweep;
    for (const session of _internal.sessions.values()) clearTimeout(session.killTimer);
    _internal.sessions.clear();
    // Their mock streams never call back from end().
    _internal.closingTranscripts.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockWriteStream.end.mockReset();
    vi.useRealTimers();
  });

  it('SIGTERMs every run and waits for its close and its transcript flush', async () => {
    let flush: (() => void) | undefined;
    mockWriteStream.end.mockImplementation((cb?: () => void) => { flush = cb; });
    await spawnHeadless('run-1', '/project', '/usr/local/bin/claude', ['-p', 'x']);
    let done = false;
    const stopping = stopAll().then(() => { done = true; });
    expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    mockProcess.emit('close', 0);
    await vi.advanceTimersByTimeAsync(10);
    // Closed, but the transcript file is still being written.
    expect(done).toBe(false);
    flush!();
    await stopping;
    expect(isHeadless('run-1')).toBe(false);
  });

  it('gives up after its timeout when a close never comes', async () => {
    mockWriteStream.end.mockImplementation((cb?: () => void) => cb?.());
    await spawnHeadless('run-2', '/project', '/usr/local/bin/claude', ['-p', 'x']);
    const stopping = stopAll(7_000);
    // kill() escalates to SIGKILL at 5s; the close event is lost.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(stopping).resolves.toBeUndefined();
    expect(appLog).toHaveBeenCalledWith('core:headless', 'warn', 'Headless runs did not all close before shutdown went on', expect.anything());
    mockProcess.emit('close', 0);
  });

  it('returns at once with no runs', async () => {
    await expect(stopAll()).resolves.toBeUndefined();
  });
});
