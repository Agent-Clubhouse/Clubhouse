/**
 * A paired-device call with the real Dispatcher port, bridge and request
 * stores (#5206, #5207): what waits on the person reaches the caller as
 * voice.attention and is described aloud, and nothing said can answer it.
 */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PendingPermissionRequest } from './agent-runtime/chat-runtime';

const COMPUTER = 'Studio-Mac.corp.example.com';

const baseDir = vi.hoisted(() => ({ path: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => baseDir.path }));
const state = vi.hoisted(() => ({
  runtimes: [] as Array<{ agentId: string; requests: unknown[]; questions: string[]; respond: unknown; answer: unknown; send: unknown }>,
  listeners: new Set<(event: unknown) => void>(),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./voice/voice-credentials', () => ({ isVoiceEnabled: () => true, isRemoteVoiceCallsAllowed: () => true, resolveVoiceKey: () => null }));
vi.mock('./voice/voice-backends', () => ({ selectedVoice: () => 'plain', selectedVoiceBackend: () => { throw new Error('the real backend is not used in tests'); } }));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: (fn: (event: unknown) => void) => { state.listeners.add(fn); return () => state.listeners.delete(fn); } }));
vi.mock('./agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: async () => false }));
vi.mock('./agent-runtime/chat-runtime', () => ({ ChatAgentRuntime: class {
  kind = 'chat';
  isRunning() { return true; }
  getState() { return 'idle'; }
  requests: unknown[] = [];
  questions: string[] = [];
  respond = vi.fn();
  answer = vi.fn();
  send = vi.fn(async () => ({ messageId: 'm1', delivery: 'queued' }));
  constructor(readonly agentId: string) {}
  listPendingPermissions() { return this.requests; }
  getPendingSnapshot() {
    return { pendingPermissionIds: this.requests.map((r) => (r as { requestId: string }).requestId), pendingQuestionIds: this.questions, hasActiveTurn: false };
  }
  getTurnInputs(): never[] { return []; }
  respondPermission(...args: unknown[]) { return this.respond(...args); }
  answerQuestion(...args: unknown[]) { return this.answer(...args); }
  sendMessage() { return this.send(); }
} }));
vi.mock('./agent-runtime', () => ({
  listChatRuntimes: () => state.runtimes,
  getAgentRuntime: (id: string) => state.runtimes.find((r) => r.agentId === id),
}));
vi.mock('./app-event-sources', () => ({ knownAgent: (id: string) => ({
  piper: { name: 'Piper', projectPath: '/projects/Workshop' },
} as Record<string, { name: string; projectPath: string }>)[id] }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Juniper',
  getDispatcherPersonality: () => ({ preset: 'default', text: '' }),
  getDispatcherAgentId: () => 'controller',
  getDispatcherChatAgentId: () => 'chat',
  getDispatcherPath: () => '/dispatcher',
  isDispatcherAgentId: (id: string) => id === 'controller',
  isDispatcherChatAgentId: (id: string) => id === 'chat',
  isDispatcherIdentityAgentId: (id: string) => id === 'controller' || id === 'chat',
  isDispatcherEnabled: () => true,
}));
vi.mock('./dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('os', async (original) => {
  const real = await original<typeof import('os')>();
  return { ...real, hostname: () => 'Studio-Mac.corp.example.com', default: { ...real, hostname: () => 'Studio-Mac.corp.example.com' } };
});

import { VOICE_DISCLOSURE_VERSION } from '../../shared/voice';
import type { VoiceBrokerEvent } from '../../shared/voice-broker';
import { agentRegistry } from './agent-registry';
import { ChatAgentRuntime } from './agent-runtime/chat-runtime';
import { createAnnexVoiceBroker, type AnnexVoiceBroker } from './annex-voice-broker';
import { createPermission, listPending, reset as resetPermissions } from './annex-permission-queue';
import { _resetDispatcherChannelForTesting } from './dispatcher/dispatcher-channel';
import { _resetDispatcherRequestsForTesting } from './dispatcher/dispatcher-requests';
import { _resetDispatcherDeliveryForTesting } from './clubhouse-mcp/tools/dispatcher-delivery';
import { _resetGrantRequestsForTesting, listGrantRequests, recordGrantRequest, withdrawGrantRequest } from './grant-requests';
import { _resetDisposeRequestsForTesting, listDisposeRequests, recordDisposeRequest } from './helper-dispose-requests';
import { _resetStartRequestsForTesting, listStartRequests, recordStartRequest } from './helper-start-requests';
import { VOICE_ANSWER_MAX_CHARS } from './voice/backend';
import { FAKE_ANNOUNCING_VOICE_INFO, FAKE_VOICE_INFO, FakeVoiceSession, fakeVoiceBackend } from './voice/__tests__/fake-voice-backend';

type Runtime = (typeof state.runtimes)[number] & { respond: ReturnType<typeof vi.fn>; answer: ReturnType<typeof vi.fn> };
const PHONE = { deviceId: 'phone-a', pairingIncarnation: 'pair-1' };
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

let broker: AnnexVoiceBroker | null = null;

function runtime(agentId: string): Runtime {
  const made = new (ChatAgentRuntime as unknown as new (id: string) => Runtime)(agentId);
  state.runtimes.push(made);
  return made;
}

async function call(announce = true) {
  const session = new FakeVoiceSession();
  // Ensure the Controller runtime is registered for direct voice delegations (#5929).
  if (!state.runtimes.some((r) => r.agentId === 'controller')) runtime('controller');
  if (!state.runtimes.some((r) => r.agentId === 'chat')) runtime('chat');
  const events: VoiceBrokerEvent[] = [];
  broker = createAnnexVoiceBroker({
    authorize: () => 'ok',
    emit: (_to, event) => { events.push(event); },
    callLog: {
      begin: async () => undefined, append: async () => undefined, record: async () => null, turns: async () => null,
      finish: async () => ({ status: 'written', cardMessageId: null }),
    },
    backend: { ...fakeVoiceBackend(async () => session), info: announce ? FAKE_ANNOUNCING_VOICE_INFO : FAKE_VOICE_INFO },
    hasKey: () => true,
    desktopVoiceBusy: () => false,
    registerBusy: () => undefined,
    reservation: { reserveCall: () => () => undefined, callReserved: () => false, sampleReserved: () => false },
    usage: { store: { get: () => ({ day: '2026-12-07', activeSeconds: 0, standbySeconds: 0 }), save: () => undefined } },
  });
  const started = await broker.start(PHONE, { offerSdp: 'v=0\r\n', clientSessionId: 'client-0000000000001', disclosureVersion: VOICE_DISCLOSURE_VERSION });
  expect(started.status).toBe(200);
  await flush();
  const sessionId = (started.body as { sessionId: string }).sessionId;
  const attention = () => events.filter((e) => e.type === 'voice.attention');
  const speech = () => [...session.announced, ...session.answers.map((a) => a.text)].join(' ');
  return { session, sessionId, attention, speech };
}

function chatEvent(agentId: string, type: string): void {
  for (const listener of [...state.listeners]) listener({ v: 2, agentId, sessionId: 's', seq: 1, ts: 1, type, data: {} });
}

function permission(requestId: string, toolName: string, rawInput: unknown): PendingPermissionRequest {
  return {
    requestId, provider: 'claude-code', title: 'SECRET TITLE', toolName, rawInput,
    options: [{ optionId: 'allow', kind: 'allow_once', label: 'SECRET LABEL' }], createdAt: 1,
  } as PendingPermissionRequest;
}

function grant(agentId: string): string {
  const made = recordGrantRequest(`delete-${agentId}`, {
    kind: 'call', agentId, agentName: 'label', projectPath: '/projects/Workshop', actions: ['connection.manage'], where: COMPUTER,
    toolName: 'delete_agents', deleteReview: {} as never,
  });
  if (!made.ok) throw new Error('fixture');
  return made.request.requestId;
}

const clean = async () => {
  state.runtimes.length = 0;
  agentRegistry.untrack('controller');
  _resetDispatcherChannelForTesting();
  await _resetDispatcherRequestsForTesting();
  _resetDispatcherDeliveryForTesting();
  _resetGrantRequestsForTesting({ keepListeners: true });
  _resetDisposeRequestsForTesting();
  _resetStartRequestsForTesting();
  resetPermissions();
};
baseDir.path = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-voice-attention-'));
afterAll(() => removeTestTempDirSync(baseDir.path));
beforeEach(async () => {
  await clean();
  agentRegistry.register('controller', { projectPath: '/dispatcher', orchestrator: 'claude-code', runtime: 'chat' });
});
afterEach(async () => { await broker?.dispose(); broker = null; await clean(); });

const TAP = "This one needs a tap on the call screen's approval card, or in Needs you. A spoken yes cannot approve it.";

describe('paired-device call: what waits on the person', () => {
  it('raises exactly one notice for an agent-deletion grant, and one clear when it goes', async () => {
    const { sessionId, attention } = await call();
    const requestId = grant('chat');
    await flush();
    expect(attention()).toEqual([{ type: 'voice.attention', sessionId, kind: 'approval', agentId: 'chat', requestId, cardKind: 'grant' }]);
    withdrawGrantRequest(requestId);
    await flush();
    expect(attention().slice(1)).toEqual([{ type: 'voice.attention', sessionId, kind: 'cleared', agentId: 'chat' }]);
  });

  it("raises a notice for another agent's approval, a Dispatcher prompt and a question", async () => {
    const other = runtime('piper');
    const chat = runtime('chat');
    const { sessionId, attention, speech } = await call();
    other.requests = [permission('p-other', 'Bash', { command: 'npm test' })];
    chatEvent('piper', 'permission_request');
    await flush();
    chat.requests = [permission('p-chat', 'WebFetch', { url: 'https://secret.example' })];
    chatEvent('chat', 'permission_request');
    await flush();
    other.questions = ['q-1'];
    chatEvent('piper', 'question');
    await flush();
    expect(attention()).toEqual([
      { type: 'voice.attention', sessionId, kind: 'approval', agentId: 'piper', requestId: 'p-other', cardKind: 'chat_permission' },
      { type: 'voice.attention', sessionId, kind: 'approval', agentId: 'chat', requestId: 'p-chat', cardKind: 'chat_permission' },
      { type: 'voice.attention', sessionId, kind: 'approval', agentId: 'piper', requestId: 'q-1', cardKind: 'chat_question' },
    ]);
    // A command a desktop call could ask a spoken yes for is only described here.
    expect(speech()).toContain(`Piper in Workshop is waiting for approval to run a command.`);
    expect(speech()).toContain(TAP);
    expect(speech()).toContain('I am waiting for approval to use a tool or change its access.');
    expect(speech()).toContain('Piper in Workshop is waiting for an answer to a question.');
    expect(speech()).toContain('A spoken yes cannot answer this one.');
    expect(speech()).not.toMatch(/SECRET|npm test|secret\.example|say yes to allow|Should I allow/i);
  });

  it.each([
    ['a Clubhouse request', 'grant', () => { grant('piper'); }, 'Piper in Workshop is waiting for approval to delete the agents in the review.'],
    ['a terminal prompt', 'permission', () => { void createPermission('piper', 'Bash', { command: 'secret-command' }); }, 'Piper in Workshop is waiting for permission in its terminal.'],
    ['a helper start', 'helper_start', () => { recordStartRequest('/projects/Workshop', 'piper', 'x', { name: 'SECRET', task: 'SECRET' }); }, 'Piper in Workshop is waiting for approval to start a helper.'],
    ['a helper removal', 'helper_dispose', () => {
      recordDisposeRequest('/projects/Workshop', 'gone', 'piper', {
        projectPath: '/projects/Workshop', orchestratorId: 'piper', helperId: 'gone', helperName: 'SECRET',
        checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
      });
    }, 'Piper in Workshop is waiting for approval to remove'],
  ])('names the card and says what %s is, never the computer', async (_name, cardKind, add, line) => {
    const { attention, speech } = await call();
    add();
    await flush();
    expect(attention()).toEqual([expect.objectContaining({ kind: 'approval', agentId: 'piper', cardKind, requestId: expect.any(String) })]);
    expect(speech()).toContain(line);
    expect(speech()).toContain('A spoken yes cannot approve it.');
    expect(speech()).not.toContain('Studio');
    expect(speech()).not.toContain('example.com');
    expect(speech()).not.toMatch(/SECRET|secret-command/);
  });

  it('says it with its next line on a backend that cannot speak unprompted', async () => {
    const { session, speech } = await call(false);
    grant('piper');
    await flush();
    expect(speech()).toBe('');
    session.hear('what needs me');
    session.delegate('d1');
    await flush();
    expect(session.linesFor('d1').join(' ')).toContain('delete the agents in the review');
    expect(session.linesFor('d1').join(' ')).toContain(TAP);
  });

  it('never takes a spoken yes: nothing is answered and every request still waits', async () => {
    const chat = runtime('chat');
    const { session } = await call();
    chat.requests = [permission('p-chat', 'Bash', { command: 'npm test' })];
    chat.questions = ['q-1'];
    chatEvent('chat', 'permission_request');
    grant('chat');
    void createPermission('piper', 'Bash');
    await flush();
    for (const [i, words] of ['yes', 'yes, allow it', 'go ahead and approve it'].entries()) {
      session.say(session.announced.join(' '));
      session.hear(words);
      session.delegate(`d${i}`);
      await flush();
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(chat.respond).not.toHaveBeenCalled();
    expect(chat.answer).not.toHaveBeenCalled();
    expect(listGrantRequests()).toHaveLength(1);
    expect(listPending()).toHaveLength(1);
    expect(listStartRequests()).toEqual([]);
    expect(listDisposeRequests()).toEqual([]);
  });

  it.each([false, true])('tells every request when together they are longer than one answer holds (announce=%s)', async (announce) => {
    for (let i = 0; i < 12; i++) void createPermission('piper', 'Bash');
    for (let i = 0; i < 8; i++) {
      const other = runtime(`other-${i}`);
      other.requests = [permission(`p-${i}`, 'Bash', { command: 'npm test' })];
    }
    const { session } = await call(announce);
    await flush();
    // What reaches the provider: GPT-Live cuts each answer here.
    const heard = () => [...session.announced, ...session.answers.map((a) => a.text)].map((t) => t.slice(0, VOICE_ANSWER_MAX_CHARS));
    const count = (needle: string) => heard().join('\n').split(needle).length - 1;
    const told = () => count('for permission in its terminal') + count('for approval to run a command');
    expect(told()).toBeLessThan(20);
    for (let i = 0; i < 10 && told() < 20; i++) {
      session.hear('what needs me');
      session.delegate(`d${i}`);
      await flush();
    }
    expect(told()).toBe(20);
    expect([...session.announced, ...session.answers.map((a) => a.text)].filter((t) => t.length > VOICE_ANSWER_MAX_CHARS)).toEqual([]);
  });
});
