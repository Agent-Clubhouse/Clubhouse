/**
 * The phone chat routes over ranged transcript reads (#4449). The chat page and
 * full-event routes used to read the whole session and scan it; they now read
 * only the part they answer from. These cases send real requests over saved
 * transcripts and require the same response bytes:
 *
 * - against a golden of the bodies the routes gave before the change (recorded
 *   with the whole-read routes and checked in beside this file);
 * - for a live chat, against the same runtime without the ranged reads, whose
 *   route path is the whole read, unchanged.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEvent, type ChatEventDataMap, type ChatEventType } from '../../shared/chat';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as projectStore from './project-store';
import * as agentConfigModule from './agent-config';
import * as permissionQueue from './annex-permission-queue';
import { registerChatRuntime, clearChatRuntimes } from './agent-runtime';
import * as transcripts from './agent-runtime/chat-transcript';
import { appendChatEvent, readChatTranscript, readChatTranscriptEvent, readChatTranscriptPage, resetTranscriptCache, chatTranscriptRoot } from './agent-runtime/chat-transcript';
import { authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const { suiteCredentials, request, startAndPair } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });
suiteTls.credentials = suiteCredentials;

const AGENT = 'ranged-route-agent';
const EMPTY_AGENT = 'ranged-route-empty';
const CAPS = { ...MINIMAL_CHAT_CAPABILITIES, modelSwitch: 'live' as const, liveLevels: ['ask' as const, 'auto' as const] };

function event<T extends ChatEventType>(type: T, seq: number, data: ChatEventDataMap[T], sessionId = 's1'): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId: AGENT, sessionId, seq, ts: 1_700_000_000_000 + seq, type, data } as ChatEvent;
}

/** An older session s0, then s1 with pending requests, controls, commands, a large tool call and a repeated seq. */
const EVENTS: ChatEvent[] = [
  event('session_started', 1, { driver: 'claude_stream_json', provider: 'claude-code', cwd: '/test/project', resumed: false, model: 'm1', level: 'ask', capabilities: MINIMAL_CHAT_CAPABILITIES } as ChatEventDataMap['session_started'], 's0'),
  event('user_message', 2, { messageId: 'u0', source: 'user', delivery: 'prompt', content: [{ type: 'text', text: 'Older question' }] }, 's0'),
  event('agent_message', 3, { messageId: 'a0', text: 'Older answer' }, 's0'),
  event('session_ended', 4, { reason: 'process_exit' } as ChatEventDataMap['session_ended'], 's0'),
  event('session_started', 1, { driver: 'claude_stream_json', provider: 'claude-code', cwd: '/test/project', resumed: false, model: 'm1', level: 'ask', capabilities: MINIMAL_CHAT_CAPABILITIES } as ChatEventDataMap['session_started']),
  event('turn_started', 2, { trigger: 'prompt' } as ChatEventDataMap['turn_started']),
  event('user_message', 3, { messageId: 'u1', source: 'user', delivery: 'prompt', content: [{ type: 'text', text: 'naïve café 日本語 🎉 "quoted" \\ back' }] }),
  event('agent_message', 4, { messageId: 'a1', text: 'First reply' }),
  event('commands_available', 5, { commands: [{ name: 'review', description: 'Review the change' }] } as ChatEventDataMap['commands_available']),
  event('session_info', 6, { model: 'm2', models: [{ id: 'm1', label: 'One' }, { id: 'm2', label: 'Two' }], efforts: ['low', 'high'], effort: 'high' } as ChatEventDataMap['session_info']),
  event('tool_call', 7, { toolCallId: 't1', kind: 'execute', title: 'Run', status: 'completed', rawInput: { seq: 100_007 }, content: [{ type: 'text', text: 'x'.repeat(90_000) }] } as ChatEventDataMap['tool_call']),
  event('permission_request', 8, { requestId: 'p-done', title: 'Allow first', options: [{ optionId: 'a', kind: 'allow_once', name: 'Allow' }] } as unknown as ChatEventDataMap['permission_request']),
  event('permission_resolved', 9, { requestId: 'p-done', decision: 'allow', by: 'user' } as ChatEventDataMap['permission_resolved']),
  event('agent_message', 10, { messageId: 'a2', text: 'Second reply' }),
  // A repeated seq: the full-event route takes the first.
  event('agent_message', 10, { messageId: 'a2-repeat', text: 'Repeated seq' }),
  event('mode_changed', 11, { level: 'auto' } as ChatEventDataMap['mode_changed']),
  event('question', 12, { requestId: 'q-open', questions: [{ id: 'q', prompt: 'Which one?', allowFreeText: true }] } as ChatEventDataMap['question']),
  event('permission_request', 13, { requestId: 'p-open', title: 'Allow second', options: [{ optionId: 'a', kind: 'allow_once', name: 'Allow' }] } as unknown as ChatEventDataMap['permission_request']),
];

const PAGES = [
  '/chat', '/chat?limit=3', '/chat?limit=2&beforeSeq=10', '/chat?limit=4&beforeSeq=5', '/chat?beforeSeq=1',
  '/chat?sessionId=s0', '/chat?sessionId=s0&limit=1&beforeSeq=3', '/chat?sessionId=missing',
];
const FULL = ['/chat/events/7?sessionId=s1', '/chat/events/10?sessionId=s1', '/chat/events/3?sessionId=s0', '/chat/events/99?sessionId=s1', '/chat/events/3?sessionId=missing'];
const LIVE_PAGES = ['/chat', '/chat?limit=2', '/chat?limit=3&beforeSeq=9', '/chat?sessionId=s1', '/chat?sessionId=s0'];

/** A chat runtime over the saved transcript, as ChatRuntime reads it; `ranged` adds its ranged reads. */
function liveRuntime(ranged: boolean, wholeReads: { count: number }) {
  return {
    kind: 'chat', agentId: AGENT, isRunning: () => true, getState: () => 'waiting_permission', getSessionId: () => 's1',
    getCapabilities: () => CAPS, getQueueState: () => ({ queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false }),
    readTranscript: async () => { wholeReads.count++; return { events: await readChatTranscript(AGENT, { sessionId: 's1' }) }; },
    ...(ranged && {
      readTranscriptPage: (opts: Parameters<typeof readChatTranscriptPage>[1]) => readChatTranscriptPage(AGENT, { ...opts, sessionId: 's1' }),
      readTranscriptEvent: (sessionId: string, seq: number) => readChatTranscriptEvent(AGENT, { sessionId: 's1', eventSessionId: sessionId, seq }),
    }),
  };
}

/** For the golden only: the server's command epoch, new on each start, as a fixed word. Every other byte is kept. */
function withoutEpoch(rows: Array<{ path: string; status: number; body: string }>) {
  return rows.map((r) => {
    let epoch: unknown;
    try { epoch = (JSON.parse(r.body) as { epoch?: unknown }).epoch; } catch { epoch = undefined; }
    return typeof epoch === 'string' && epoch.length > 0 ? { ...r, body: r.body.split(JSON.stringify(epoch)).join('"EPOCH"') } : r;
  });
}

/** The status and exact body of each request. */
async function bodies(port: number, token: string, agentId: string, paths: string[]): Promise<Array<{ path: string; status: number; body: string }>> {
  const out = [];
  for (const p of paths) {
    const res = await request(port, 'GET', `/api/v1/mobile/agents/${agentId}${p}`, undefined, authHeaders(token));
    out.push({ path: p, status: res.status, body: res.body });
  }
  return out;
}

describe('phone chat routes over ranged transcript reads (#4449)', () => {
  beforeAll(async () => {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    for (const id of [AGENT, EMPTY_AGENT]) fs.rmSync(path.join(chatTranscriptRoot(), id), { recursive: true, force: true });
    resetTranscriptCache();
    for (const e of EVENTS) await appendChatEvent(e);
  });

  beforeEach(() => {
    vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/test/project' }] as unknown as ReturnType<typeof projectStore.list>);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([
      { id: AGENT, name: 'agent', color: 'indigo', createdAt: '2026-01-01' },
      { id: EMPTY_AGENT, name: 'empty', color: 'indigo', createdAt: '2026-01-01' },
    ] as unknown as ReturnType<typeof agentConfigModule.listDurable>);
    clearChatRuntimes();
  });

  afterEach(() => {
    clearChatRuntimes();
    annexServer.stop();
    permissionQueue.reset();
    annexServer._testing.setPinReusable(false);
  });

  it('answers a saved session\'s pages and full events with the bytes the whole-read routes gave', async () => {
    const { port, token } = await startAndPair();
    const whole = vi.spyOn(transcripts, 'readChatTranscript');
    const saved = [
      ...await bodies(port, token, AGENT, PAGES),
      ...await bodies(port, token, AGENT, FULL),
      // No transcript at all: no session, as before.
      ...await bodies(port, token, EMPTY_AGENT, ['/chat', '/chat?limit=1']),
    ];
    // Only ranged reads answered these.
    expect(whole).not.toHaveBeenCalled();
    whole.mockRestore();
    expect(saved.find((r) => r.path === '/chat')!.status).toBe(200);
    expect(JSON.parse(saved.at(-2)!.body).sessionId).toBeNull();
    await expect(JSON.stringify(withoutEpoch(saved), null, 1)).toMatchFileSnapshot('./__snapshots__/annex-server-chat-ranged-routes.saved.json');
  }, 30_000); // pairs over TLS, then sends about twenty requests in turn

  it('answers a live chat\'s pages and full events with the same bytes as its whole read', async () => {
    const { port, token } = await startAndPair();
    const wholeReads = { count: 0 };
    const read = async (ranged: boolean) => {
      clearChatRuntimes();
      wholeReads.count = 0;
      registerChatRuntime(liveRuntime(ranged, wholeReads) as never);
      return [...await bodies(port, token, AGENT, LIVE_PAGES), ...await bodies(port, token, AGENT, FULL.filter((p) => p.includes('sessionId=s1')))];
    };
    const whole = await read(false);
    expect(wholeReads.count).toBeGreaterThan(0);
    const ranged = await read(true);
    // Only ranged reads answered the second time.
    expect(wholeReads.count).toBe(0);
    expect(ranged).toEqual(whole);
    // The live page carries what only a whole read used to give: pending requests, controls and commands.
    const first = JSON.parse(whole[0].body);
    expect(first).toMatchObject({ sessionId: 's1', readOnly: false, slashCommands: expect.anything(), chatControls: expect.anything() });
    expect(first.pendingPermissions).toHaveLength(1);
    expect(JSON.stringify(first.pendingPermissions)).toContain('p-open');
    expect(first.pendingQuestions).toHaveLength(1);
    expect(JSON.stringify(first.pendingQuestions)).toContain('q-open');
    await expect(JSON.stringify(withoutEpoch(whole), null, 1)).toMatchFileSnapshot('./__snapshots__/annex-server-chat-ranged-routes.live.json');
  }, 30_000); // pairs over TLS, then sends about twenty requests in turn
});
