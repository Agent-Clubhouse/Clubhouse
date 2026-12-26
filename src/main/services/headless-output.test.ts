import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { WriteStream } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { LogRedactor } from '../../shared/log-redaction';
import { agentOutput } from '../telemetry/agent-telemetry';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { emitHookEvent } from './annex-event-bus';
import { publishFromHookEvent } from './app-event-bus';
import {
  emitTextModeNotification, type IOState, setMaxStderrBytes, setupStderrHandler, setupStdoutHandler, setupTranscriptPipeline, stderrTail,
} from './headless-output';
import { createSessionRecord, sessions } from './headless-session';
import { maxTranscriptBytes, setMaxTranscriptBytes } from './headless-transcript';
import { appLog } from './log-service';

vi.mock('./annex-event-bus', () => ({ emitHookEvent: vi.fn() }));
vi.mock('./app-event-bus', () => ({ publishFromHookEvent: vi.fn(), startHeadlessTurn: vi.fn() }));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: () => new Map() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/agent-telemetry', () => ({ agentOutput: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

const defaultTranscriptCap = maxTranscriptBytes;
const agent = 'agent-1';
const cleanup: Array<() => void> = [];

function output(kind: 'text' | 'stream-json' = 'text', secret?: string) {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const proc = { stdout, stderr } as unknown as ChildProcess;
  const session = createSessionRecord(agent, proc, kind, 'unused');
  if (secret) session.logRedactor = new LogRedactor([], [secret]);
  sessions.set(agent, session);
  const io: IOState = { stdoutBytes: 0, stderrBytes: 0, stderrChunks: [], stderrChunkSizes: [] };
  const write = vi.fn();
  const detach = setupTranscriptPipeline(session, { write } as unknown as WriteStream, agent);
  const stopOut = setupStdoutHandler(proc, session, agent, io);
  const stopErr = setupStderrHandler(proc, session, agent, io);
  cleanup.push(stopOut, stopErr, detach);
  return { stdout, stderr, session, io, write, stopOut, stopErr, detach };
}

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  sessions.delete(agent);
  setMaxStderrBytes(64 * 1024);
  setMaxTranscriptBytes(defaultTranscriptCap);
  vi.restoreAllMocks();
});

describe('headless output', () => {
  it('reassembles split UTF-8 on stdout and reports wire bytes per chunk', () => {
    const { stdout, session, io } = output();
    session.nextLiveReportMs = 240_000;
    vi.spyOn(Date, 'now').mockReturnValue(123);
    const bytes = Buffer.from('a😀b');
    stdout.emit('data', bytes.subarray(0, 2));
    stdout.emit('data', bytes.subarray(2));
    expect(session.textBuffer).toBe('a😀b');
    expect(session.lastOutputAt).toBe(123);
    expect(session.nextLiveReportMs).toBe(60_000);
    expect(io.stdoutBytes).toBe(6);
    expect(vi.mocked(agentOutput).mock.calls).toEqual([[agent, 2], [agent, 4]]);
  });

  it('bounds the first preview and drains truncated UTF-8 once on detach', () => {
    const { stdout, session, stopOut } = output();
    const body = 'a'.repeat(201);
    stdout.emit('data', Buffer.from(body));
    stdout.emit('data', Buffer.from([0xe2]));
    stopOut();
    stdout.emit('data', Buffer.from('late'));
    stdout.emit('end');
    expect(session.textBuffer).toBe(body + '�');
    expect(vi.mocked(appLog).mock.calls.map(call => call[3]?.meta?.preview)).toEqual(['a'.repeat(200)]);
  });

  it('reports normalization errors and preserves usage and the first failure across later results', () => {
    const { stdout, session, write, detach } = output('stream-json');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    session.normalizeEvent = raw => {
      if (raw.type === 'bad') throw new Error('bad format');
      if (raw.type === 'skip') return [];
      return [{ type: 'info' }, { type: 'result', is_error: true, usage: { input_tokens: 7 } }];
    };
    stdout.emit('data', Buffer.from('oops\n{"type":"bad"}\n{"type":"skip"}\n{"type":"batch"}\n'));
    expect(appLog).toHaveBeenCalledWith('core:headless', 'error', expect.any(String), {
      meta: { agentId: agent, step: 'transcript event', error: 'bad format' },
    });
    expect(Object.fromEntries(session.rawEventTypes)).toEqual({ bad: 1, skip: 1, batch: 1 });
    expect(session.usage.result()?.tokens).toEqual({ input: 7 });
    clock.mockReturnValue(200);
    session.normalizeEvent = null;
    stdout.emit('data', Buffer.from('{"type":"result"}'));
    session.parser!.flush();
    detach();
    stdout.emit('data', Buffer.from('{"type":"late"}\n'));
    expect(session.resultOutcome).toBe('failed');
    expect(session.resultSeenAt).toBe(100);
    expect(session.transcript.map(e => e.type)).toEqual(['info', 'result', 'result']);
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual(session.transcript);
    expect(publishFromHookEvent).toHaveBeenCalledWith(agent, expect.objectContaining({ kind: 'stop', outcome: 'failed' }));
  });

  it('pairs tool calls across lines on all three channels, even across transcript eviction', () => {
    const { stdout, session, write } = output('stream-json');
    const start = JSON.stringify({
      type: 'assistant', _ts: 10, message: { content: [{ type: 'tool_use', name: 'Read', id: 'call' }] },
    });
    const end = JSON.stringify({
      type: 'user', _ts: 20, message: { content: [{ type: 'tool_result', tool_use_id: 'call' }] },
    });
    setMaxTranscriptBytes(Buffer.byteLength(start));
    stdout.emit('data', Buffer.from(start + '\n'));
    expect(session.transcriptEvicted).toBe(false);
    stdout.emit('data', Buffer.from(end + '\n'));
    expect(session.transcriptEvicted).toBe(true);
    expect(write.mock.calls).toEqual([[start + '\n'], [end + '\n']]);
    const hooks = [
      { kind: 'pre_tool', toolName: 'Read', toolUseId: 'call', timestamp: 10 },
      { kind: 'post_tool', toolName: 'Read', toolUseId: 'call', timestamp: 20 },
    ];
    expect(vi.mocked(broadcastToAllWindows).mock.calls).toEqual(hooks.map(h => [IPC.AGENT.HOOK_EVENT, agent, h]));
    expect(vi.mocked(emitHookEvent).mock.calls).toEqual(hooks.map(h => [agent, h]));
    expect(vi.mocked(publishFromHookEvent).mock.calls).toEqual(hooks.map(h => [agent, h]));
  });

  it('retains late diagnostics and transcript without changing a replacement run’s status', () => {
    const old = output('stream-json');
    output();
    old.stdout.emit('data', Buffer.from('{"type":"result"}\n'));
    old.stderr.emit('data', Buffer.from('late'));
    expect(old.session.resultOutcome).toBe('completed');
    expect(stderrTail(old.io)).toBe('late');
    expect(broadcastToAllWindows).not.toHaveBeenCalled();
    expect(emitHookEvent).not.toHaveBeenCalled();
    expect(publishFromHookEvent).not.toHaveBeenCalled();
  });

  it('announces text mode only to the renderer and annex', () => {
    emitTextModeNotification(agent, 'stream-json');
    expect(broadcastToAllWindows).not.toHaveBeenCalled();
    emitTextModeNotification(agent, 'text');
    const notice = expect.objectContaining({ kind: 'notification', message: expect.stringContaining('text output') });
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.HOOK_EVENT, agent, notice);
    expect(emitHookEvent).toHaveBeenCalledExactlyOnceWith(agent, notice);
    expect(publishFromHookEvent).not.toHaveBeenCalled();
  });

  it('evicts by trimmed UTF-8 bytes only above the cap and stops exactly at 75%', () => {
    setMaxStderrBytes(8);
    const { stderr, io } = output();
    for (const chunk of ['old', ' a ', '😀', '  ']) stderr.emit('data', Buffer.from(chunk));
    expect(io.stderrBytes).toBe(8);
    expect(io.stderrChunks).toEqual(['old', 'a', '😀']);
    stderr.emit('data', Buffer.from('b'));
    expect(io.stderrChunkSizes).toEqual([1, 4, 1]);
    expect(io.stderrBytes).toBe(6);
    expect(stderrTail(io)).toBe('a\n😀\nb');
    expect(io.stderrForLog).toBe('b');
    stderr.emit('data', Buffer.from('oversized'));
    expect(io.stderrForLog).toBe('');
    expect(stderrTail(io)).toBeUndefined();
  });

  it('scrubs split prompts and incomplete echoes before keeping the diagnostic tail', () => {
    const { stderr, io, stopErr } = output('text', 'private input');
    stderr.emit('data', Buffer.from('error: priv'));
    stderr.emit('data', Buffer.from('ate input\npriv'));
    stderr.emit('end');
    stopErr();
    expect(io.stderrForLog).toBe('error: <redacted: 13 chars>\n<redacted: 4 chars>');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/priv|ate input/);
  });

  it('flushes truncated stderr at cleanup, bounds the log and ignores later bytes', () => {
    const { stderr, io, stopErr } = output();
    stderr.emit('data', Buffer.from('x'.repeat(2100)));
    stderr.emit('data', Buffer.from([0xe2]));
    stopErr();
    stderr.emit('data', Buffer.from('late'));
    expect(io.stderrForLog).toBe('x'.repeat(1999) + '�');
    expect(emitHookEvent).toHaveBeenLastCalledWith(agent, expect.objectContaining({ kind: 'notification', message: '�' }));
    expect(broadcastToAllWindows).toHaveBeenCalledTimes(2);
  });

  it('keeps exactly 4 KiB at exit and drops a partial leading character on overflow', () => {
    const { io } = output();
    io.stderrChunks = ['x'.repeat(4096)];
    expect(stderrTail(io)).toBe('x'.repeat(4096));
    io.stderrChunks = ['prefix😀' + 'x'.repeat(4094)];
    expect(stderrTail(io)).toBe('x'.repeat(4094));
  });
});
