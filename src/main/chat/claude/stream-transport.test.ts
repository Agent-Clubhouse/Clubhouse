import { redactActiveRunText } from '../../../shared/log-redaction';
import { buildStreamJsonArgs } from './stream-transport';
/**
 * Process-lifecycle edge cases for the stream-json transport, driven by a
 * scripted child process so event order is deterministic.
 */
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isChatNonAdmissionError } from '../../../shared/chat/runtime';
import type { ClaudeChatEvent } from './events';
import { ClaudeSdkTransport } from './sdk-transport';
import { ClaudeStreamTransport } from './stream-transport';
import { appliedSettingsFromWire, ClaudeTransportBase } from './transport';

vi.mock('../../util/shell', async (importActual) => {
  const actual = await importActual<typeof import('../../util/shell')>();
  return { ...actual, getShellEnvironment: () => ({ ...process.env }) as Record<string, string> };
});

class ScriptedChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly written: Array<Record<string, unknown>> = [];

  constructor() {
    super();
    let buf = '';
    this.stdin.on('data', (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        this.written.push(msg);
        this.emit('host-message', msg);
      }
    });
  }

  line(obj: unknown): void {
    this.stdout.write(JSON.stringify(obj) + '\n');
  }

  kill(): boolean {
    return true;
  }
}

async function startWith(child: ScriptedChild): Promise<{ transport: ClaudeStreamTransport; events: ClaudeChatEvent[]; done: Promise<void> }> {
  child.on('host-message', (msg: { type: string; request_id: string; request: { subtype: string } }) => {
    if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
      child.line({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [] } } });
    }
  });
  const transport = new ClaudeStreamTransport(
    { binary: 'claude', cwd: '.', permissionMode: 'default' },
    () => child as unknown as ChildProcess,
  );
  const events: ClaudeChatEvent[] = [];
  const done = (async () => { for await (const e of transport.events) events.push(e); })();
  await transport.start();
  return { transport, events, done };
}

const tick = () => new Promise((r) => setImmediate(r));

describe.skipIf(process.platform === 'win32')('ClaudeStreamTransport restart stop', () => {
  it('reports unconfirmed until the child supplies an exit status', async () => {
    const child = new ScriptedChild();
    const { transport } = await startWith(child);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stopping = transport.stopForRestart();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await stopping).toEqual({ exitConfirmed: false });
    expect(transport.hasExited()).toBe(false);
      const kill = vi.spyOn(child, 'kill').mockImplementation(() => {
        child.signalCode = 'SIGTERM';
        child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); return true;
      });
      const retry = transport.stopForRestart();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await retry).toEqual({ exitConfirmed: true });
      expect(kill).toHaveBeenCalled();
    expect(transport.hasExited()).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe.skipIf(process.platform === 'win32')('ClaudeStreamTransport.close with a CLI that ignores SIGTERM (#4412)', () => {
  /** Close a child that ignores everything but what `onKill` answers. */
  async function closing(onKill: (child: ScriptedChild, signal: string) => void) {
    const child = new ScriptedChild();
    const kill = vi.fn((signal: string) => { onKill(child, signal); return true; });
    Object.assign(child, { kill });
    const { transport, events, done } = await startWith(child);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const state = { closed: false };
    void transport.close().then(() => { state.closed = true; });
    return { child, kill, events, done, state };
  }
  const die = (child: ScriptedChild) => {
    child.signalCode = 'SIGKILL';
    child.emit('exit', null, 'SIGKILL');
  };
  afterEach(() => { vi.useRealTimers(); });

  it('forces it, resolves, ends the session once and leaves no listener', async () => {
    const run = await closing((child, signal) => {
      if (signal !== 'SIGKILL') return;
      die(child);
      child.emit('close', null, 'SIGKILL');
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(run.kill.mock.calls).toEqual([['SIGTERM']]);

    await vi.advanceTimersByTimeAsync(3_000);

    expect(run.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(run.state.closed).toBe(true);
    await run.done;
    expect(run.events.filter((e) => e.kind === 'session_ended')).toHaveLength(1);
    // Only the transport's own listeners from start() remain.
    expect(run.child.listenerCount('close')).toBe(1);
    expect(run.child.listenerCount('exit')).toBe(1);
  });

  it('resolves and lets go of the pipes when something else still holds them', async () => {
    const run = await closing((child, signal) => { if (signal === 'SIGKILL') die(child); });

    await vi.advanceTimersByTimeAsync(5_000 + 3_000 + 1_000);

    expect(run.state.closed).toBe(true);
    expect(run.child.stdout.destroyed).toBe(true);
    await run.done;
    expect(run.events.filter((e) => e.kind === 'session_ended')).toHaveLength(1);
  });

  it('resolves even when the forced kill does not end it', async () => {
    const run = await closing(() => {});

    await vi.advanceTimersByTimeAsync(5_000 + 3_000 + 3_000 + 1_000);

    expect(run.state.closed).toBe(true);
    await run.done;
  });
});

describe('ClaudeStreamTransport process lifecycle', () => {
  it.each(['CLAUDE-SPLIT-PRIVATE-TURN-1919', 'CLAUDE-SPLIT-🌟-PRIVATE-TURN-1919'])('does not log split stderr prompt fragments including split UTF-8 (%s)', async (prompt) => {
    const child = new ScriptedChild();
    const log = vi.fn();
    child.on('host-message', (m) => { if (m.request?.subtype === 'initialize') child.line({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }); });
    const transport = new ClaudeStreamTransport({ binary: 'claude', cwd: '.', permissionMode: 'default', log }, () => child as unknown as ChildProcess);
    await transport.start();
    transport.send({ text: prompt });
    const bytes = Buffer.from(prompt);
    const split = prompt.includes('🌟') ? bytes.indexOf(Buffer.from('🌟')) + 2 : 20;
    child.stderr.write(Buffer.concat([Buffer.from('warning: '), bytes.subarray(0, split)]));
    expect(JSON.stringify(log.mock.calls)).not.toContain('CLAUDE-SPLIT-');
    child.stderr.write(bytes.subarray(split));
    child.emit('close', 1, null);
    expect(JSON.stringify(log.mock.calls)).toContain(`<redacted: ${prompt.length} chars>`);
    expect(JSON.stringify(log.mock.calls)).not.toContain('CLAUDE-SPLIT-');
  });

  it('scrubs planted turn/system text from transport diagnostics while preserving wire content (#1919)', async () => {
    const child = new ScriptedChild();
    const log = vi.fn();
    const prompt = 'CLAUDE-STREAM-PRIVATE-TURN-1919';
    const system = 'CLAUDE-STREAM-PRIVATE-SYSTEM-1919';
    child.on('host-message', (m) => {
      if (m.request?.subtype === 'initialize') child.line({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    });
    const transport = new ClaudeStreamTransport({ binary: 'claude', cwd: '.', permissionMode: 'default', appendSystemPrompt: system, log }, () => child as unknown as ChildProcess);
    await transport.start();
    transport.send({ text: prompt });
    expect(redactActiveRunText(`${prompt} ${system}`)).not.toContain('PRIVATE');
    child.stderr.write(`warning: ${prompt} ${system}`);
    child.stdout.write(prompt + '\n');
    child.line({ prompt }); // valid JSON, no type
    child.stdin.emit('error', new Error(`stdin failed: ${prompt}`));
    child.emit('error', new Error(`process failed: ${system}`));
    expect(redactActiveRunText(`${prompt} ${system}`)).toBe(`${prompt} ${system}`);
    for (const msg of ['claude stderr', 'Malformed stream-json line from claude', 'stream-json line without a type', 'claude stdin error', 'claude process error']) {
      const entry = log.mock.calls.find((c) => c[1].endsWith(msg));
      expect(entry, msg).toBeDefined();
      expect(JSON.stringify(entry), msg).toContain('<redacted:');
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain(prompt);
    expect(JSON.stringify(log.mock.calls)).not.toContain(system);
    expect(JSON.stringify(child.written)).toContain(prompt);
    expect(JSON.stringify(log.mock.calls)).toContain('warning:');
    child.emit('close', 1, null);
  });

  it("keeps stdout that arrives after 'exit' and ends on 'close'", async () => {
    const child = new ScriptedChild();
    const { events, done } = await startWith(child);

    child.exitCode = 0;
    child.emit('exit', 0, null);
    await tick();
    child.line({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'last words' }] } });
    // The final line has no trailing newline.
    child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'bye' }));
    await tick();
    child.stdout.end();
    child.emit('close', 0, null);
    await done;

    expect(events.map((e) => e.kind)).toEqual(['initialized', 'message', 'turn_ended', 'session_ended']);
    expect(events[3]).toMatchObject({ kind: 'session_ended', exitCode: 0, signal: null });
  });

  it('keeps long native ids out of cards and replies with the native id', async () => {
    const child = new ScriptedChild();
    const { transport, events, done } = await startWith(child);
    const nativeId = 'native:/?'.repeat(300);
    try {
      child.line({ type: 'control_request', request_id: nativeId, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'printf synthetic' } } });
      await tick();
      child.line({ type: 'control_request', request_id: nativeId, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'printf replacement' } } });
      await tick();
      expect(events.filter((event) => event.kind === 'permission_request')).toHaveLength(1);
      const request = events.find((event) => event.kind === 'permission_request');
      if (request?.kind !== 'permission_request') throw new Error('Synthetic request missing');
      expect(request.requestId.length).toBeLessThanOrEqual(256);
      expect(request.requestId).not.toContain('native');
      expect(transport.respondToPermission(request.requestId, { behavior: 'allow' })).toBe(true);
      await tick();
      expect(child.written.find((message) => message.type === 'control_response')).toMatchObject({ response: { request_id: nativeId } });
    } finally { child.emit('close', 0, null); await done; }
  });

  it('does not answer a permission request the CLI cancelled', async () => {
    const child = new ScriptedChild();
    const { transport, events } = await startWith(child);

    child.line({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
    await tick();
    child.line({ type: 'control_cancel_request', request_id: 'perm-1' });
    await tick();
    expect(events.map((e) => e.kind)).toEqual(['initialized', 'permission_request', 'permission_cancelled']);
    // A late answer from the user is ignored too, and reported as not delivered (#4413).
    const [, request, cancelled] = events as Array<{ requestId?: string }>;
    expect(request.requestId).toMatch(/^claude-[a-f0-9-]+-1$/);
    expect(cancelled.requestId).toBe(request.requestId);
    expect(transport.respondToPermission(request.requestId!, { behavior: 'allow' })).toBe(false);
    await tick();
    expect(child.written.filter((m) => m.type === 'control_response')).toEqual([]);
  });
});

/** Exposes the shared permission plumbing. */
class PermissionProbe extends ClaudeTransportBase {
  readonly kind = 'sdk' as const;
  async start(): Promise<void> {}
  send(): void {}
  async interrupt(): Promise<void> {}
  async setPermissionMode(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}
  async appliedSettings() { return {}; }
  async close(): Promise<void> {}
  ask(signal?: AbortSignal) {
    return this.awaitPermission({ kind: 'permission_request', requestId: 'r1', toolName: 'Bash', input: {}, suggestions: [] }, signal);
  }
  finish(): void {
    this.end(0, null);
  }
}

describe('ClaudeTransportBase permissions', () => {
  it('cancels a request whose signal was aborted before it arrived, without surfacing it', async () => {
    const t = new PermissionProbe({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    const events: string[] = [];
    const done = (async () => { for await (const e of t.events) events.push(e.kind); })();
    const controller = new AbortController();
    controller.abort();
    await expect(t.ask(controller.signal)).resolves.toBeNull();
    t.finish();
    await done;
    expect(events).toEqual(['session_ended']);
  });

  it('resolves null when the request is aborted while pending', async () => {
    const t = new PermissionProbe({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    const controller = new AbortController();
    const answer = t.ask(controller.signal);
    controller.abort();
    await expect(answer).resolves.toBeNull();
  });
});

describe('appliedSettingsFromWire', () => {
  it('reads the applied model and effort, keeping a null effort', () => {
    expect(appliedSettingsFromWire({ applied: { model: 'claude-sonnet-5-5', effort: 'low', advisor: null } })).toEqual({ model: 'claude-sonnet-5-5', effort: 'low' });
    expect(appliedSettingsFromWire({ applied: { model: 'claude-haiku-4-5', effort: null } })).toEqual({ model: 'claude-haiku-4-5', effort: null });
    expect(appliedSettingsFromWire({ effective: {} })).toEqual({});
    expect(appliedSettingsFromWire(undefined)).toEqual({});
  });
});

describe('buildStreamJsonArgs: --autocompact (#2660)', () => {
  const base = { binary: 'claude', cwd: '/p', permissionMode: 'default' as const };
  it('passes the working window only when there is one', () => {
    expect(buildStreamJsonArgs(base)).not.toContain('--autocompact');
    const args = buildStreamJsonArgs({ ...base, autocompact: '300000' });
    expect(args.slice(args.indexOf('--autocompact'), args.indexOf('--autocompact') + 2)).toEqual(['--autocompact', '300000']);
  });
});

describe('buildStreamJsonArgs: --no-session-persistence (#5456)', () => {
  const base = { binary: 'claude', cwd: '/p', permissionMode: 'default' as const };
  it('passes the flag only for persistSession: false', () => {
    expect(buildStreamJsonArgs(base)).not.toContain('--no-session-persistence');
    expect(buildStreamJsonArgs({ ...base, persistSession: true })).not.toContain('--no-session-persistence');
    expect(buildStreamJsonArgs({ ...base, persistSession: false })).toContain('--no-session-persistence');
  });
});

describe('buildStreamJsonArgs: --continue (#5456)', () => {
  const base = { binary: 'claude', cwd: '/p', permissionMode: 'default' as const };
  it('passes the flag only for continueLatest: true without a session id', () => {
    expect(buildStreamJsonArgs(base)).not.toContain('--continue');
    expect(buildStreamJsonArgs({ ...base, continueLatest: false })).not.toContain('--continue');
    expect(buildStreamJsonArgs({ ...base, continueLatest: true })).toContain('--continue');
    expect(buildStreamJsonArgs({ ...base, continueLatest: true, resume: 'native-1' })).not.toContain('--continue');
  });
});

describe('Claude transport pre-write NonAdmission (#5187)', () => {
  it('refuses unstarted SDK and stream-json transports and unwritable stream-json stdin before onBeforeWrite', async () => {
    const onBeforeWrite = vi.fn();
    const sdk = new ClaudeSdkTransport({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    let sdkErr: unknown;
    try { sdk.send({ text: 'hi' }, onBeforeWrite); } catch (err) { sdkErr = err; }
    expect(isChatNonAdmissionError(sdkErr)).toBe(true);
    expect(isChatNonAdmissionError(sdkErr) && sdkErr.code).toBe('session_not_open');
    expect(onBeforeWrite).not.toHaveBeenCalled();

    const child = new ScriptedChild();
    const { transport: stream, done } = await startWith(child);

    // Writable stdin calls onBeforeWrite once.
    stream.send({ text: 'ok' }, onBeforeWrite);
    expect(onBeforeWrite).toHaveBeenCalledTimes(1);

    // Ended/unwritable stdin throws ChatNonAdmissionError('transport_not_writable') before onBeforeWrite.
    child.stdin.end();
    let caught: unknown;
    try { stream.send({ text: 'closed' }, onBeforeWrite); } catch (err) { caught = err; }
    expect(isChatNonAdmissionError(caught)).toBe(true);
    expect(isChatNonAdmissionError(caught) && caught.stage).toBe('before_write');
    expect(isChatNonAdmissionError(caught) && caught.code).toBe('transport_not_writable');
    expect(onBeforeWrite).toHaveBeenCalledTimes(1);
    child.emit('close', 0, null);
    await done;
  });
});
