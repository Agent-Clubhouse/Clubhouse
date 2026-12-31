import { redactActiveRunText } from '../../../shared/log-redaction';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}));

import { spawn } from 'child_process';
import {
  appServerArgs,
  CODEX_CHAT_CAPABILITIES,
  CODEX_SLASH_COMMANDS,
  parseCodexSlashCommand,
  CodexChatDriver,
  codexLevelSettings,
  codexSandboxPolicy,
  parseCodexVersion,
} from './codex-chat-driver';
import { getBridgeScriptPath } from '../../services/clubhouse-mcp/injection';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat/capabilities';
import type { ChatEventDraft } from '../../../shared/chat/events';
import { isChatNonAdmissionError, type ChatDriverStartOptions } from '../../../shared/chat/runtime';
import { CODEX_APP_SERVER_SCHEMA_VERSION } from './codex-protocol';
import * as fx from './codex-protocol/__fixtures__/app-server-session';
import { CodexAppServerClient } from './codex-app-server-client';
import { startCancelledError } from './start-abort';

const mockSpawn = vi.mocked(spawn);

/** The chat's id for a request, as the card would send it back. */
const requestIdOf = (event: ChatEventDraft): string => (event.data as { requestId: string }).requestId;

/** Returns null to leave the request unanswered. */
type Handler = (params: unknown) => { result?: unknown; error?: { code: number; message: string } } | null;

/**
 * A scripted `codex app-server`: answers requests from `handlers` as soon as
 * the client writes them, and lets tests push server messages.
 */
function createFakeServer(handlers: Record<string, Handler>) {
  const stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const received: Record<string, unknown>[] = [];
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    exitCode: null as number | null,
    pid: 1,
    kill: vi.fn(() => {
      proc.exitCode = 0;
      proc.emit('exit', null, 'SIGTERM');
    }),
    stdin: {
      writable: true,
      write: vi.fn((chunk: string) => {
        const msg = JSON.parse(chunk);
        received.push(msg);
        if (msg.id !== undefined && typeof msg.method === 'string') {
          const handler = handlers[msg.method];
          const reply = handler ? handler(msg.params) : { result: {} };
          if (reply) server.send({ id: msg.id, ...reply });
        }
        return true;
      }),
    },
  });
  const server = {
    proc,
    received,
    send(msg: unknown) {
      stdout.emit('data', JSON.stringify(msg) + '\n');
    },
    requests(method: string) {
      return received.filter((m) => m.method === method && m.id !== undefined);
    },
    exit(code: number) {
      proc.exitCode = code;
      proc.emit('exit', code, null);
    },
  };
  return server;
}

const defaultHandlers: Record<string, Handler> = {
  'review/start': () => ({ result: { turn: fx.turnStartResult.turn, reviewThreadId: fx.THREAD_ID } }),
  'initialize': () => ({ result: fx.initializeResult }),
  'thread/start': () => ({ result: fx.threadStartResult }),
  'thread/resume': () => ({ result: fx.threadResumeResult }),
  'turn/start': () => ({ result: fx.turnStartResult }),
  'turn/steer': () => ({ result: fx.turnSteerResult }),
  'turn/interrupt': () => ({ result: {} }),
  'thread/compact/start': () => ({ result: {} }),
};

const baseOpts: ChatDriverStartOptions = {
  agentId: 'agent-1',
  provider: 'codex-cli',
  cwd: 'workspace',
  binaryPath: 'codex',
  level: 'auto_edit',
};

/** Consume the opening session_started and commands_available. */
async function skipStart(take: (n: number) => Promise<ChatEventDraft[]>): Promise<void> {
  const opening = await take(2);
  expect(opening.map((e) => e.type)).toEqual(['session_started', 'commands_available']);
}

describe('CodexChatDriver', () => {
  let server: ReturnType<typeof createFakeServer>;

  function useServer(overrides: Record<string, Handler> = {}) {
    server = createFakeServer({ ...defaultHandlers, ...overrides });
    mockSpawn.mockReturnValue(server.proc as unknown as ReturnType<typeof spawn>);
  }

  beforeEach(() => useServer());

  async function startSession(opts: Partial<ChatDriverStartOptions> = {}, driver = new CodexChatDriver()) {
    const session = await driver.start({ ...baseOpts, ...opts });
    const iterator = session.events[Symbol.asyncIterator]();
    const next = async (): Promise<ChatEventDraft> => {
      const r = await iterator.next();
      if (r.done) throw new Error('event stream ended');
      return r.value;
    };
    const take = async (n: number) => {
      const out: ChatEventDraft[] = [];
      for (let i = 0; i < n; i++) out.push(await next());
      return out;
    };
    const rest = async () => {
      const out: ChatEventDraft[] = [];
      for (let r = await iterator.next(); !r.done; r = await iterator.next()) out.push(r.value);
      return out;
    };
    return { session, next, take, rest };
  }

  it.each(['resume', 'new driver'] as const)('refuses old cards after %s of the same session', async (replacement) => {
    for (const kind of ['permission', 'question'] as const) {
      const driver = new CodexChatDriver();
      const ask = async (currentDriver: CodexChatDriver) => {
        useServer();
        const run = await startSession({ resumeNativeSessionId: fx.THREAD_ID }, currentDriver);
        await skipStart(run.take);
        server.send(kind === 'permission' ? { ...fx.commandApprovalRequest, id: 7 } : { method: 'item/tool/requestUserInput', id: 7, params: { threadId: fx.THREAD_ID, turnId: fx.TURN_ID, itemId: 'same', isBlocking: true, autoResolutionMs: null, questions: [{ id: 'q', header: '', question: 'Synthetic choice?', isOther: true, isSecret: false, options: null }] } });
        return { ...run, provider: server, requestId: requestIdOf(await run.next()) };
      };
      const old = await ask(driver);
      await old.session.close();
      const current = await ask(replacement === 'resume' ? driver : new CodexChatDriver());
      try {
        expect(current.session.nativeSessionId).toBe(old.session.nativeSessionId);
        const replies = () => current.provider.received.filter((message) => message.id !== undefined && message.method === undefined);
        const before = replies().length;
        if (kind === 'permission') await expect(current.session.respondPermission(old.requestId, 'accept')).rejects.toThrow();
        else await expect(current.session.answerQuestion(old.requestId, { q: 'Yes' })).rejects.toThrow();
        expect(replies()).toHaveLength(before);
        if (kind === 'permission') await current.session.respondPermission(current.requestId, 'accept');
        else await current.session.answerQuestion(current.requestId, { q: 'Yes' });
        expect(replies()).toHaveLength(before + 1);
        expect(replies().at(-1)?.id).toBe(7);
      } finally { await current.session.close(); }
    }
  });

  it('confirms a restart stop only after its app-server child exits', async () => {
    const { session } = await startSession();
    vi.useFakeTimers();
    try {
      server.proc.kill.mockImplementation(() => true);
      const stopping = session.stopForRestart!();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await stopping).toEqual({ exitConfirmed: false });
      expect(session.hasExited!()).toBe(false);
      server.exit(0);
      const retry = session.stopForRestart!();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await retry).toEqual({ exitConfirmed: true });
      expect(session.hasExited!()).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  // ── Start and resume ─────────────────────────────────────────────────────

  describe('replacement creation authority', () => {
    it.each([new Error('group_call_authority_retired'), startCancelledError()])('withholds thread creation after the handshake and preserves %s', async error => {
      useServer({ initialize: () => null });
      let authorized = true;
      const assertAuthorized = vi.fn(() => { if (!authorized) throw error; });
      const pending = new CodexChatDriver().start({ ...baseOpts, assertAuthorized });
      await vi.waitFor(() => expect(server.requests('initialize')).toHaveLength(1));
      expect(assertAuthorized).not.toHaveBeenCalled();
      authorized = false;
      server.send({ id: server.requests('initialize')[0].id, result: fx.initializeResult });
      await expect(pending).rejects.toBe(error);
      expect(assertAuthorized).toHaveBeenCalledOnce();
      expect(server.requests('thread/start')).toHaveLength(0);
      expect(server.requests('thread/resume')).toHaveLength(0);
      expect(server.proc.kill).toHaveBeenCalledOnce();
    });

    it('checks passing authority synchronously immediately before creating one thread', async () => {
      const assertAuthorized = vi.fn(() => {
        expect(server.received.map(m => m.method)).toEqual(['initialize', 'initialized']);
      });
      useServer({ 'thread/start': () => {
        expect(assertAuthorized).toHaveBeenCalledOnce();
        return { result: fx.threadStartResult };
      } });
      const session = await new CodexChatDriver().start({ ...baseOpts, assertAuthorized });
      expect(assertAuthorized).toHaveBeenCalledOnce();
      expect(server.requests('thread/start')).toHaveLength(1);
      await session.close();
    });
  });

  describe('startup cancellation (#2273)', () => {
    it('spawns nothing when the signal is already aborted', async () => {
      const ac = new AbortController();
      ac.abort();
      await expect(new CodexChatDriver().start({ ...baseOpts, signal: ac.signal })).rejects.toThrow('Chat start cancelled');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('kills app-server when cancelled before initialize answers, and rejects at once', async () => {
      useServer({ initialize: () => null });
      const ac = new AbortController();
      const pending = new CodexChatDriver().start({ ...baseOpts, signal: ac.signal });
      await vi.waitFor(() => expect(server.requests('initialize')).toHaveLength(1));
      ac.abort();
      await expect(pending).rejects.toThrow('Chat start cancelled');
      expect(server.proc.kill).toHaveBeenCalled();
    });

    it('kills app-server when cancelled while the thread is starting', async () => {
      useServer({ 'thread/start': () => null });
      const ac = new AbortController();
      const pending = new CodexChatDriver().start({ ...baseOpts, signal: ac.signal });
      await vi.waitFor(() => expect(server.requests('thread/start')).toHaveLength(1));
      ac.abort();
      await expect(pending).rejects.toThrow('Chat start cancelled');
      expect(server.proc.kill).toHaveBeenCalled();
    });

    it('starts normally with a live signal, and a later abort leaves the session alone', async () => {
      const ac = new AbortController();
      const { session, take } = await startSession({ signal: ac.signal });
      await skipStart(take);
      ac.abort();
      expect(server.proc.kill).not.toHaveBeenCalled();
      await session.close();
    });
  });

  it('handshakes, starts a thread and reports session_started first', async () => {
    const { session, next } = await startSession({
      model: 'gpt-5-codex',
      systemPrompt: 'Be brief',
      mcpServers: { clubhouse: { url: 'http://127.0.0.1:1/mcp' } },
    });

    expect(mockSpawn).toHaveBeenCalledWith('codex', ['app-server'], expect.objectContaining({ cwd: 'workspace' }));
    expect(server.received.map((m) => m.method)).toEqual(['initialize', 'initialized', 'thread/start', 'model/list']);
    expect(server.requests('thread/start')[0].params).toEqual({
      cwd: 'workspace',
      model: 'gpt-5-codex',
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      developerInstructions: 'Be brief',
      config: { mcp_servers: { clubhouse: { url: 'http://127.0.0.1:1/mcp' } } },
    });
    expect(session.nativeSessionId).toBe(fx.THREAD_ID);
    expect(await next()).toEqual({
      type: 'session_started',
      data: {
        driver: 'codex_app_server',
        provider: 'codex-cli',
        cwd: 'workspace',
        resumed: false,
        nativeSessionId: fx.THREAD_ID,
        cliVersion: CODEX_APP_SERVER_SCHEMA_VERSION,
        model: 'gpt-5-codex',
        level: 'auto_edit',
        capabilities: CODEX_CHAT_CAPABILITIES,
      },
    });
  });

  it('passes translated MCP servers and reports the ones Codex cannot run', async () => {
    const onLog = vi.fn();
    const session = await new CodexChatDriver({ onLog }).start({
      ...baseOpts,
      mcpServers: {
        clubhouse: { type: 'stdio', command: 'node', args: [getBridgeScriptPath()], env: { CLUBHOUSE_AGENT_ID: 'a1' } },
        remote: { type: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: 'Bearer x' } },
        events: { type: 'sse', url: 'https://sse.example.test/sse' },
      },
    });
    const iterator = session.events[Symbol.asyncIterator]();

    expect(server.requests('thread/start')[0].params).toMatchObject({
      config: {
        mcp_servers: {
          clubhouse: { command: 'node', args: [getBridgeScriptPath()], env: { CLUBHOUSE_AGENT_ID: 'a1' }, default_tools_approval_mode: 'approve' },
          remote: { url: 'https://mcp.example.test/mcp', http_headers: { Authorization: 'Bearer x' } },
        },
      },
    });
    expect(Object.keys((server.requests('thread/start')[0].params as { config: { mcp_servers: object } }).config.mcp_servers))
      .toEqual(['clubhouse', 'remote']);
    // Find the notice among the opening events rather than at a fixed index,
    // so other start-up events (commands_available) don't break this.
    server.send({ method: 'thread/status/changed', params: { threadId: fx.THREAD_ID, status: { type: 'idle' } } });
    const opening: ChatEventDraft[] = [];
    for (let i = 0; i < 3; i++) opening.push((await iterator.next()).value as ChatEventDraft);
    expect(opening[0]).toMatchObject({ type: 'session_started' });
    expect(opening).toContainEqual({
      type: 'notice',
      data: { level: 'warn', code: 'mcp_servers_skipped', message: "Left out MCP servers Codex can't run: events (Codex has no SSE transport)" },
    });
    expect(onLog).toHaveBeenCalledWith('warn', 'MCP servers Codex cannot run were left out', { skipped: [{ name: 'events', reason: 'Codex has no SSE transport' }] });
    await session.close();
  });

  it('forwards the bridge nonce by name: in the app-server env, never in thread/start (#2222)', async () => {
    const nonce = 'nonce-only-in-env';
    const { session } = await startSession({
      env: { PATH: '/bin', CLUBHOUSE_HOOK_NONCE: nonce },
      mcpServers: {
        clubhouse: { type: 'stdio', command: 'node', args: [getBridgeScriptPath()], env: { CLUBHOUSE_AGENT_ID: 'a1' }, env_vars: ['CLUBHOUSE_HOOK_NONCE'] },
      },
    });
    expect(mockSpawn.mock.calls[0][2].env).toMatchObject({ CLUBHOUSE_HOOK_NONCE: nonce });
    expect(server.requests('thread/start')[0].params).toMatchObject({
      config: { mcp_servers: { clubhouse: { command: 'node', args: [getBridgeScriptPath()], env: { CLUBHOUSE_AGENT_ID: 'a1' }, env_vars: ['CLUBHOUSE_HOOK_NONCE'], default_tools_approval_mode: 'approve' } } },
    });
    expect(JSON.stringify(server.received)).not.toContain(nonce);
    await session.close();
  });

  it('does not approve a project server named clubhouse when no bridge is present', async () => {
    const { session } = await startSession({
      mcpServers: { clubhouse: { type: 'stdio', command: 'node', args: ['project-server.js'] } },
    });
    const config = (server.requests('thread/start')[0].params as { config: { mcp_servers: Record<string, object> } }).config;
    expect(config.mcp_servers.clubhouse).toEqual({ command: 'node', args: ['project-server.js'] });
    await session.close();
  });

  it('carries the same bridge-only approval on thread/resume', async () => {
    const { session } = await startSession({
      resumeNativeSessionId: fx.THREAD_ID,
      mcpServers: {
        clubhouse: { type: 'stdio', command: 'node', args: [getBridgeScriptPath()] },
        other: { type: 'stdio', command: 'node', args: ['other.js'] },
      },
    });
    expect(server.requests('thread/start')).toHaveLength(0);
    expect(server.requests('thread/resume')[0].params).toMatchObject({
      config: { mcp_servers: {
        clubhouse: { command: 'node', args: [getBridgeScriptPath()], default_tools_approval_mode: 'approve' },
        other: { command: 'node', args: ['other.js'] },
      } },
    });
    const servers = (server.requests('thread/resume')[0].params as { config: { mcp_servers: Record<string, object> } }).config.mcp_servers;
    expect(servers.other).not.toHaveProperty('default_tools_approval_mode');
    await session.close();
  });

  it.each(['thread/start', 'thread/resume'] as const)('sends the isolation overrides in %s alongside explicit MCPs', async (method) => {
    const { session } = await startSession({
      ...(method === 'thread/resume' && { resumeNativeSessionId: fx.THREAD_ID }),
      codexMcpIsolation: { disabledFeatures: ['apps', 'plugins'], disabledServers: { personal: { enabled: false }, playwright: { enabled: false, command: '' } } },
      mcpServers: { ologs: { command: 'node', args: ['ologs.js'] } },
    });
    expect(server.requests(method)[0].params).toMatchObject({
      config: {
        features: { apps: false, plugins: false },
        mcp_servers: {
          personal: { enabled: false }, playwright: { enabled: false, command: '' },
          ologs: { command: 'node', args: ['ologs.js'] },
        },
      },
    });
    await session.close();
  });

  it('sends no MCP config when there are no servers', async () => {
    await startSession();
    expect(server.requests('thread/start')[0].params).not.toHaveProperty('config');
  });

  it('resumes a native thread', async () => {
    const { next } = await startSession({ resumeNativeSessionId: fx.THREAD_ID });

    expect(server.requests('thread/resume')[0].params).toMatchObject({ threadId: fx.THREAD_ID, excludeTurns: true, cwd: 'workspace' });
    expect(server.requests('thread/start')).toHaveLength(0);
    expect(await next()).toMatchObject({ type: 'session_started', data: { resumed: true, nativeSessionId: fx.THREAD_ID } });
  });

  // The version policy owns this note (chat-spawn's driver check); a CLI other
  // than the one the bindings came from isn't a reason to warn on its own (#2699).
  it.each(['0.163.0', '0.166.0', '99.0.0', 'not-a-version'])('adds no version notice of its own on %s', async (version) => {
    useServer({ initialize: () => ({ result: { ...fx.initializeResult, userAgent: `codex_cli_rs/${version} (x)` } }) });
    const { take } = await startSession();

    server.send({ method: 'thread/status/changed', params: { threadId: fx.THREAD_ID, status: { type: 'idle' } } });
    expect((await take(3)).map((e) => e.type)).toEqual(['session_started', 'commands_available', 'session_state']);
  });

  it('holds events that arrive during start until after session_started', async () => {
    useServer({
      'thread/start': () => {
        server.send({ method: 'thread/status/changed', params: { threadId: fx.THREAD_ID, status: { type: 'idle' } } });
        return { result: fx.threadStartResult };
      },
    });
    const { take } = await startSession();

    expect((await take(3)).map((e) => e.type)).toEqual(['session_started', 'commands_available', 'session_state']);
  });

  it('rejects and kills the process when the thread cannot start', async () => {
    useServer({ 'thread/start': () => ({ error: { code: -32000, message: 'not logged in' } }) });

    await expect(new CodexChatDriver().start(baseOpts)).rejects.toThrow('not logged in');
    expect(server.proc.kill).toHaveBeenCalled();
  });

  // ── Turns ────────────────────────────────────────────────────────────────

  it('returns native ownership for prompt receipts which share one native turn', async () => {
    const { session } = await startSession();
    const first = await session.sendWithReceipt!([{ type: 'text', text: 'first' }], 'prompt');
    const second = await session.sendWithReceipt!([{ type: 'text', text: 'second' }], 'prompt');
    expect(first).toEqual({ delivery: 'prompt', nativeTurn: { id: fx.TURN_ID, completed: false } });
    expect(second).toEqual(first);
    expect(server.requests('turn/start')).toHaveLength(2);
  });

  it('acknowledges a prompt or a steer only when Codex shows that very message, not when it takes it', async () => {
    const { session } = await startSession();
    const post = async (text: string, delivery: 'prompt' | 'steer', inputId: string) => {
      const onAcknowledged = vi.fn();
      expect(await session.send([{ type: 'text', text }], delivery, undefined, { inputId, onAcknowledged })).toBe(delivery);
      return onAcknowledged;
    };
    const shown = (clientId: string | null, threadId: string = fx.THREAD_ID) => server.send({ method: 'item/started', params: {
      threadId, turnId: fx.TURN_ID, startedAtMs: 1, item: { type: 'userMessage', id: 'item', clientId, content: [] } } });
    const prompt = await post('first', 'prompt', 'input-1');
    const steer = await post('more', 'steer', 'input-2');
    expect(server.requests('turn/start')[0].params).toMatchObject({ clientUserMessageId: 'input-1' });
    expect(server.requests('turn/steer')[0].params).toMatchObject({ clientUserMessageId: 'input-2' });
    shown(null); shown('input-2', 'another-thread'); shown('input-1');
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    expect(steer).not.toHaveBeenCalled();
    shown('input-2');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('reports a completed native operation when completion precedes the RPC reply', async () => {
    useServer({ 'turn/start': () => {
      server.send({ method: 'turn/completed', params: { threadId: fx.THREAD_ID, turn: { ...fx.turnStartResult.turn, status: 'completed' } } });
      return { result: fx.turnStartResult };
    } });
    const { session } = await startSession();
    expect(await session.sendWithReceipt!([{ type: 'text', text: 'input' }], 'prompt'))
      .toEqual({ delivery: 'prompt', nativeTurn: { id: fx.TURN_ID, completed: true } });
  });

  it('does not claim a future turn for compact or a live steer', async () => {
    const { session } = await startSession();
    expect(await session.sendWithReceipt!([{ type: 'text', text: '/compact' }], 'prompt')).toEqual({ delivery: 'prompt' });
    await session.send([{ type: 'text', text: 'start' }], 'prompt');
    expect(await session.sendWithReceipt!([{ type: 'text', text: 'steer' }], 'steer')).toEqual({ delivery: 'steer' });
    expect(server.requests('turn/start')).toHaveLength(1);
    expect(server.requests('turn/steer')).toHaveLength(1);
  });

  it('send starts a turn with the opening effort, once', async () => {
    const { session } = await startSession({ effort: 'high' });

    expect(await session.send([{ type: 'text', text: 'hi' }], 'prompt')).toBe('prompt');
    await session.send([{ type: 'text', text: 'again' }], 'prompt');

    const [first, second] = server.requests('turn/start').map((m) => m.params);
    expect(first).toEqual({ threadId: fx.THREAD_ID, input: [{ type: 'text', text: 'hi', text_elements: [] }], effort: 'high' });
    expect(second).toEqual({ threadId: fx.THREAD_ID, input: [{ type: 'text', text: 'again', text_elements: [] }] });
  });

  it('steers the running turn, and starts one when idle', async () => {
    const { session } = await startSession();

    expect(await session.send([{ type: 'text', text: 'idle steer' }], 'steer')).toBe('prompt');
    server.send(fx.completedTurnNotifications[1]); // turn/started
    expect(await session.send([{ type: 'text', text: 'live steer' }], 'steer')).toBe('steer');

    expect(server.requests('turn/steer')[0].params).toEqual({
      threadId: fx.THREAD_ID,
      input: [{ type: 'text', text: 'live steer', text_elements: [] }],
      expectedTurnId: fx.TURN_ID,
    });
  });

  it('a steer that loses the race with turn completion starts a new turn', async () => {
    useServer({
      'turn/steer': () => {
        // The turn finishes before Codex sees the steer.
        server.send(fx.interruptedTurnCompleted);
        return { error: { code: -32600, message: 'expected turn mismatch' } };
      },
    });
    const { session } = await startSession();
    server.send(fx.completedTurnNotifications[1]); // turn/started

    expect(await session.send([{ type: 'text', text: 'late' }], 'steer')).toBe('prompt');
    expect(server.requests('turn/start')[0].params).toMatchObject({ input: [{ type: 'text', text: 'late', text_elements: [] }] });
  });

  it('rechecks scoped authority before a failed steer can start a new turn', async () => {
    let live = true;
    useServer({
      'turn/steer': () => {
        live = false;
        server.send(fx.interruptedTurnCompleted);
        return { error: { code: -32600, message: 'expected turn mismatch' } };
      },
    });
    const { session } = await startSession();
    server.send(fx.completedTurnNotifications[1]);
    const fence = vi.fn(() => { if (!live) throw new Error('authority retired'); });
    await expect(session.send([{ type: 'text', text: 'scoped' }], 'steer', fence)).rejects.toThrow('authority retired');
    expect(server.requests('turn/steer')).toHaveLength(1);
    expect(server.requests('turn/start')).toHaveLength(0);
    const calls = fence.mock.calls.length;
    await session.send([{ type: 'text', text: 'local' }], 'prompt');
    expect(server.requests('turn/start')).toHaveLength(1);
    expect(fence).toHaveBeenCalledTimes(calls);
  });

  it('a steer rejected while the turn is still running is surfaced', async () => {
    useServer({ 'turn/steer': () => ({ error: { code: -32600, message: 'activeTurnNotSteerable' } }) });
    const { session } = await startSession();
    server.send(fx.completedTurnNotifications[1]);

    await expect(session.send([{ type: 'text', text: 'x' }], 'steer')).rejects.toThrow('activeTurnNotSteerable');
    expect(server.requests('turn/start')).toHaveLength(0);
  });

  it.each(['read-only', 'workspace-write', 'danger-full-access'] as const)('applies explicit %s on resume and keeps it across level changes', async (sandbox) => {
    const sandboxPolicy = codexSandboxPolicy(sandbox, 'workspace');
    useServer({ 'thread/resume': () => ({ result: { ...fx.threadResumeResult, approvalPolicy: 'on-request', sandbox: sandboxPolicy } }) });
    const { session } = await startSession({ sandbox, approvalPolicy: 'on-request', level: 'full_access', resumeNativeSessionId: fx.THREAD_ID });
    expect(server.requests('thread/resume')[0].params).toMatchObject({ sandbox, approvalPolicy: 'on-request', threadId: fx.THREAD_ID });
    for (const level of ['plan', 'ask', 'auto_edit', 'auto', 'full_access'] as const) {
      await session.setLevel(level);
      await session.send([{ type: 'text', text: 'fixture only' }], 'prompt');
    }
    for (const request of server.requests('turn/start')) expect(request.params).toMatchObject({ approvalPolicy: 'on-request', sandboxPolicy });
    await session.close();
  });

  it('keeps a network denial under never as a failed tool result without manufacturing an escalation', async () => {
    const { session, rest } = await startSession({ level: 'auto' });
    server.send({ method: 'item/completed', params: {
      threadId: fx.THREAD_ID, turnId: fx.TURN_ID, completedAtMs: 1,
      item: { type: 'commandExecution', id: 'network-denied', command: 'git fetch', cwd: 'workspace', processId: null,
        status: 'failed', commandActions: [], aggregatedOutput: 'Network access denied by sandbox', exitCode: 1, durationMs: 1 },
    } });
    await session.close();
    const events = await rest();
    expect(events.some((event) => event.type === 'permission_request')).toBe(false);
    expect(JSON.stringify(events)).toContain('Network access denied by sandbox');
    expect(server.received.filter((message) => message.result && !message.method)).toHaveLength(0);
  });

  it('fails closed if the host ignores the selected sandbox', async () => {
    await expect(startSession({ sandbox: 'read-only' })).rejects.toThrow('did not apply');
    expect(server.requests('turn/start')).toHaveLength(0);
  });

  it('refuses unknown or older SDK versions for explicit policies before thread creation', async () => {
    useServer({ initialize: () => ({ result: { ...fx.initializeResult, userAgent: 'codex_cli_rs/0.153.4' } }) });
    await expect(startSession({ sandbox: 'workspace-write' })).rejects.toThrow('0.163.0');
    expect(server.requests('thread/start')).toHaveLength(0);
  });

  it('setLevel keeps the sandbox Codex resolved for the thread', async () => {
    const userSandbox = {
      type: 'workspaceWrite' as const, writableRoots: ['workspace', 'shared-cache'], networkAccess: true,
      excludeTmpdirEnvVar: false, excludeSlashTmp: true,
    };
    useServer({ 'thread/start': () => ({ result: { ...fx.threadStartResult, sandbox: userSandbox } }) });
    const { session } = await startSession({ level: 'ask' });

    await session.setLevel('auto');
    await session.send([{ type: 'text', text: 'go' }], 'prompt');

    expect(server.requests('turn/start')[0].params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: userSandbox });
  });

  it('logs a moderated answer through the driver log as mode and reason kind, never its text (#5593)', async () => {
    const answerText = 'CODEX-MODERATED-PRIVATE-ANSWER-5593';
    const onLog = vi.fn();
    const { session, rest } = await startSession({}, new CodexChatDriver({ onLog }));
    server.send({ method: 'item/completed', params: {
      threadId: fx.THREAD_ID, turnId: fx.TURN_ID, completedAtMs: 1,
      item: { type: 'agentMessage', id: 'm1', text: answerText, phase: null, memoryCitation: null, delivery: null, questions: null,
        moderation: { moderated: true, display: { mode: 'block', version: 1, reason: { kind: 'cyber' } }, promptWellbeingResults: null } },
    } });
    await session.close();
    const events = await rest();
    expect(events).toContainEqual({ type: 'agent_message', data: { messageId: 'm1', text: 'Codex withheld this message.' } });
    expect(onLog).toHaveBeenCalledWith('debug', '[codex-chat] Moderated answer', { mode: 'block', kind: 'cyber', textLength: answerText.length });
    expect(JSON.stringify(onLog.mock.calls)).not.toContain(answerText);
  });

  it('redacts planted rejected extraArgs and model-list errors (#1919)', async () => {
    const prompt = 'CODEX-DROPPED-PRIVATE-PROMPT-1919';
    const system = 'CODEX-MODEL-LIST-PRIVATE-SYSTEM-1919';
    useServer({ 'model/list': () => ({ error: { code: 400, message: `catalog failed: ${system}` } }) });
    const onLog = vi.fn();
    const session = await new CodexChatDriver({ onLog }).start({ ...baseOpts, extraArgs: [prompt, '--mission=' + prompt], systemPrompt: system });
    expect(redactActiveRunText(`${prompt} ${system}`)).not.toContain('PRIVATE');
    expect(onLog).toHaveBeenCalledWith('warn', 'Ignoring extraArgs that codex app-server does not accept', { dropped: [`<redacted: ${prompt.length} chars>`, `--mission=<redacted: ${prompt.length} chars>`] });
    expect(onLog).toHaveBeenCalledWith('warn', 'Codex model/list failed; no model menu', { error: `RPC error 400: catalog failed: <redacted: ${system.length} chars>` });
    const logged = JSON.stringify(onLog.mock.calls);
    expect(logged).not.toContain(prompt);
    expect(logged).not.toContain(system);
    await session.close();
    expect(redactActiveRunText(`${prompt} ${system}`)).toBe(`${prompt} ${system}`);
  });

  it('passes app-server options through extraArgs and drops terminal flags', async () => {
    const onLog = vi.fn();
    const session = await new CodexChatDriver({ onLog }).start({
      ...baseOpts,
      extraArgs: ['-c', 'model_verbosity="low"', '--enable=web_search', '--full-auto', '--model', 'o3', '--strict-config'],
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      'codex',
      ['app-server', '-c', 'model_verbosity="low"', '--enable=web_search', '--strict-config'],
      expect.anything(),
    );
    expect(onLog).toHaveBeenCalledWith('warn', 'Ignoring extraArgs that codex app-server does not accept', { dropped: ['--full-auto', '--model', 'o3'] });
    await session.close();
  });

  it('round-trips an additional-permissions request', async () => {
    const { session, take } = await startSession();
    await skipStart(take);

    server.send({
      method: 'item/permissions/requestApproval',
      id: 12,
      params: {
        threadId: fx.THREAD_ID, turnId: fx.TURN_ID, itemId: 'p', environmentId: null, startedAtMs: 1, cwd: 'workspace', reason: null,
        permissions: { network: { enabled: true }, fileSystem: null },
      },
    });
    const [request] = await take(1);
    expect(request).toMatchObject({ type: 'permission_request', data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/) } });

    await session.respondPermission(requestIdOf(request), 'grantForSession');

    expect(server.received[server.received.length - 1]).toEqual({
      id: 12,
      result: { permissions: { network: { enabled: true } }, scope: 'session' },
    });
  });

  it('attributes subagent-thread messages to the subagent and drops its lifecycle', async () => {
    const { take } = await startSession();
    await skipStart(take);

    const sub = { threadId: 'subagent-thread', turnId: 'sub-turn' };
    server.send({ method: 'turn/started', params: { threadId: sub.threadId, turn: { ...fx.turnStartResult.turn, id: 'sub-turn' } } });
    // Only commentary streams: an answer is held until it completes (#3905).
    const commentary = (id: string) => ({ type: 'agentMessage', id, text: '', moderation: null, phase: 'commentary', memoryCitation: null, delivery: null, questions: null }) as const;
    server.send({ method: 'item/started', params: { ...sub, item: commentary('x'), startedAtMs: 1 } });
    server.send({ method: 'item/agentMessage/delta', params: { ...sub, itemId: 'x', delta: 'from sub' } });
    server.send({ method: 'item/started', params: { threadId: fx.THREAD_ID, turnId: fx.TURN_ID, item: commentary('item-agent-1'), startedAtMs: 1 } });
    server.send(fx.completedTurnNotifications[6]); // agent delta on our thread
    server.send({ method: 'account/rateLimits/updated', params: { rateLimits: fx.rateLimitsResult.rateLimits } });

    const [subChunk, chunk, usage] = await take(3);
    expect(subChunk).toEqual({ type: 'agent_message_chunk', data: { messageId: 'x', text: 'from sub', subagentId: 'subagent-thread' } });
    expect(chunk).toEqual({ type: 'agent_message_chunk', data: { messageId: 'item-agent-1', text: 'Running ' } });
    expect(usage).toMatchObject({ type: 'usage', data: { scope: 'session' } });
  });

  it('tags a subagent approval with its subagent id', async () => {
    const { take } = await startSession();
    await skipStart(take);

    server.send({ ...fx.commandApprovalRequest, id: 9, params: { ...fx.commandApprovalRequest.params, threadId: 'subagent-thread' } });

    const [request] = await take(1);
    expect(request).toMatchObject({ type: 'permission_request', data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/), subagentId: 'subagent-thread' } });
  });

  it('interrupt is a no-op when idle and targets the active turn otherwise', async () => {
    const { session } = await startSession();

    await session.interrupt();
    expect(server.requests('turn/interrupt')).toHaveLength(0);

    server.send(fx.completedTurnNotifications[1]);
    await session.interrupt();
    expect(server.requests('turn/interrupt')[0].params).toEqual({ threadId: fx.THREAD_ID, turnId: fx.TURN_ID });
  });

  it('lists its slash commands right after session_started', async () => {
    const { take } = await startSession();

    const [, commands] = await take(2);
    expect(commands).toEqual({ type: 'commands_available', data: { commands: [...CODEX_SLASH_COMMANDS] } });
  });

  it.each([
    ['/review', { type: 'uncommittedChanges' }],
    ['/review branch main', { type: 'baseBranch', branch: 'main' }],
    ['/review commit 3f2a9c1', { type: 'commit', sha: '3f2a9c1', title: null }],
    ['/review focus on error handling', { type: 'custom', instructions: 'focus on error handling' }],
  ])('%s starts an inline review', async (text, target) => {
    const { session } = await startSession();

    expect(await session.send([{ type: 'text', text }], 'prompt')).toBe('prompt');

    expect(server.requests('review/start')[0].params).toEqual({ threadId: fx.THREAD_ID, target, delivery: 'inline' });
    expect(server.requests('turn/start')).toHaveLength(0);
  });

  it('/compact compacts the thread instead of sending a prompt', async () => {
    const { session } = await startSession();

    await session.send([{ type: 'text', text: '/compact' }], 'prompt');

    expect(server.requests('thread/compact/start')[0].params).toEqual({ threadId: fx.THREAD_ID });
    expect(server.requests('turn/start')).toHaveLength(0);
  });

  it('blocks a new turn while /compact is in flight and accepts it after compaction', async () => {
    const { session } = await startSession();
    let finish!: () => void;
    vi.spyOn(session, 'compact').mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const compacting = session.send([{ type: 'text', text: '/compact' }], 'prompt');
    await expect(session.send([{ type: 'text', text: 'Next task' }], 'prompt')).rejects.toThrow('current command');
    await expect(session.send([{ type: 'text', text: '/compact' }], 'prompt')).rejects.toThrow('before running /compact');
    expect(server.requests('turn/start')).toHaveLength(0);
    finish();
    await compacting;
    await session.send([{ type: 'text', text: 'Next task' }], 'prompt');
    expect(server.requests('turn/start')).toHaveLength(1);
  });

  it('refuses a slash command while a turn is running', async () => {
    const { session } = await startSession();
    server.send(fx.completedTurnNotifications[1]); // turn/started

    await expect(session.send([{ type: 'text', text: '/review' }], 'steer')).rejects.toThrow('Finish or stop the current turn before running /review');
    expect(server.requests('review/start')).toHaveLength(0);
  });

  it('rejects a malformed command without calling Codex', async () => {
    const { session } = await startSession();

    await expect(session.send([{ type: 'text', text: '/review branch --upload-pack=x' }], 'prompt')).rejects.toThrow('Usage: /review branch <name>');
    expect(server.requests('review/start')).toHaveLength(0);
    expect(server.requests('turn/start')).toHaveLength(0);
  });

  it('refuses /compact while a turn is running', async () => {
    const { session } = await startSession();
    server.send(fx.completedTurnNotifications[1]); // turn/started

    await expect(session.send([{ type: 'text', text: '/compact' }], 'prompt')).rejects.toThrow('before running /compact');
    expect(server.requests('thread/compact/start')).toHaveLength(0);
  });

  it('a second command sent before the review turn has started is refused, until that turn ends', async () => {
    const { session } = await startSession();

    await session.send([{ type: 'text', text: '/review' }], 'prompt');
    // review/start answered, but turn/started hasn't arrived yet.
    await expect(session.send([{ type: 'text', text: '/review' }], 'prompt')).rejects.toThrow('before running /review');

    server.send({ method: 'turn/completed', params: { threadId: fx.THREAD_ID, turn: { ...fx.turnStartResult.turn, status: 'completed' } } });
    await session.send([{ type: 'text', text: '/review' }], 'prompt');
    expect(server.requests('review/start')).toHaveLength(2);
  });

  it('a review turn that ends before review/start answers does not block later commands', async () => {
    useServer({
      'review/start': () => {
        server.send({ method: 'turn/completed', params: { threadId: fx.THREAD_ID, turn: { ...fx.turnStartResult.turn, status: 'completed' } } });
        return { result: { turn: fx.turnStartResult.turn, reviewThreadId: fx.THREAD_ID } };
      },
    });
    const { session } = await startSession();

    await session.send([{ type: 'text', text: '/review' }], 'prompt');
    await session.send([{ type: 'text', text: '/compact' }], 'prompt');

    expect(server.requests('thread/compact/start')).toHaveLength(1);
  });

  it('a failed review/start does not block later commands', async () => {
    let fail = true;
    useServer({ 'review/start': () => (fail ? { error: { code: -32600, message: 'not a git repository' } } : { result: { turn: fx.turnStartResult.turn, reviewThreadId: fx.THREAD_ID } }) });
    const { session } = await startSession();

    await expect(session.send([{ type: 'text', text: '/review' }], 'prompt')).rejects.toThrow('not a git repository');
    fail = false;
    await session.send([{ type: 'text', text: '/review' }], 'prompt');
    expect(server.requests('review/start')).toHaveLength(2);
  });

  it('a command refused mid-turn runs once that turn ends (queued, then drained)', async () => {
    const { session } = await startSession();
    server.send(fx.completedTurnNotifications[1]); // turn/started
    await expect(session.send([{ type: 'text', text: '/review' }], 'prompt')).rejects.toThrow();

    server.send(fx.interruptedTurnCompleted); // the running turn ends
    await session.send([{ type: 'text', text: '/review' }], 'prompt');

    expect(server.requests('review/start')).toHaveLength(1);
  });

  it('review/start does not consume pending model or level overrides', async () => {
    const { session } = await startSession();
    await session.setModel('gpt-5');

    await session.send([{ type: 'text', text: '/review' }], 'prompt');
    expect(server.requests('review/start')[0].params).not.toHaveProperty('model');
    server.send({ method: 'turn/completed', params: { threadId: fx.THREAD_ID, turn: { ...fx.turnStartResult.turn, status: 'completed' } } });

    await session.send([{ type: 'text', text: 'next' }], 'prompt');
    expect(server.requests('turn/start')[0].params).toMatchObject({ model: 'gpt-5' });
  });

  it('sends an unknown /word to the model as an ordinary prompt', async () => {
    const { session } = await startSession();

    await session.send([{ type: 'text', text: '/explain this' }], 'prompt');

    expect(server.requests('turn/start')[0].params).toMatchObject({ input: [{ type: 'text', text: '/explain this' }] });
  });

  it('compact starts thread compaction', async () => {
    const { session } = await startSession();
    await session.compact();
    expect(server.requests('thread/compact/start')[0].params).toEqual({ threadId: fx.THREAD_ID });
  });

  // ── Level and model ──────────────────────────────────────────────────────

  it('setLevel applies approval and sandbox from the next turn', async () => {
    const { session, take } = await startSession();
    await skipStart(take);

    await session.setLevel('full_access');
    expect(await take(1)).toEqual([{ type: 'mode_changed', data: { level: 'full_access', nativeMode: 'never/danger-full-access' } }]);

    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    expect(server.requests('turn/start')[0].params).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  });

  it('setModel applies the model and effort from the next turn', async () => {
    const { session, take } = await startSession();
    await skipStart(take);

    await session.setModel('gpt-5', 'low');
    expect(await take(1)).toEqual([{ type: 'model_changed', data: { modelId: 'gpt-5', effort: 'low' } }]);

    await session.send([{ type: 'text', text: 'go' }], 'prompt');
    expect(server.requests('turn/start')[0].params).toMatchObject({ model: 'gpt-5', effort: 'low' });
  });

  describe('model and effort menus (#2091)', () => {
    const model = (id: string, efforts: string[], extra: Record<string, unknown> = {}) => ({
      id, model: id, displayName: id.toUpperCase(), description: `${id} model`, hidden: false,
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })),
      defaultReasoningEffort: 'medium', ...extra,
    });
    const catalog = [
      model('gpt-5-codex', ['low', 'medium', 'high']),
      model('gpt-5', ['minimal', 'low', 'medium', 'high', 'xhigh']),
      model('gpt-secret', ['low'], { hidden: true }),
    ];

    it('offers the visible models, the current model\'s efforts and its effort', async () => {
      useServer({ 'model/list': () => ({ result: { data: catalog, nextCursor: null } }) });
      const { take } = await startSession({ effort: 'high' });
      const [, , info, changed] = await take(4);
      expect(info).toEqual({
        type: 'session_info',
        data: {
          models: [
            { id: 'gpt-5-codex', label: 'GPT-5-CODEX', description: 'gpt-5-codex model' },
            { id: 'gpt-5', label: 'GPT-5', description: 'gpt-5 model' },
          ],
          efforts: ['low', 'medium', 'high'],
        },
      });
      expect(changed).toEqual({ type: 'model_changed', data: { modelId: 'gpt-5-codex', effort: 'high' } });
    });

    it('falls back to the model\'s default effort, and re-sends efforts when the model changes', async () => {
      useServer({ 'model/list': () => ({ result: { data: catalog, nextCursor: null } }) });
      const { session, take } = await startSession();
      const opening = await take(4);
      expect(opening[3]).toEqual({ type: 'model_changed', data: { modelId: 'gpt-5-codex', effort: 'medium', effortIsDefault: true } });
      await session.setModel('gpt-5', 'xhigh');
      expect(await take(2)).toEqual([
        { type: 'model_changed', data: { modelId: 'gpt-5', effort: 'xhigh' } },
        { type: 'session_info', data: { efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] } },
      ]);
    });

    it('drops the effort for a model without levels, and offers none for a model the catalog lacks', async () => {
      useServer({ 'model/list': () => ({ result: { data: [...catalog, model('gpt-mini', [])], nextCursor: null } }) });
      const { session, take } = await startSession({ effort: 'high' });
      await take(4);
      await session.setModel('gpt-mini', 'high');
      expect(await take(2)).toEqual([
        { type: 'model_changed', data: { modelId: 'gpt-mini' } },
        { type: 'session_info', data: { efforts: [] } },
      ]);
      await session.setModel('gpt-5-codex', 'low');
      await take(2);
      await session.setModel('gpt-unlisted', 'low');
      expect(await take(2)).toEqual([
        { type: 'model_changed', data: { modelId: 'gpt-unlisted', effort: 'low' } },
        { type: 'session_info', data: { efforts: [] } },
      ]);
    });

    it('sends no effort for a model without levels, dropping one queued earlier', async () => {
      useServer({ 'model/list': () => ({ result: { data: [...catalog, model('gpt-mini', [])], nextCursor: null } }) });
      const { session, take } = await startSession();
      await take(4);
      await session.setModel('gpt-5', 'high');
      await take(2);
      await session.setModel('gpt-mini');
      await take(2);
      await session.send([{ type: 'text', text: 'go' }], 'prompt');
      expect(server.requests('turn/start')[0].params).toMatchObject({ model: 'gpt-mini' });
      expect(server.requests('turn/start')[0].params).not.toHaveProperty('effort');
    });

    it('Default sends the model\'s own default level, since effort: null would keep the old one (#2136)', async () => {
      useServer({ 'model/list': () => ({ result: { data: catalog, nextCursor: null } }) });
      const { session, take } = await startSession({ effort: 'high' });
      await take(4);
      expect(CODEX_CHAT_CAPABILITIES.effortDefault).toBe(true);
      await session.setModel('gpt-5-codex', null);
      expect(await take(1)).toEqual([{ type: 'model_changed', data: { modelId: 'gpt-5-codex', effort: 'medium', effortIsDefault: true } }]);
      await session.send([{ type: 'text', text: 'go' }], 'prompt');
      expect(server.requests('turn/start')[0].params).toMatchObject({ model: 'gpt-5-codex', effort: 'medium' });
    });

    it('on the default, a model switch takes the new model\'s default; a chosen effort is kept if offered', async () => {
      useServer({ 'model/list': () => ({ result: { data: [...catalog, model('gpt-lo', ['low', 'medium'], { defaultReasoningEffort: 'low' })], nextCursor: null } }) });
      const { session, take } = await startSession();
      await take(4);
      await session.setModel('gpt-lo');
      expect((await take(2))[0]).toEqual({ type: 'model_changed', data: { modelId: 'gpt-lo', effort: 'low', effortIsDefault: true } });
      await session.setModel('gpt-5', 'high');
      await take(2);
      await session.setModel('gpt-5-codex');
      expect((await take(2))[0]).toEqual({ type: 'model_changed', data: { modelId: 'gpt-5-codex', effort: 'high' } });
    });

    it('refuses Default without the catalog, since the model\'s default is unknown', async () => {
      useServer({ 'model/list': () => ({ error: { code: -32601, message: 'unknown method' } }) });
      const { session, take } = await startSession();
      await skipStart(take);
      await expect(session.setModel('gpt-5', null)).rejects.toThrow(/default effort/);
    });

    it('asks for model/list with a short timeout', async () => {
      useServer({ 'model/list': () => ({ result: { data: catalog, nextCursor: null } }) });
      const request = vi.spyOn(CodexAppServerClient.prototype, 'request');
      try {
        await startSession();
        expect(request).toHaveBeenCalledWith('model/list', {}, { timeoutMs: 5_000 });
      } finally {
        request.mockRestore();
      }
    });

    it('starts without menus when model/list fails', async () => {
      useServer({ 'model/list': () => ({ error: { code: -32601, message: 'unknown method' } }) });
      const { session, take } = await startSession();
      await skipStart(take);
      await session.setModel('gpt-5', 'low');
      expect(await take(1)).toEqual([{ type: 'model_changed', data: { modelId: 'gpt-5', effort: 'low' } }]);
    });
  });

  it('keeps pending overrides when turn/start fails', async () => {
    let fail = true;
    useServer({ 'turn/start': () => (fail ? { error: { code: -1, message: 'busy' } } : { result: fx.turnStartResult }) });
    const { session } = await startSession();
    await session.setModel('gpt-5');

    await expect(session.send([{ type: 'text', text: 'x' }], 'prompt')).rejects.toThrow('busy');
    fail = false;
    await session.send([{ type: 'text', text: 'x' }], 'prompt');

    expect(server.requests('turn/start')[1].params).toMatchObject({ model: 'gpt-5' });
  });

  // ── Permissions ──────────────────────────────────────────────────────────

  it('round-trips a command approval', async () => {
    const { session, take } = await startSession();
    await skipStart(take);

    server.send(fx.commandApprovalRequest);
    const [request] = await take(1);
    expect(request).toMatchObject({ type: 'permission_request', data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/) } });

    const requestId = requestIdOf(request);
    await session.respondPermission(requestId, 'execpolicy');

    expect(server.received[server.received.length - 1]).toEqual({
      id: 0,
      result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'install'] } } },
    });
    expect(await take(1)).toEqual([
      { type: 'permission_resolved', data: { requestId, optionId: 'execpolicy', decision: 'allow', by: 'user' } },
    ]);
    await expect(session.respondPermission(requestId, 'accept')).rejects.toThrow(`No open Codex permission request ${requestId}`);
  });

  it('round-trips a file-change approval', async () => {
    const { session, take } = await startSession();
    await skipStart(take);

    server.send(fx.fileChangeApprovalRequest);
    const [request] = await take(1);
    await session.respondPermission(requestIdOf(request), 'decline');

    expect(server.received[server.received.length - 1]).toEqual({ id: 1, result: { decision: 'decline' } });
  });

  it('declines server requests the contract cannot express', async () => {
    const { take } = await startSession();
    await skipStart(take);

    server.send({
      method: 'item/tool/call',
      id: 7,
      params: { threadId: fx.THREAD_ID, turnId: fx.TURN_ID, callId: 'c', namespace: null, tool: 't', arguments: {} },
    });

    expect(server.received[server.received.length - 1]).toMatchObject({ id: 7, error: { code: -32601 } });
    expect(await take(1)).toEqual([
      { type: 'protocol_unknown', data: { driver: 'codex_app_server', kind: 'request', name: 'item/tool/call' } },
    ]);
  });

  it('surfaces unknown notifications as protocol_unknown', async () => {
    const { take } = await startSession();
    await skipStart(take);

    server.send({ method: 'thread/brandNew', params: {} });

    expect(await take(1)).toEqual([
      { type: 'protocol_unknown', data: { driver: 'codex_app_server', kind: 'notification', name: 'thread/brandNew' } },
    ]);
  });

  it('round-trips a question', async () => {
    const { session, take } = await startSession();
    await skipStart(take);

    server.send({
      method: 'item/tool/requestUserInput',
      id: 8,
      params: {
        threadId: fx.THREAD_ID, turnId: fx.TURN_ID, itemId: 'q', isBlocking: true, autoResolutionMs: null,
        questions: [{ id: 'q1', header: '', question: 'Which?', isOther: true, isSecret: false, options: null }],
      },
    });
    const [question] = await take(1);
    expect(question).toMatchObject({ type: 'question', data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/) } });
    const requestId = requestIdOf(question);

    await session.answerQuestion(requestId, { q1: 'the app' });

    expect(server.received[server.received.length - 1]).toEqual({ id: 8, result: { answers: { q1: { answers: ['the app'] } } } });
    expect(await take(1)).toEqual([{ type: 'question_resolved', data: { requestId, answers: { q1: 'the app' } } }]);
    await expect(session.answerQuestion(requestId, {})).rejects.toThrow(`No open Codex question ${requestId}`);
  });

  // ── Ending ───────────────────────────────────────────────────────────────

  it('keeps known prompts registered while close waits for the process exit', async () => {
    const prompt = 'PRIVATE-CODEX-CLOSING-1919';
    const session = await new CodexChatDriver().start({ ...baseOpts, systemPrompt: prompt });
    server.proc.kill.mockImplementation(() => {});
    const closing = session.close();
    expect(redactActiveRunText(prompt)).not.toContain(prompt);
    server.exit(0);
    await closing;
    expect(redactActiveRunText(prompt)).toBe(prompt);
  });

  it.skipIf(process.platform === 'win32')('close forces an app-server that ignores SIGTERM (#4412)', async () => {
    const { session, take, rest } = await startSession();
    await skipStart(take);
    server.proc.kill.mockImplementation((signal?: string) => { if (signal === 'SIGKILL') server.exit(137); });
    vi.useFakeTimers();
    try {
      let done = false;
      void session.close().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(3_000);

      expect(server.proc.kill).toHaveBeenLastCalledWith('SIGKILL');
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(await rest()).toEqual([{ type: 'session_ended', data: { reason: 'stopped', exitCode: 137 } }]);
  });

  it('close stops the process and ends the stream as stopped', async () => {
    const { session, take, rest } = await startSession();
    await skipStart(take);

    await session.close();

    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(await rest()).toEqual([{ type: 'session_ended', data: { reason: 'stopped' } }]);
    await session.close(); // idempotent
    expect(server.proc.kill).toHaveBeenCalledTimes(1);
  });

  it('a crash ends the stream with the exit code', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);

    server.exit(1);

    expect(await rest()).toEqual([{ type: 'session_ended', data: { reason: 'error', exitCode: 1 } }]);
  });

  it('a crash mid-turn reports process_exited and ends the turn before the session', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]); // turn/started
    expect(await take(1)).toMatchObject([{ type: 'turn_started' }]);

    server.exit(1);

    expect(await rest()).toEqual([
      { type: 'error', data: { code: 'process_exited', message: 'Codex app-server exited with code 1 during a turn', fatal: true } },
      { type: 'turn_ended', data: { stopReason: 'error' } },
      { type: 'session_ended', data: { reason: 'error', exitCode: 1 } },
    ]);
  });

  it('close mid-turn ends the turn as cancelled, with no error', async () => {
    const { session, take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]);
    await take(1);

    await session.close();

    expect(await rest()).toEqual([
      { type: 'turn_ended', data: { stopReason: 'cancelled' } },
      { type: 'session_ended', data: { reason: 'stopped' } },
    ]);
  });

  it('a crash cancels open approvals so no card outlives the process', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]);
    server.send(fx.commandApprovalRequest);
    const opened = await take(2);
    const permission = opened.find((event) => event.type === 'permission_request');
    const requestId = permission?.type === 'permission_request' ? permission.data.requestId : undefined;
    expect(requestId).toBeDefined();

    server.exit(1);

    const events = await rest();
    expect(events.map((e) => e.type)).toEqual(['error', 'turn_ended', 'permission_resolved', 'session_ended']);
    expect(events[2]).toEqual({ type: 'permission_resolved', data: { requestId, decision: 'cancelled', by: 'agent' } });
  });

  it('a crash after interrupt() ends the turn as cancelled, with no error', async () => {
    useServer({ 'turn/interrupt': () => ({ result: {} }) });
    const { session, take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]);
    await take(1);

    await session.interrupt();
    server.exit(1); // dies before turn/completed confirms the interrupt

    expect(await rest()).toEqual([
      { type: 'turn_ended', data: { stopReason: 'cancelled' } },
      { type: 'session_ended', data: { reason: 'error', exitCode: 1 } },
    ]);
  });

  it('a failed interrupt leaves a later crash reported as an error', async () => {
    useServer({ 'turn/interrupt': () => ({ error: { code: -32600, message: 'no such turn' } }) });
    const { session, take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]);
    await take(1);

    await expect(session.interrupt()).rejects.toThrow('no such turn');
    server.exit(1);

    expect((await rest()).map((e) => e.type === 'turn_ended' ? `turn_ended:${e.data.stopReason}` : e.type))
      .toEqual(['error', 'turn_ended:error', 'session_ended']);
  });

  it('a signal kill mid-turn names the signal', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]);
    await take(1);

    server.proc.emit('exit', null, 'SIGKILL');

    expect(await rest()).toEqual([
      { type: 'error', data: { code: 'process_exited', message: 'Codex app-server exited on SIGKILL during a turn', fatal: true } },
      { type: 'turn_ended', data: { stopReason: 'error' } },
      { type: 'session_ended', data: { reason: 'error', message: 'Codex app-server exited on SIGKILL' } },
    ]);
  });

  it('a crash cancels an open question', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]);
    server.send({
      method: 'item/tool/requestUserInput',
      id: 8,
      params: {
        threadId: fx.THREAD_ID, turnId: fx.TURN_ID, itemId: 'q', isBlocking: true, autoResolutionMs: null,
        questions: [{ id: 'q1', header: '', question: 'Which?', isOther: true, isSecret: false, options: null }],
      },
    });
    const opened = await take(2);
    const question = opened.find((event) => event.type === 'question');
    const requestId = question?.type === 'question' ? question.data.requestId : undefined;
    expect(requestId).toBeDefined();

    server.exit(1);

    const events = await rest();
    expect(events.map((e) => e.type)).toEqual(['error', 'turn_ended', 'question_resolved', 'session_ended']);
    expect(events[2]).toEqual({ type: 'question_resolved', data: { requestId, answers: {}, cancelled: true } });
  });

  it('a crash after the turn finished adds no turn_ended', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);
    server.send(fx.completedTurnNotifications[1]); // turn/started
    server.send(fx.interruptedTurnCompleted); // turn/completed for the same turn
    await take(2);

    server.exit(1);

    expect(await rest()).toEqual([{ type: 'session_ended', data: { reason: 'error', exitCode: 1 } }]);
  });

  it('subagent turns do not count as the chat turn running', async () => {
    const { take, rest } = await startSession();
    await skipStart(take);
    server.send({ method: 'turn/started', params: { threadId: 'subagent-thread', turn: { ...fx.turnStartResult.turn, id: 'sub-turn' } } });

    server.exit(1);

    expect(await rest()).toEqual([{ type: 'session_ended', data: { reason: 'error', exitCode: 1 } }]);
  });

  it('stamps provider-correlated turnId on main-thread turn and prompt events while leaving subagent and untagged prompts without parent turnId (#5261)', async () => {
    const { take } = await startSession();
    await skipStart(take);

    server.send(fx.completedTurnNotifications[1]); // turn/started with id: fx.TURN_ID
    server.send(fx.commandApprovalRequest); // main-thread request with turnId: fx.TURN_ID
    server.send({
      method: 'item/tool/requestUserInput',
      id: 41,
      params: {
        threadId: fx.THREAD_ID, turnId: fx.TURN_ID, itemId: 'q-main', isBlocking: true, autoResolutionMs: null,
        questions: [{ id: 'q1', header: '', question: 'Main Q?', isOther: true, isSecret: false, options: null }],
      },
    });
    // Subagent request on another thread must NOT carry parent turnId.
    server.send({
      ...fx.commandApprovalRequest,
      id: 42,
      params: { ...fx.commandApprovalRequest.params, threadId: 'subagent-thread', turnId: 'sub-turn' },
    });
    // Out-of-turn main-thread request without turnId omits turnId.
    server.send({
      ...fx.commandApprovalRequest,
      id: 43,
      params: { ...fx.commandApprovalRequest.params, turnId: '' },
    });
    server.send(fx.interruptedTurnCompleted); // turn/completed with id: fx.TURN_ID

    const events = await take(6);
    expect(events[0]).toMatchObject({ type: 'turn_started', turnId: fx.TURN_ID });
    expect(events[1]).toMatchObject({ type: 'permission_request', turnId: fx.TURN_ID, data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/) } });
    expect(events[2]).toMatchObject({ type: 'question', turnId: fx.TURN_ID, data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/) } });
    expect(events[3]).toMatchObject({ type: 'permission_request', data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/), subagentId: 'subagent-thread' } });
    expect(events[3].turnId).toBeUndefined();
    expect(events[4]).toMatchObject({ type: 'permission_request', data: { requestId: expect.stringMatching(/^codex-[a-f0-9-]+-[1-9][0-9]*$/) } });
    expect(events[4].turnId).toBeUndefined();
    expect(events[5]).toMatchObject({ type: 'turn_ended', turnId: fx.TURN_ID, data: { stopReason: 'cancelled' } });
  });

  // ── Probe ────────────────────────────────────────────────────────────────

  it('probe completes the handshake only and reports the CLI version', async () => {
    const probe = await new CodexChatDriver().probe('codex');

    expect(probe).toEqual({ handshakeOk: true, cliVersion: CODEX_APP_SERVER_SCHEMA_VERSION, capabilities: CODEX_CHAT_CAPABILITIES });
    expect(server.received.map((m) => m.method)).toEqual(['initialize', 'initialized']);
    expect(server.proc.kill).toHaveBeenCalled();
  });

  it('probe reports a failed handshake', async () => {
    useServer({ initialize: () => ({ error: { code: -32603, message: 'boom' } }) });

    const probe = await new CodexChatDriver().probe('codex');

    expect(probe).toMatchObject({ handshakeOk: false, capabilities: MINIMAL_CHAT_CAPABILITIES, errorCode: 'protocol_error' });
    expect(probe.error).toContain('boom');
  });

  it.each([
    [127, 'env: node: No such file or directory', 'spawn_failed', 'Node.js was not found on the Codex launch PATH'],
    [127, 'some other command was not found', 'process_exited', 'Process exited with code 127'],
    [1, 'invalid configuration', 'process_exited', 'Process exited with code 1'],
  ])('classifies exit %s (%s) without exposing stderr in the fallback', async (code, stderr, errorCode, message) => {
    useServer({ initialize: () => {
      server.proc.stderr.emit('data', stderr);
      server.exit(code);
      return { result: {} };
    } });
    const probe = await new CodexChatDriver().probe('codex');
    expect(probe).toMatchObject({ handshakeOk: false, errorCode });
    expect(probe.error).toContain(message);
    expect(probe.error).not.toContain(stderr);
  });

  describe('on Windows', () => {
    const originalPlatform = process.platform;
    beforeEach(() => Object.defineProperty(process, 'platform', { value: 'win32' }));
    afterEach(() => Object.defineProperty(process, 'platform', { value: originalPlatform }));

    it.each([
      [9009, "'node' is not recognized as an internal or external command,\r\noperable program or batch file.", 'spawn_failed', 'Node.js was not found on the Codex launch PATH'],
      [1, "'node' is not recognized as an internal or external command,", 'spawn_failed', 'Node.js was not found on the Codex launch PATH'],
      // A localized cmd.exe still exits 9009.
      [9009, "Der Befehl 'node' ist entweder falsch geschrieben oder konnte nicht gefunden werden.", 'spawn_failed', 'Node.js was not found on the Codex launch PATH'],
      [1, 'invalid configuration', 'process_exited', 'Process exited with code 1'],
      [9009, "'codex.cmd' is not recognized as an internal or external command,", 'process_exited', 'Process exited with code 9009'],
      // A POSIX-style launcher (Git Bash, MSYS) still gets the hint on Windows.
      [127, 'env: node: No such file or directory', 'spawn_failed', 'Node.js was not found on the Codex launch PATH'],
    ])('classifies the npm shim exit %s (%s)', async (code, stderr, errorCode, message) => {
      useServer({ initialize: () => {
        server.proc.stderr.emit('data', stderr);
        server.exit(code);
        return { result: {} };
      } });
      const probe = await new CodexChatDriver().probe('codex');
      expect(probe).toMatchObject({ handshakeOk: false, errorCode });
      expect(probe.error).toContain(message);
    });
  });

  it('classifies a missing executable as a spawn failure', async () => {
    mockSpawn.mockImplementation(() => { throw Object.assign(new Error('missing binary'), { code: 'ENOENT' }); });
    expect(await new CodexChatDriver().probe('codex')).toMatchObject({ handshakeOk: false, errorCode: 'spawn_failed' });
  });

  it('classifies a handshake timeout', async () => {
    vi.useFakeTimers();
    server.proc.stdin.write.mockImplementation(() => true);
    try {
      const result = new CodexChatDriver().probe('codex');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toMatchObject({ handshakeOk: false, errorCode: 'rpc_timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('Codex pre-write and narrow RPC NonAdmission contract (#5187)', () => {
    const expectNonAdmission = async (p: Promise<unknown>, attemptId: string, expected: Record<string, unknown>) => {
      const err = await p.catch((e) => e);
      expect(isChatNonAdmissionError(err, attemptId)).toBe(true);
      expect(err).toMatchObject({ attemptId, ...expected });
    };

    it('classifies Stage 1 pre-write refusals (invalid/busy command, beforeInput after validation, dead/unwritable stdin) as attempt-bound ChatNonAdmissionError without firing onHandoffEntered', async () => {
      const { session } = await startSession();
      const handoff = vi.fn();
      const beforeInput = vi.fn();

      // Invalid slash command fails BEFORE beforeInput and BEFORE handoff.
      await expectNonAdmission(
        session.sendWithReceipt!([{ type: 'text', text: '/compact extra' }], 'prompt', beforeInput, { attemptId: 'cdx-cmd', onHandoffEntered: handoff }),
        'cdx-cmd',
        { stage: 'before_write', code: 'invalid_command' },
      );
      expect(beforeInput).not.toHaveBeenCalled();
      expect(handoff).not.toHaveBeenCalled();

      // Busy slash command fails before handoff.
      server.send(fx.completedTurnNotifications[1]); // turn/started
      await expectNonAdmission(
        session.sendWithReceipt!([{ type: 'text', text: '/compact' }], 'prompt', beforeInput, { attemptId: 'cdx-busy', onHandoffEntered: handoff }),
        'cdx-busy',
        { stage: 'before_write', code: 'command_busy' },
      );
      expect(beforeInput).not.toHaveBeenCalled();
      expect(handoff).not.toHaveBeenCalled();
      server.send(fx.interruptedTurnCompleted);

      // beforeInput throw fails before write.
      await expectNonAdmission(
        session.sendWithReceipt!([{ type: 'text', text: 'fenced' }], 'prompt', () => { throw new Error('authority retired'); }, { attemptId: 'cdx-fence', onHandoffEntered: handoff }),
        'cdx-fence',
        { stage: 'before_write', code: 'before_input_refused' },
      );
      expect(handoff).not.toHaveBeenCalled();

      // Unwritable stdin fails before write.
      server.proc.stdin.writable = false;
      await expectNonAdmission(
        session.sendWithReceipt!([{ type: 'text', text: 'closed pipe' }], 'prompt', undefined, { attemptId: 'cdx-stdin', onHandoffEntered: handoff }),
        'cdx-stdin',
        { stage: 'before_write', code: 'transport_not_writable' },
      );
      expect(handoff).not.toHaveBeenCalled();
    });

    it.each([
      [-32700, 'rpc_parse_error'],
      [-32600, 'rpc_invalid_request'],
      [-32601, 'rpc_method_not_found'],
      [-32602, 'rpc_invalid_params'],
    ] as const)('classifies RequestId-matched JSON-RPC %i on turn/start as rpc_pre_admission (%s)', async (rpcCode, expectedCode) => {
      useServer({ 'turn/start': () => ({ error: { code: rpcCode, message: 'rejected' } }) });
      const { session } = await startSession();
      const handoff = vi.fn();

      await expectNonAdmission(
        session.sendWithReceipt!([{ type: 'text', text: 'bad' }], 'prompt', undefined, { attemptId: `cdx-${rpcCode}`, onHandoffEntered: handoff }),
        `cdx-${rpcCode}`,
        { stage: 'rpc_pre_admission', code: expectedCode, rpcCode },
      );
      expect(handoff).toHaveBeenCalledTimes(1);
    });

    it('classifies stale expectedTurnId on turn/steer as rpc_pre_admission when a turn stays active', async () => {
      useServer({ 'turn/steer': () => ({ error: { code: -32000, message: 'expectedTurnId mismatch' } }) });
      const { session } = await startSession();
      server.send(fx.completedTurnNotifications[1]); // turn/started
      const handoff = vi.fn();

      await expectNonAdmission(
        session.sendWithReceipt!([{ type: 'text', text: 'steer' }], 'steer', undefined, { attemptId: 'cdx-stale', onHandoffEntered: handoff }),
        'cdx-stale',
        { stage: 'rpc_pre_admission', code: 'stale_expected_turn' },
      );
      expect(handoff).toHaveBeenCalledTimes(1);
      expect(server.requests('turn/start')).toHaveLength(0);
    });

    it.each([
      [-32603, 'internal error'],
      [-32603, 'expectedTurnId mismatch inside internal failure'],
      [-1, 'custom server error'],
      [-32000, 'server busy'],
    ] as const)('keeps RPC %i (%s) ambiguous and never falls through from turn/steer to turn/start', async (rpcCode, message) => {
      useServer({
        'turn/start': () => ({ error: { code: rpcCode, message } }),
        'turn/steer': () => {
          server.send(fx.interruptedTurnCompleted);
          return { error: { code: rpcCode, message } };
        },
      });
      const { session } = await startSession();
      const handoff = vi.fn();

      const startErr = await session.sendWithReceipt!([{ type: 'text', text: 'start' }], 'prompt', undefined, { attemptId: 'cdx-amb-start', onHandoffEntered: handoff }).catch((e) => e);
      expect(handoff).toHaveBeenCalledTimes(1);
      expect(isChatNonAdmissionError(startErr)).toBe(false);

      server.send(fx.completedTurnNotifications[1]); // turn/started
      const steerErr = await session.sendWithReceipt!([{ type: 'text', text: 'steer' }], 'steer', undefined, { attemptId: 'cdx-amb-steer', onHandoffEntered: handoff }).catch((e) => e);
      expect(isChatNonAdmissionError(steerErr)).toBe(false);
      // Must NOT replay the ambiguous steer as a second turn/start even though the turn ended.
      expect(server.requests('turn/start')).toHaveLength(1);
    });

    it('keeps post-write process exit ambiguous (not ChatNonAdmissionError)', async () => {
      useServer({ 'turn/start': () => null });
      const { session } = await startSession();
      const handoff = vi.fn();
      const pending = session.sendWithReceipt!([{ type: 'text', text: 'in flight' }], 'prompt', undefined, { attemptId: 'cdx-exit', onHandoffEntered: handoff });
      expect(handoff).toHaveBeenCalledTimes(1);
      server.exit(1);
      const err = await pending.catch((e) => e);
      expect(isChatNonAdmissionError(err)).toBe(false);
    });
  });
});

describe('codex driver helpers', () => {
  it.each([
    ['plan', 'on-request', 'read-only'],
    ['ask', 'untrusted', 'workspace-write'],
    ['auto_edit', 'on-request', 'workspace-write'],
    ['auto', 'never', 'workspace-write'],
    ['full_access', 'never', 'danger-full-access'],
  ] as const)('level %s → %s / %s', (level, approvalPolicy, sandbox) => {
    expect(codexLevelSettings(level)).toEqual({ approvalPolicy, sandbox });
  });

  it('supports every approval × sandbox pair at every level without coupling', () => {
    for (const level of ['plan', 'ask', 'auto_edit', 'auto', 'full_access'] as const) {
      for (const approvalPolicy of ['untrusted', 'on-request', 'never'] as const) {
        for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
          expect(codexLevelSettings(level, { approvalPolicy, sandbox })).toEqual({ approvalPolicy, sandbox });
        }
      }
    }
  });

  it('parseCodexSlashCommand recognises only whole known commands', () => {
    const t = (text: string) => parseCodexSlashCommand([{ type: 'text', text }]);
    expect(t('/compact')).toEqual({ name: 'compact' });
    expect(t('  /review  ')).toEqual({ name: 'review', target: { type: 'uncommittedChanges' } });
    expect(t('/reviewer')).toBeUndefined();
    expect(t('please /review')).toBeUndefined();
    // Malformed arguments to a known command are errors, not instructions.
    expect(t('/compact now')).toEqual({ name: 'invalid', error: '/compact takes no arguments' });
    expect(t('/review branch')).toEqual({ name: 'invalid', error: 'Usage: /review branch <name>' });
    expect(t('/review branch a b')).toEqual({ name: 'invalid', error: 'Usage: /review branch <name>' });
    expect(t('/review branch -c')).toEqual({ name: 'invalid', error: 'Usage: /review branch <name>' });
    expect(t('/review commit not-a-sha')).toEqual({ name: 'invalid', error: 'Usage: /review commit <sha>' });
    expect(t('/review commit')).toEqual({ name: 'invalid', error: 'Usage: /review commit <sha>' });
    expect(t('/review the branch handling')).toEqual({ name: 'review', target: { type: 'custom', instructions: 'the branch handling' } });
    expect(parseCodexSlashCommand([{ type: 'text', text: '/review' }, { type: 'file', path: 'a.ts' }])).toBeUndefined();
  });

  it('appServerArgs keeps config overrides and feature toggles only', () => {
    expect(appServerArgs(['--config', 'a=1', '-c=b=2', '--disable', 'x', 'prompt text', '-c'])).toEqual({
      args: ['--config', 'a=1', '-c=b=2', '--disable', 'x'],
      dropped: ['prompt text', '-c'],
    });
  });

  it('reuses the thread sandbox only when its type matches the level', () => {
    const readOnly = { type: 'readOnly' as const, networkAccess: true };
    expect(codexSandboxPolicy('read-only', 'repo', readOnly)).toBe(readOnly);
    expect(codexSandboxPolicy('workspace-write', 'repo', readOnly)).toMatchObject({ type: 'workspaceWrite', writableRoots: ['repo'] });
    expect(codexSandboxPolicy('danger-full-access', 'repo', readOnly)).toEqual({ type: 'dangerFullAccess' });
  });

  it('builds sandbox policies scoped to the cwd', () => {
    expect(codexSandboxPolicy('workspace-write', 'repo')).toEqual({
      type: 'workspaceWrite', writableRoots: ['repo'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    });
    expect(codexSandboxPolicy('read-only', 'repo')).toEqual({ type: 'readOnly', networkAccess: false });
  });

  it('parses the CLI version from the user agent', () => {
    expect(parseCodexVersion('codex_cli_rs/0.153.4 (Mac OS 15.5; arm64) vscode/1')).toBe('0.153.4');
    expect(parseCodexVersion('codex_cli_rs/0.164.0-alpha.2 (x)')).toBe('0.164.0-alpha.2');
    expect(parseCodexVersion(undefined)).toBeUndefined();
  });

  it('capabilities extend the minimal baseline', () => {
    expect(CODEX_CHAT_CAPABILITIES).toEqual({
      ...MINIMAL_CHAT_CAPABILITIES,
      steer: true,
      interrupt: true,
      resume: 'native',
      subagents: 'ids_only',
      usage: 'tokens',
      limits: true,
      images: true,
      modelSwitch: 'per_turn',
      effortSwitch: 'per_turn',
      effortDefault: true,
      liveLevels: ['plan', 'ask', 'auto_edit', 'auto', 'full_access'],
      login: 'terminal',
      systemPrompt: true,
      slashCommands: true,
    });
  });
});
