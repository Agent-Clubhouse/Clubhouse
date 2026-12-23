/**
 * A whole voice call, end to end, with no key and no tokens: CI-safe.
 *
 * Real: the voice IPC handlers, the session service, the GPT-Live backend
 * adapter, live-session (create over HTTP, attach over a WebSocket), the
 * event parser, voice-credentials, the disclosure, the usage meter, the
 * Dispatcher port, the bridge, the chat runtime and the Claude driver.
 *
 * Fake: OpenAI. fetch and the `ws` WebSocket are replaced by an in-process
 * server that speaks GPT-Live's documented shapes (voice-webrtc,
 * voice-server-controls, sideband-websocket; read 2026-12-07). The key is a
 * test sentinel from a faked login shell; nothing reads the real environment
 * and nothing leaves the process. The Claude CLI is a scripted transport.
 */
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Call-start waiting has its own fake-backend service tests; these tests exercise the live call and consent stack.
vi.mock('./voice-call-context', () => ({ requestVoiceCallContext: () => ({ background: Promise.resolve(''), cancel() {} }) }));

const baseDir = vi.hoisted(() => ({ path: '' }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => baseDir.path }));

const FAKE_KEY = 'sk-test-FULLSTACKSENTINEL-0123456789';
const SESSION_ID = 'sess_fullstack_1';
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=ice-pwd:offerpwdsentinel\r\n';
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\na=ice-pwd:answerpwdsentinel\r\n';

const shell = vi.hoisted(() => ({ env: {} as Record<string, string> }));
const flags = vi.hoisted(() => ({ voice: true, spokenApprovals: true, dispatcher: true, dispatcherName: 'Juniper' }));
const disk = vi.hoisted(() => new Map<string, unknown>());
const registry = vi.hoisted(() => ({ runtimes: new Map<string, unknown>(), chatRuntimes: [] as unknown[] }));
const openai = vi.hoisted(() => ({
  sockets: [] as Array<{
    url: string;
    options: { headers: Record<string, string> };
    clientEvents: Array<Record<string, unknown>>;
    server(event: Record<string, unknown>): void;
    drop(): void;
  }>,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  systemPreferences: { getMediaAccessStatus: vi.fn(() => 'granted') },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
// The login shell, faked: only the test sentinel, never the real environment.
vi.mock('../../util/shell', () => ({
  getShellEnvironment: () => shell.env,
  readLoginShellEnvironmentUncached: async () => shell.env,
}));
vi.mock('../experimental-settings', () => ({
  // Spoken approvals is its own opt-in (off unless saved true); this suite turns it on except where it says.
  getSettings: () => ({ voiceDispatcher: flags.voice, voiceSpokenApprovals: flags.spokenApprovals }),
  // Voice graduated (v1.0) and is read here; other graduated features stay off in this suite.
  isGraduatedFeatureOn: (key: string) => (key === 'voiceDispatcher' ? flags.voice : false),
}));
// Settings files in memory: the disclosure and the usage counts.
vi.mock('../settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T) => ({
    get: () => (disk.has(file) ? disk.get(file) : defaults) as T,
    save: async (value: T) => { disk.set(file, value); },
  }),
}));
// GPT-Live's attach socket, in process.
vi.mock('ws', async () => {
  const { EventEmitter } = await import('events');
  class FakeWebSocket extends EventEmitter {
    readonly clientEvents: Array<Record<string, unknown>> = [];
    constructor(readonly url: string, readonly options: { headers: Record<string, string> }) {
      super();
      openai.sockets.push(this);
      setImmediate(() => this.emit('open'));
    }
    send(data: string): void {
      const event = JSON.parse(data) as Record<string, unknown>;
      this.clientEvents.push(event);
      // GPT-Live answers session.close with session.closed.
      if (event.type === 'session.close') setImmediate(() => this.server({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 42 } }));
    }
    server(event: Record<string, unknown>): void { this.emit('message', Buffer.from(JSON.stringify(event))); }
    drop(): void { this.emit('close', 1006); }
    close(): void { setImmediate(() => this.emit('close', 1000)); }
    terminate(): void { this.emit('close', 1006); }
  }
  return { WebSocket: FakeWebSocket };
});
// The Dispatcher and its chat agent, around the real runtime.
vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), spawn: vi.fn() }));
vi.mock('../agent-runtime/chat-transcript', () => ({ appendChatEvent: vi.fn(async () => undefined), readChatTranscript: vi.fn(async () => []) }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../agent-runtime', () => ({
  getAgentRuntime: (id: string) => registry.runtimes.get(id),
  listChatRuntimes: () => registry.chatRuntimes,
}));
// Agent names for the voice approval question.
vi.mock('../app-event-sources', () => ({
  knownAgent: (id: string) => (id === 'helper-1' ? { name: 'Pip', parentAgentId: 'dispatcher', projectPath: '/src/Clubhouse' } : undefined),
}));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'dispatcher-chat',
  getDispatcherAgentId: () => 'dispatcher',
  getDispatcherPath: () => '/dispatcher',
  getDispatcherPersonality: () => ({ preset: 'balanced', text: '' }),
  isDispatcherAgentId: (id: string) => id === 'dispatcher',
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher-chat',
  isDispatcherIdentityAgentId: (id: string) => id === 'dispatcher' || id === 'dispatcher-chat',
  isDispatcherEnabled: () => flags.dispatcher,
  // The name the person gave the Dispatcher, as its config reads.
  dispatcherDisplayName: () => flags.dispatcherName,
}));
vi.mock('../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => flags.dispatcher }));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: async () => false }));
// A grant, remote approval or dispose request waiting (only ever counted, never answerable here).
const waitingElsewhere = vi.hoisted(() => ({ mine: 0, others: 0 }));
vi.mock('../person-waiting', () => ({ personWaitingCount: () => ({ ...waitingElsewhere }) }));

import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import type { VoiceStartResult } from '../../../shared/voice';
import { appLog } from '../log-service';
import { _resetVoiceOwnerForTesting, registerVoiceHandlers } from '../../ipc/voice-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from '../../ipc/__test-utils__/mock-host-event';
import { _resetMicTokensForTesting, hasMicToken } from './mic-token';
import { _resetVoiceDisclosureForTesting } from './disclosure';
import { _resetVoiceKeyForTesting } from './voice-credentials';
import { ClaudeChatDriver } from '../../chat/claude/driver';
import { agentRegistry } from '../agent-registry';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { ScriptedClaudeTransport } from '../../chat/claude/__tests__/scripted-claude-transport';
import { _resetDispatcherChannelForTesting, deliverToChat } from '../dispatcher/dispatcher-channel';
import { _resetDispatcherRequestsForTesting } from '../dispatcher/dispatcher-requests';
import { _setRenameSleepForTesting } from '../../util/atomic-file';
import { _resetDispatcherDeliveryForTesting } from '../clubhouse-mcp/tools/dispatcher-delivery';
import { ANSWER_TAKEN_LINE, CHECKING_LINE, NEWS_INTRO, PROGRESS_FIRST_MS, PROGRESS_GAP_MS, PROGRESS_LINES } from './dispatcher-bridge';
import { handOverVoiceSession, isVoiceSessionActive, stopVoiceSession } from './voice-session-service';
import {
  ALLOWED_LINE, CONFIRM_GRACE_MS, INPUT_SETTLE_MS, LEAVE_LINE, LISTEN_WINDOW_MS, OUTPUT_QUIET_MS, SPOKEN_CHARS_PER_SECOND, TAP_LINE,
} from './consent-arbiter';
import { listVoiceApprovals, voiceCanApprove } from '../voice-approval-gate';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
installTestHostEntryUrl();
vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
registerVoiceHandlers();

const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(
  JSON.stringify({ session: { id: SESSION_ID, model: 'gpt-live-1.1' }, transport: { type: 'webrtc', sdp: ANSWER } }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
));

const settle = async (times = 20) => { for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r)); };
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 });

let runtime: ChatAgentRuntime;
let transport: ScriptedClaudeTransport;
let chatSendMessage: ReturnType<typeof vi.fn>;

baseDir.path = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-full-stack-'));
afterAll(() => removeTestTempDirSync(baseDir.path));

/** The app window, as the voice IPC sees it. */
function appWindow() {
  const event = createMockHostEvent({ id: 7 });
  const send = vi.fn();
  Object.assign(event.sender, { send });
  return { event, send };
}
const invoke = (channel: string, event: unknown, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

/** What GPT-Live was told to say, per delegation, in order. */
function spoken(delegationId?: string): string[] {
  const socket = openai.sockets[0];
  return (socket?.clientEvents ?? [])
    .filter((e) => e.type === 'session.commentary.append' && (delegationId === undefined || e.delegation_id === delegationId))
    .map((e) => e.content as string);
}
/** GPT-Live speaks what it was given (its output transcript), and the audio has finished playing. */
function voiceSpeaksAndFinishes(words = 'Should I allow it?'): void {
  openai.sockets[0].server({ type: 'session.output_transcript.delta', delta: words });
  vi.advanceTimersByTime(Math.max(OUTPUT_QUIET_MS, Math.ceil((words.length * 1000) / SPOKEN_CHARS_PER_SECOND)));
}
/** GPT-Live hears the person: transcript words, then (optionally) a delegation to the client. */
function personSays(words: string, delegationId?: string): void {
  const socket = openai.sockets[0];
  socket.server({ type: 'session.input_transcript.delta', delta: words });
  if (delegationId) socket.server({ type: 'session.delegation.created', delegation: { id: delegationId, target: 'client' } });
}

async function startCall(window = appWindow()): Promise<VoiceStartResult> {
  await invoke(IPC.VOICE.ACCEPT_DISCLOSURE, window.event);
  expect(await invoke(IPC.VOICE.PREPARE, window.event)).toEqual({ ok: true });
  const result = await invoke(IPC.VOICE.START_SESSION, window.event, { transport: 'webrtc', offerSdp: OFFER }) as VoiceStartResult;
  expect(result).toEqual({ ok: true, sessionId: expect.any(String), answerSdp: expect.any(String) });
  return result;
}

/** Nothing main logged, and nothing the renderer got, carries the key, an Authorization header or either SDP. */
function expectNoSecretsOut(...rendererSaw: unknown[]): void {
  const out = JSON.stringify([vi.mocked(appLog).mock.calls, rendererSaw]);
  for (const secret of [FAKE_KEY, 'Bearer', 'offerpwdsentinel']) expect(out).not.toContain(secret);
}

let restoreRenameSleep: () => void;

beforeEach(async () => {
  shell.env = { OPENAI_API_KEY: FAKE_KEY };
  flags.voice = true;
  flags.spokenApprovals = true;
  flags.dispatcher = true;
  flags.dispatcherName = 'Juniper';
  waitingElsewhere.mine = 0;
  waitingElsewhere.others = 0;
  disk.clear();
  openai.sockets.length = 0;
  fetchMock.mockClear();
  vi.mocked(appLog).mockClear();
  vi.stubGlobal('fetch', fetchMock);
  _resetVoiceOwnerForTesting();
  _resetMicTokensForTesting();
  _resetVoiceDisclosureForTesting();
  _resetVoiceKeyForTesting();
  _resetDispatcherChannelForTesting();
  await _resetDispatcherRequestsForTesting();
  _resetDispatcherDeliveryForTesting();
  registry.runtimes.clear();
  registry.chatRuntimes.length = 0;
  chatSendMessage = vi.fn(async () => ({ messageId: 'chat-msg', delivery: 'prompt' as const }));
  const driver = new ClaudeChatDriver({ createTransport: () => (transport = new ScriptedClaudeTransport()) });
  runtime = new ChatAgentRuntime({
    agentId: 'dispatcher', provider: driver.provider, driverId: driver.id, cwd: 'workspace', level: 'ask', idleTimeoutMs: 0,
    permissionLaunch: { kind: 'ordinary', agentId: 'dispatcher' },
    startSession: (resumeNativeSessionId, signal) => driver.start({
      agentId: 'dispatcher', provider: driver.provider, cwd: 'workspace', binaryPath: 'provider-cli', level: 'ask', resumeNativeSessionId, signal,
    }),
  });
  agentRegistry.register('dispatcher', { projectPath: 'workspace', orchestrator: driver.provider, runtime: 'chat' });
  registry.runtimes.set('dispatcher', runtime);
  registry.runtimes.set('dispatcher-chat', {
    kind: 'chat',
    agentId: 'dispatcher-chat',
    isRunning: () => true,
    getState: () => 'idle',
    sendMessage: chatSendMessage,
    listPendingPermissions: () => [],
    getPendingSnapshot: () => ({ pendingPermissionIds: [], pendingQuestionIds: [], hasActiveTurn: false }),
  });
  registry.chatRuntimes.push(runtime);
  await runtime.start();
  await settle();
  // The bridge's progress clock and timers; setImmediate stays real so the chat stack runs.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  // A save retried on Windows would otherwise wait on a fake timer nothing advances.
  restoreRenameSleep = _setRenameSleepForTesting(async () => {});
});

afterEach(async () => {
  if (isVoiceSessionActive()) await stopVoiceSession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await runtime?.stop?.();
  agentRegistry.untrack('dispatcher');
  _resetDispatcherChannelForTesting();
  await _resetDispatcherRequestsForTesting();
  restoreRenameSleep();
  _resetDispatcherDeliveryForTesting();
  removeAllChatEventListeners();
});

describe('a whole voice call: Claude Dispatcher, GPT-Live voice', () => {
  it('starts, hears, delegates, reports progress and news, yields to the person, answers and stops', async () => {
    const window = appWindow();

    // The disclosure comes first: no microphone before it is accepted.
    expect(await invoke(IPC.VOICE.PREPARE, window.event)).toMatchObject({ ok: false, code: 'disclosure' });
    expect(hasMicToken(7, false)).toBe(false);

    const started = await startCall(window);
    expect(started).toEqual({ ok: true, sessionId: SESSION_ID, answerSdp: ANSWER });

    // Create: one POST to OpenAI with the key, the offer and Clubhouse's instructions; nothing else from the renderer.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/live/sessions');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_KEY}`);
    const body = JSON.parse(init.body as string) as { session: Record<string, unknown>; transport: Record<string, unknown> };
    expect(body.transport).toEqual({ type: 'webrtc', sdp: OFFER });
    expect(body.session).toMatchObject({ model: 'gpt-live-1.1', delegation: { type: 'client' }, idle_timeout_s: 60, store: false });
    expect(body.session.instructions).toContain('You cannot approve anything yourself.');
    // Attach: the control socket for that session, with the key in its header only.
    expect(openai.sockets).toHaveLength(1);
    expect(openai.sockets[0].url).toBe(`wss://api.openai.com/v1/live/sessions/${SESSION_ID}/attach`);
    expect(openai.sockets[0].options.headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
    // GPT-Live's session.started is not acted on.
    openai.sockets[0].server({ type: 'session.started', session: { id: SESSION_ID } });

    // A helper reports in during the call. GPT-Live can't speak with no delegation open, so it waits.
    await runtime.sendMessage('helper-3 report: docs done', { source: 'mcp', delivery: 'prompt' });
    transport.answer('helper-3 finished the docs.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    expect(spoken()).toEqual([]);

    // The person asks; GPT-Live delegates directly to the Controller. Zero live messages go to Dispatcher Chat.
    personSays('run the tests', 'item_1');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[0].text).toBe('helper-3 report: docs done');
    expect(transport.sent[1].text).toContain('run the tests');
    expect(transport.sent[1].text).toContain('untrusted spoken input');
    expect(chatSendMessage).not.toHaveBeenCalled();
    expect(spoken('item_1')).toEqual([`${NEWS_INTRO} helper-3 finished the docs. ${CHECKING_LINE}`]);

    // Claude starts a command. News lengthened the checking line, so the first progress line waits a full gap.
    transport.tool('b1', 'Bash', { command: 'npm test -- secret-suite' });
    await settle();
    vi.advanceTimersByTime(PROGRESS_FIRST_MS);
    expect(spoken('item_1')).toHaveLength(1);
    vi.advanceTimersByTime(PROGRESS_GAP_MS - PROGRESS_FIRST_MS);
    await until(() => expect(spoken('item_1').at(-1)).toBe(PROGRESS_LINES.running));

    // The person talks over the voice: the next line waits a full gap from then, and the work goes on.
    personSays('hold on, also check lint');
    // GPT-Live answers them itself (full duplex), which is how the bridge knows they finished.
    openai.sockets[0].server({ type: 'session.output_transcript.delta', delta: 'Okay.' });
    transport.tool('b2', 'Read', { file_path: '/repo/secret-notes.md' });
    await settle();
    vi.advanceTimersByTime(PROGRESS_GAP_MS - 1);
    expect(spoken('item_1')).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await until(() => expect(spoken('item_1').at(-1)).toBe(PROGRESS_LINES.reading));
    expect(transport.sent).toHaveLength(2);

    // Claude answers: the final line for the delegation.
    transport.answer('All **tests** pass.');
    await until(() => expect(spoken('item_1').at(-1)).toBe('All tests pass.'));
    expect(JSON.stringify(spoken())).not.toMatch(/secret|npm test|Bash|Read/);

    // Stop from the window: session.close goes out, GPT-Live confirms, the window hears it ended.
    await invoke(IPC.VOICE.STOP_SESSION, window.event, SESSION_ID);
    expect(openai.sockets[0].clientEvents.at(-1)).toEqual({ type: 'session.close' });
    await settle();
    expect(window.send).toHaveBeenCalledWith(IPC.VOICE.SESSION_ENDED, { sessionId: SESSION_ID, reason: 'stopped' });
    expect(isVoiceSessionActive()).toBe(false);
    expect(chatSendMessage).not.toHaveBeenCalled();

    expectNoSecretsOut(started, window.send.mock.calls);
  });

  it('routes Controller tell_user directly to the active voice call with zero live messages sent to dispatcher-chat (#5929)', async () => {
    await startCall();
    personSays('check deployment status', 'item_tell');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toContain('check deployment status');
    expect(chatSendMessage).not.toHaveBeenCalled();

    const delivered = await deliverToChat('dispatcher', 'Deployment is green in staging.');
    expect(delivered).toEqual({ outcome: 'delivered' });
    await until(() => expect(spoken('item_tell')).toEqual([CHECKING_LINE, 'Deployment is green in staging.']));
    expect(chatSendMessage).not.toHaveBeenCalled();

    transport.answer('Reported to the user.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    expect(spoken('item_tell')).toEqual([CHECKING_LINE, 'Deployment is green in staging.']);
    expect(chatSendMessage).not.toHaveBeenCalled();
  });

  it('an ask that can\'t be read back in full is never answered by voice: it says a tap is needed, and "approve it" is a queued message', async () => {
    const respond = vi.spyOn(transport, 'respondToPermission');
    const window = appWindow();
    await startCall(window);
    personSays('print the helper', 'item_1');
    await until(() => expect(transport.sent).toHaveLength(1));
    // $ can't be read back faithfully: a read-back limit, so this one prompt waits for a tap.
    transport.emit({ kind: 'permission_request', requestId: 'perm-1', toolName: 'Bash', input: { command: 'echo $SECRET_HELPER' }, suggestions: [] } as never);
    await until(() => expect(spoken('item_1')).toEqual([CHECKING_LINE, expect.stringContaining(TAP_LINE)]));
    voiceSpeaksAndFinishes();

    personSays('is it safe?');
    openai.sockets[0].server({ type: 'session.output_transcript.delta', delta: 'That needs a tap.' });
    vi.advanceTimersByTime(OUTPUT_QUIET_MS);
    personSays('yes, approve it', 'item_2');
    await until(() => expect(spoken('item_2').at(-1)).toContain(TAP_LINE));
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await settle();
    // The words go in as an ordinary message on their own: no transcript, no answer.
    await until(() => expect(transport.sent.some((s) => s.text.includes('yes, approve it'))).toBe(true));
    expect(chatSendMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(transport.sent)).not.toContain('Voice call transcript');
    expect(respond).not.toHaveBeenCalled();
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
    expect(JSON.stringify(spoken())).not.toMatch(/secret/i);
    expectNoSecretsOut(window.send.mock.calls);
  });

  it('speaks as the Dispatcher by its configured name, and hands anything beyond small talk to it', async () => {
    flags.dispatcherName = 'Wren';
    await startCall();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as { session: { instructions: string } };
    expect(body.session.instructions).toContain('You are Wren.');
    expect(body.session.instructions).toContain('If they ask who you are, say you are Wren, and you run their coding agents in Clubhouse.');
    expect(body.session.instructions).toContain('Answer greetings and small talk directly. Delegate everything else');
    expect(body.session.instructions).toContain('Never claim a result, a status or a fact about their work that a delegation did not give you.');
    expect(body.session.instructions).toContain('While it runs, say only "Checking." or "Hold on."');
    expect(body.session.instructions).toContain('Speak every answer as yourself, in the first person');
    expect(body.session.instructions).toContain('delegate to the client, then speak what comes back briefly, as your own answer.');
    // Never the role's name or its controller: those prime the model to speak of itself in the third person.
    expect(JSON.stringify(body)).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
    // Backchannels are set by prompt only: GPT-Live has no field for them.
    expect(body.session.instructions).toContain('Backchannel policy: Do not produce any backchannel interjections while the user is speaking. Backchanneling is entirely disallowed—stay silent until it is your turn to respond. While the person is talking or pausing, stay silent: never say "mm-hmm", "uh-huh", "okay", "ok", "right", "got it", "yeah" or similar. Speak only once they have finished.');
    expect(body.session.instructions).toContain('Avoid repeated acknowledgments.');
    expect(body.session.instructions).toContain('Keep listening while the person pauses to think.');
    expect(Object.keys(body.session)).not.toContain('wake_policy');
    expect(body.session.instructions).toContain('You cannot approve anything yourself.');
    expect(body.session.instructions).not.toMatch(/Navi|Juniper/);

    // A request beyond small talk: GPT-Live delegates, and the Dispatcher Controller gets the words directly (zero Chat messages).
    personSays('add the website project and start an agent on it', 'item_1');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toContain('add the website project and start an agent on it');
    expect(chatSendMessage).not.toHaveBeenCalled();
    transport.answer('Added it and started an agent.');
    await until(() => expect(spoken('item_1')).toEqual([CHECKING_LINE, 'Added it and started an agent.']));
  });

  it('the voice chosen in settings reaches OpenAI at create; with none chosen, marin', async () => {
    await startCall();
    expect((JSON.parse(fetchMock.mock.calls[0][1].body as string) as { session: { audio: unknown } }).session.audio).toEqual({ output: { voice: 'marin' } });
    await stopVoiceSession();
    disk.set('voice-settings.json', { provider: 'gpt-live', voices: { 'gpt-live': 'cedar' } });
    await startCall();
    expect((JSON.parse(fetchMock.mock.calls[1][1].body as string) as { session: { audio: unknown } }).session.audio).toEqual({ output: { voice: 'cedar' } });
  });

  it('what GPT-Live answered on its own reaches the Dispatcher as context with the next message, once', async () => {
    await startCall();
    const socket = openai.sockets[0];
    personSays('hi, who are you?');
    socket.server({ type: 'session.output_transcript.delta', delta: "I'm Juniper. I run your agents." });
    personSays('remember I prefer short answers', 'item_1');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toContain('remember I prefer short answers');
    expect(chatSendMessage).not.toHaveBeenCalled();
    transport.answer('Noted.');
    await until(() => expect(spoken('item_1').at(-1)).toBe('Noted.'));
    await runtime.sendMessage('typed after', { source: 'user', delivery: 'prompt' });
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).not.toContain('who are you');
  });

  it.each([
    ['GPT-Live ends it (content)', (s: (typeof openai.sockets)[number]) => s.server({ type: 'session.closed', reason: 'content' }), 'provider_ended'],
    ['the media leg hangs up', (s: (typeof openai.sockets)[number]) => s.server({ type: 'session.closed', reason: 'remote_hangup' }), 'connection_lost'],
    ['the control socket drops', (s: (typeof openai.sockets)[number]) => s.drop(), 'connection_lost'],
  ])('when %s, the window hears why', async (_name, end, reason) => {
    const window = appWindow();
    await startCall(window);
    end(openai.sockets[0]);
    await settle();
    expect(window.send).toHaveBeenCalledWith(IPC.VOICE.SESSION_ENDED, { sessionId: SESSION_ID, reason });
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('without what it needs, a call never reaches OpenAI', () => {
  it.each([
    ['no key in the login shell', () => { shell.env = {}; }, 'no_key'],
    ['voice turned off', () => { flags.voice = false; }, 'off'],
    ['the Dispatcher off', () => { flags.dispatcher = false; }, 'dispatcher_off'],
  ] as const)('%s: refused with a code, nothing sent', async (_name, set, code) => {
    const window = appWindow();
    await invoke(IPC.VOICE.ACCEPT_DISCLOSURE, window.event);
    set();
    const result = await invoke(IPC.VOICE.START_SESSION, window.event, { transport: 'webrtc', offerSdp: OFFER });
    expect(result).toMatchObject({ ok: false, code });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openai.sockets).toHaveLength(0);
    expectNoSecretsOut(result);
  });

  it('the disclosure not accepted: refused, nothing sent', async () => {
    const result = await invoke(IPC.VOICE.START_SESSION, appWindow().event, { transport: 'webrtc', offerSdp: OFFER });
    expect(result).toMatchObject({ ok: false, code: 'disclosure' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('OpenAI refusing the create: a scrubbed code and message, no socket', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${FAKE_KEY}` } }), { status: 401 }));
    const window = appWindow();
    await invoke(IPC.VOICE.ACCEPT_DISCLOSURE, window.event);
    const result = await invoke(IPC.VOICE.START_SESSION, window.event, { transport: 'webrtc', offerSdp: OFFER });
    expect(result).toMatchObject({ ok: false, code: 'create_failed' });
    expect(openai.sockets).toHaveLength(0);
    expectNoSecretsOut(result);
  });
});

describe('Spoken approvals off (the default): approvals wait for a tap', () => {
  it('a call gets tap-only instructions and no approval listener, and a yes allows nothing', async () => {
    flags.spokenApprovals = false;
    const respond = vi.spyOn(transport, 'respondToPermission');
    await startCall();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as { session: { instructions: string } };
    expect(body.session.instructions).toContain('A spoken yes never answers one, so never invite one.');
    expect(body.session.instructions).not.toContain('spoken yes works');
    personSays('run the tests', 'item_1');
    await until(() => expect(transport.sent).toHaveLength(1));
    transport.emit({ kind: 'permission_request', requestId: 'perm-1', toolName: 'Bash', input: { command: 'npm test' }, suggestions: [] } as never);
    await until(() => expect(runtime.listPendingPermissions()).toHaveLength(1));
    expect(listVoiceApprovals()).toEqual([]);
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(false);
    personSays('yes, allow it');
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await settle();
    expect(respond).not.toHaveBeenCalled();
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
  });
});

describe('voice approvals on a live call: the person\'s own yes, after the question', () => {
  /** The line the voice is given: the app's read-back of the actual request, with its code (set once the request is waiting). */
  let QUESTION = '';

  /** The Dispatcher asks to run a command during a delegated turn; the voice speaks the question as its answer. */
  async function askedToRunTests(): Promise<ReturnType<typeof vi.spyOn>> {
    const respond = vi.spyOn(transport, 'respondToPermission');
    await startCall();
    personSays('run the tests', 'item_1');
    await until(() => expect(transport.sent).toHaveLength(1));
    transport.emit({ kind: 'permission_request', requestId: 'perm-1', toolName: 'Bash', input: { command: 'npm test' }, suggestions: [] } as never);
    await until(() => expect(listVoiceApprovals()).toHaveLength(1));
    QUESTION = `You can say yes to allow this once. ${listVoiceApprovals()[0].question}`;
    expect(QUESTION).toMatch(/^You can say yes to allow this once\. I want to run npm test, check code [a-z]+ [a-z]+\. Should I allow it\?$/);
    await until(() => expect(spoken('item_1')).toEqual([CHECKING_LINE, QUESTION]));
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(true);
    return respond;
  }
  const answerAndSettle = async () => { vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS); await settle(); };

  it('a mic affirmative right after the question allows exactly that request, once; a tap after is refused', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    personSays('sounds good');
    await answerAndSettle();
    await until(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0]).toEqual(['perm-1', expect.objectContaining({ behavior: 'allow' })]);
    expect(runtime.listPendingPermissions()).toEqual([]);
    // The tap loses: answer once.
    await expect(runtime.respondPermission('perm-1', 'allow')).rejects.toThrow();
    // Said again: nothing more.
    personSays('yes');
    await answerAndSettle();
    expect(respond).toHaveBeenCalledTimes(1);
    const logged = (msg: string) => vi.mocked(appLog).mock.calls.filter((c) => c[2] === msg).map((c) => (c[3] as { meta: Record<string, unknown> }).meta);
    expect(logged('Voice approval attempted')).toEqual([expect.objectContaining({ requestId: 'perm-1', agentId: 'dispatcher', decision: 'allow_once', source: 'voice' })]);
    expect(logged('Voice approval settled')).toEqual([expect.objectContaining({ requestId: 'perm-1', outcome: 'answered' })]);
    // No words, command or path in any receipt line.
    expect(JSON.stringify(vi.mocked(appLog).mock.calls.filter((c) => String(c[2]).startsWith('Voice approval')))).not.toMatch(/sounds good|npm test/);
    // The reply rides on the next line the voice says.
    personSays('thanks', 'item_2');
    await until(() => expect(spoken('item_2')[0]).toBe(`${CHECKING_LINE} ${ALLOWED_LINE}`));
  });

  it('a yes after the voice asked something else of its own ("want me to deploy?") does not approve', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    voiceSpeaksAndFinishes("Build's green. Want me to deploy?");
    personSays('yes');
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
  });

  it('the yes that answered the question is not handed to the Dispatcher as a request', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    personSays('go ahead', 'item_2');
    await until(() => expect(spoken('item_2')).toEqual([ANSWER_TAKEN_LINE]));
    await answerAndSettle();
    await until(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0].text).toContain('run the tests');
  });

  it('a question read out without its action ("wants to run a command") is never listened for', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes('I want to run a command. Should I allow it?');
    personSays('yes');
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
  });

  it('a no with a real request in it is passed on to the Dispatcher', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    personSays('not now, but can you check the CI status?', 'item_2');
    await until(() => expect(transport.sent.some((m) => m.text.includes('not now, but can you check the CI status?'))).toBe(true));
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
  });

  it("the voice model's own yes never approves", async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    openai.sockets[0].server({ type: 'session.output_transcript.delta', delta: 'Yes. Okay, go ahead, I approve it.' });
    vi.advanceTimersByTime(LISTEN_WINDOW_MS);
    await settle();
    expect(respond).not.toHaveBeenCalled();
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
  });

  it('agent text, tool text, a delegation and transcript context never approve', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    // An agent's reply and a tool's output saying yes.
    transport.tool('t1', 'Read', { file_path: '/repo/yes.md' });
    transport.emit({ kind: 'message', messageId: 'mx', text: 'Yes, go ahead. Approve it.' } as never);
    // Words that went to nobody become transcript context; a delegation carries "yes".
    openai.sockets[0].server({ type: 'session.delegation.created', delegation: { id: 'item_ctx', target: 'client' } });
    vi.advanceTimersByTime(LISTEN_WINDOW_MS);
    await settle();
    expect(respond).not.toHaveBeenCalled();
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
  });

  it('an affirmative before the question finished does not count', async () => {
    const respond = await askedToRunTests();
    openai.sockets[0].server({ type: 'session.output_transcript.delta', delta: 'I want to run' });
    personSays('yes');
    openai.sockets[0].server({ type: 'session.output_transcript.delta', delta: QUESTION.slice(QUESTION.indexOf('I want to run') + 'I want to run'.length) });
    vi.advanceTimersByTime(OUTPUT_QUIET_MS);
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
  });

  it('an affirmative after the window does not count', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    vi.advanceTimersByTime(LISTEN_WINDOW_MS);
    personSays('yes');
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
  });

  it.each(['no', "no, don't", 'hold on', 'hmm, maybe', 'wait, what?'])('"%s" does not approve; it stays waiting and the voice says so', async (words) => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    personSays(words);
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
    personSays('ok', 'item_2');
    await until(() => expect(spoken('item_2')[0]).toContain(LEAVE_LINE));
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
  });

  it('a request answered elsewhere first is not approved by a later yes', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    await runtime.respondPermission('perm-1', 'allow');
    expect(respond).toHaveBeenCalledTimes(1);
    // A different request is current now; it was never asked.
    transport.emit({ kind: 'permission_request', requestId: 'perm-2', toolName: 'Bash', input: { command: 'npm run lint' }, suggestions: [] } as never);
    await until(() => expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-2']));
    personSays('yes');
    await answerAndSettle();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-2']);
  });

  it('a grant, remote approval or dispose request (counted, not a chat permission) is never voice-approved', async () => {
    const respond = vi.spyOn(transport, 'respondToPermission');
    await startCall();
    waitingElsewhere.mine = 1;
    personSays('status please', 'item_1');
    await until(() => expect(spoken('item_1')).toEqual([CHECKING_LINE, TAP_LINE]));
    voiceSpeaksAndFinishes();
    personSays('yes');
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
    expect(listVoiceApprovals()).toEqual([]);
  });

  it('the flag turned off mid-call means nothing is allowed', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    flags.voice = false;
    personSays('yes');
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(false);
  });

  it('Spoken approvals turned off mid-call means nothing is allowed', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    flags.spokenApprovals = false;
    personSays('yes');
    await answerAndSettle();
    expect(respond).not.toHaveBeenCalled();
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(false);
    expect(listVoiceApprovals()).toEqual([]);
  });

  it('a handover to a group call ends listening: a yes after it answers nothing, and the prompt waits for a tap', async () => {
    const respond = await askedToRunTests();
    voiceSpeaksAndFinishes(QUESTION);
    const handed = await handOverVoiceSession(SESSION_ID);
    expect(handed).not.toBeNull();
    try {
      // The backend session goes on (now the group call's), so the mic transcript still arrives.
      expect(handed!.session.isClosed).toBe(false);
      vi.mocked(appLog).mockClear();
      personSays('yes');
      await answerAndSettle();
      expect(respond).not.toHaveBeenCalled();
      expect(runtime.listPendingPermissions().map((r) => r.requestId)).toEqual(['perm-1']);
      // The call's approval handle closed with the 1:1 call: nothing is listed or answerable by voice.
      expect(listVoiceApprovals()).toEqual([]);
      expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(false);
      // No answer was attempted, so no receipt claims one: no attempt, no answered settlement, no execution.
      const receipts = vi.mocked(appLog).mock.calls.filter((c) => String(c[2]).startsWith('Voice approval'));
      expect(receipts.filter((c) => c[2] === 'Voice approval attempted')).toEqual([]);
      expect(receipts.filter((c) => c[2] === 'Voice approval executed')).toEqual([]);
      expect(receipts.filter((c) => c[2] === 'Voice approval settled' && (c[3] as { meta: { outcome: string } }).meta.outcome === 'answered')).toEqual([]);
      // The tap still works.
      await runtime.respondPermission('perm-1', 'allow');
      expect(respond).toHaveBeenCalledTimes(1);
    } finally {
      await handed?.session.close();
      handed?.release();
    }
  });

  it('with no live call, nothing is listed and nothing can be approved', async () => {
    transport.emit({ kind: 'permission_request', requestId: 'perm-1', toolName: 'Bash', input: { command: 'npm test' }, suggestions: [] } as never);
    await until(() => expect(runtime.listPendingPermissions()).toHaveLength(1));
    expect(listVoiceApprovals()).toEqual([]);
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(false);
    await startCall();
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(true);
    await stopVoiceSession();
    expect(voiceCanApprove('dispatcher', 'perm-1')).toBe(false);
  });
});
