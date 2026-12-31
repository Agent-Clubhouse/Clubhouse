import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactActiveRunText } from '../../../shared/log-redaction';
import { AsyncQueue } from '../../orchestrators/adapters/async-queue';
import { stopStructuredChild } from '../../orchestrators/adapters/stop-structured-child';
import { killStructuredChild } from '../../orchestrators/adapters/structured-spawn';
import { deferred } from '../../services/timing';
import { ClaudeSdkTransport, sdkSpawnHook } from './sdk-transport';
import { spawnClaude } from './spawn';
import type { ClaudeTransportOptions } from './transport';

vi.mock('./spawn', () => ({
  buildClaudeEnv: vi.fn(extra => ({ PATH: 'login', ...extra })), spawnClaude: vi.fn(),
}));
vi.mock('../../orchestrators/adapters/stop-structured-child', () => ({ stopStructuredChild: vi.fn(async () => true) }));
vi.mock('../../orchestrators/adapters/structured-spawn', async original => ({
  ...await original<typeof import('../../orchestrators/adapters/structured-spawn')>(), killStructuredChild: vi.fn(),
}));

const cleanup: Array<() => Promise<void>> = [];

function mockChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null, pid: 42,
  });
  vi.mocked(spawnClaude).mockReturnValue(child as unknown as ChildProcess);
  return child;
}

function harness(opts: Partial<ClaudeTransportOptions> = {}) {
  const child = mockChild();
  const stream = new AsyncQueue<unknown>();
  const query = Object.assign(stream, {
    initializationResult: vi.fn(async (): Promise<unknown> => ({ models: [{ value: 'one' }] })),
    close: vi.fn(() => stream.finish()),
  });
  const abort = new AbortController();
  const spawn = { command: 'cli', args: ['--flag', 'a b'], cwd: 'work', env: { KEY: 'value' }, signal: abort.signal };
  const open = vi.fn(({ options }: { options: Options; prompt: AsyncIterable<SDKUserMessage> }) => {
    options.spawnClaudeCodeProcess!(spawn);
    return query;
  });
  const load = vi.fn(async () => ({ query: open }));
  const log = vi.fn();
  const transport = new ClaudeSdkTransport({
    binary: 'user-cli', cwd: 'work', permissionMode: 'default', log, ...opts,
  }, load as unknown as ConstructorParameters<typeof ClaudeSdkTransport>[1]);
  const events = transport.events[Symbol.asyncIterator]();
  const exit = (code: number) => {
    child.exitCode = code;
    child.emit('exit', code, null);
    stream.finish();
  };
  cleanup.push(async () => { exit(0); await transport.close(); });
  return { transport, load, open, child, abort, query, log, events, exit };
}

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Claude SDK transport', () => {
  it('starts the user binary with the login environment and normalizes the handshake', async () => {
    const { transport, open, events } = harness({ env: { EXTRA: 'yes' }, commandPrefix: 'prefix' });
    await transport.start();
    const options = open.mock.calls[0][0].options;
    expect(options).toMatchObject({
      pathToClaudeCodeExecutable: 'user-cli', env: { PATH: 'login', EXTRA: 'yes' },
      permissionMode: 'default', includePartialMessages: true, mcpServersDelivery: 'argv',
    });
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(options.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' });
    expect(spawnClaude).toHaveBeenCalledWith({
      binary: 'cli', args: ['--flag', 'a b'], cwd: 'work', env: { KEY: 'value' }, commandPrefix: 'prefix',
    });
    expect((await events.next()).value).toMatchObject({ kind: 'initialized', models: [{ value: 'one' }] });
  });

  it('frames input with the native session id and closes on CLI exit', async () => {
    const { transport, open, events, query, exit } = harness();
    await transport.start();
    await events.next();
    query.push({ type: 'system', subtype: 'init', session_id: 'native' });
    expect((await events.next()).value.kind).toBe('session_started');
    expect(() => transport.send({ text: 'veto' }, () => { throw new Error('veto'); })).toThrow('veto');
    transport.send({ text: 'hello', uuid: 'request', priority: 'now' });
    const input = open.mock.calls[0][0].prompt[Symbol.asyncIterator]();
    expect((await input.next()).value).toEqual({
      type: 'user', session_id: 'native', uuid: 'request', priority: 'now', parent_tool_use_id: null,
      message: { role: 'user', content: 'hello' },
    });
    exit(3);
    expect((await events.next()).value).toMatchObject({ kind: 'session_ended', exitCode: 3 });
    expect((await events.next()).done).toBe(true);
    expect(() => transport.send({ text: 'late' })).toThrow(expect.objectContaining({ code: 'session_not_open' }));
  });

  it('refuses an already cancelled start before loading the SDK', async () => {
    const { transport, load } = harness({ signal: AbortSignal.abort() });
    await expect(transport.start()).rejects.toThrow(/cancelled/);
    expect(load).not.toHaveBeenCalled();
  });

  it('stops the process tree without touching SDK stdin on hook abort', async () => {
    const { transport, abort, child } = harness();
    await transport.start();
    abort.abort();
    expect(stopStructuredChild).toHaveBeenCalledWith(child, { endStdin: false });
  });

  it('honors explicit bypass, partial message opt-out and MCP options on a single start', async () => {
    const mcpServers = { bridge: { command: 'bridge', args: ['a b'] } };
    const { transport, open } = harness({
      permissionMode: 'bypassPermissions', includePartialMessages: false, mcpServers,
      autocompact: '12000', appendSystemPrompt: 'instructions',
    });
    await transport.start();
    expect(open.mock.calls[0][0].options).toMatchObject({
      allowDangerouslySkipPermissions: true, includePartialMessages: false, mcpServers,
      extraArgs: { autocompact: '12000' }, systemPrompt: { append: 'instructions' },
    });
    await expect(transport.start()).rejects.toThrow(/already started/);
    expect(open).toHaveBeenCalledOnce();
  });

  it('uses strict MCP config and no Chrome without changing Claude settings sources', async () => {
    const mcpServers = { clubhouse: { command: 'bridge' } };
    const { transport, open } = harness({ strictMcpConfig: true, mcpServers, autocompact: '12000' });
    await transport.start();
    expect(open.mock.calls[0][0].options).toMatchObject({
      strictMcpConfig: true, mcpServers, mcpServersDelivery: 'argv', extraArgs: { 'no-chrome': null, autocompact: '12000' },
    });
    expect(open.mock.calls[0][0].options).not.toHaveProperty('settingSources');
  });

  it('does not spawn if cancelled during the SDK import', async () => {
    const controller = new AbortController();
    const { transport, open } = harness({ signal: controller.signal });
    const starting = transport.start();
    controller.abort();
    await expect(starting).rejects.toThrow(/cancelled/);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['abort', 'deadline'])('abandons the process tree before query close on startup %s', async cause => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { transport, child, query } = harness({ signal: controller.signal });
    const pending = deferred();
    query.initializationResult.mockReturnValue(pending.promise);
    const starting = transport.start().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(query.close).not.toHaveBeenCalled();
    if (cause === 'abort') controller.abort();
    else await vi.advanceTimersByTimeAsync(1);
    pending.resolve();
    expect(await starting).toMatchObject(cause === 'abort'
      ? { message: 'Chat start cancelled' } : { code: 'rpc_timeout', timeoutMs: 30_000 });
    expect(stopStructuredChild).toHaveBeenCalledWith(child, { endStdin: false });
    expect(stopStructuredChild).toHaveBeenCalledBefore(query.close);
  });

  it('correlates permissions, strips non-string reasons and denies a withdrawn request', async () => {
    const { transport, open, events } = harness();
    await transport.start();
    await events.next();
    const ask = open.mock.calls[0][0].options.canUseTool!;
    const controller = new AbortController();
    const details = {
      requestId: 'wire-1', toolUseID: 'call', signal: controller.signal,
      decisionReasonType: 7, decisionReasonCode: 'rule',
    };
    const answer = ask('Read', { file: 'a' }, details);
    const request = (await events.next()).value;
    expect(request).toMatchObject({
      kind: 'permission_request', toolName: 'Read', toolCallId: 'call', suggestions: [],
      decisionReasonType: undefined, decisionReasonCode: 'rule',
    });
    controller.abort();
    expect(await answer).toEqual({ behavior: 'deny', message: 'Request cancelled', toolUseID: 'call' });
    expect((await events.next()).value).toMatchObject({ kind: 'permission_cancelled', requestId: request.requestId });
    expect(transport.respondToPermission(request.requestId, { behavior: 'allow' })).toBe(false);
    const approved = ask('Read', { file: 'b' }, { requestId: 'wire-2', toolUseID: 'next', signal: new AbortController().signal });
    const next = (await events.next()).value;
    expect(next.requestId).not.toBe(request.requestId);
    expect(transport.respondToPermission(next.requestId, { behavior: 'allow' })).toBe(true);
    expect(await approved).toEqual({ behavior: 'allow', updatedInput: { file: 'b' }, toolUseID: 'next' });
  });

  it('reports a fatal stream failure and waits for the child signal before ending', async () => {
    const { transport, events, child, query } = harness();
    await transport.start();
    await events.next();
    // Wake the pending read so the following next() observes the rejection.
    query.push({ type: 'keep_alive' });
    query.fail(new Error('broken stream'));
    expect((await events.next()).value).toMatchObject({ kind: 'error', fatal: true, message: 'broken stream' });
    expect(transport.hasExited()).toBe(false);
    child.signalCode = 'SIGTERM';
    child.emit('exit', null, 'SIGTERM');
    expect((await events.next()).value).toMatchObject({
      kind: 'session_ended', reason: 'broken stream', signal: 'SIGTERM', exitCode: null,
    });
    expect(await transport.stopForRestart()).toEqual({ exitConfirmed: true });
    expect(query.close).not.toHaveBeenCalled();
  });

  it('handles late stdin errors and scrubs private arguments before calling a standalone logger', () => {
    const child = mockChild();
    const log = vi.fn();
    sdkSpawnHook({
      command: 'cli', args: ['--prompt', 'private argument'], env: {}, signal: new AbortController().signal,
    }, undefined, log);
    child.stdin.emit('error', new Error('EPIPE private argument'));
    expect(log).toHaveBeenCalledWith('warn', expect.any(String), { error: 'EPIPE <redacted: 16 chars>' });
  });

  it('redacts prompt echoes on split UTF-8 stderr, including a prefix on close', async () => {
    const { transport, child, log, exit } = harness();
    await transport.start();
    const secret = 'private input';
    transport.send({ text: secret });
    expect(redactActiveRunText(secret)).not.toContain(secret);
    const bytes = Buffer.from('🔒 private input priv');
    for (const chunk of [bytes.subarray(0, 1), bytes.subarray(1, 9), bytes.subarray(9)]) {
      child.stderr.emit('data', chunk);
    }
    child.emit('close');
    child.stderr.emit('end');
    const warnings = log.mock.calls.filter(([level]) => level === 'warn').map(([, , meta]) => meta);
    expect(warnings.map(meta => meta.stderr).join('')).toBe('🔒 <redacted: 13 chars> <redacted: 4 chars>');
    exit(0);
    await transport.close();
    expect(redactActiveRunText(secret)).toBe(secret);
  });

  it('bounds both waits for a stuck stream and requires positive exit evidence for restart', async () => {
    vi.useFakeTimers();
    const { transport, query, child, open } = harness();
    await transport.start();
    query.close.mockImplementation(() => {});
    const stopped = vi.fn();
    const closing = transport.stopForRestart().then(stopped);
    const input = open.mock.calls[0][0].prompt[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(true);
    await vi.advanceTimersByTimeAsync(4999);
    expect(query.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stopStructuredChild).toHaveBeenCalledWith(child, { endStdin: false });
    expect(stopStructuredChild).toHaveBeenCalledBefore(query.close);
    await vi.advanceTimersByTimeAsync(4999);
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(stopped).toHaveBeenCalledWith({ exitConfirmed: false });
  });

  it('forces a live process down even if stream EOF and its exit grace already passed', async () => {
    vi.useFakeTimers();
    const { transport, query, child } = harness();
    await transport.start();
    query.finish();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await transport.stopForRestart()).toEqual({ exitConfirmed: false });
    expect(stopStructuredChild).toHaveBeenCalledWith(child, { endStdin: false });
    expect(query.close).toHaveBeenCalledOnce();
  });

  it('kills a probe immediately without closing SDK-owned stdin', async () => {
    const { transport, query, child } = harness();
    await transport.start();
    await transport.kill();
    expect(killStructuredChild).toHaveBeenCalledWith(child, { endStdin: false });
    expect(killStructuredChild).toHaveBeenCalledBefore(query.close);
  });
});
