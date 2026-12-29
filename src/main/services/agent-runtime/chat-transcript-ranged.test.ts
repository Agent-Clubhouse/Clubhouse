/**
 * Ranged transcript reads (#4449). The old chat page read the whole session
 * (`readChatTranscript`) and scanned it; `readChatTranscriptPage` and
 * `readChatTranscriptEvent` read part of the file. These tests build the page
 * body both ways, as the phone chat route does, and require the same bytes;
 * and they count the bytes the new reads take from the file.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { ChatEvent, ChatEventDataMap, ChatEventType } from '../../../shared/chat';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat';
import { queueStateEventForWire } from '../../../shared/chat/queue-state';
import { groupChatEvent, groupChatEvents } from '../../../shared/dispatcher-group-chat';
import { chatSessionFold, pendingOf } from '../../../shared/chat/session-folds';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-transcript-ranged-'));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => tmpRoot, isPackaged: false } }));
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, promises: await import('fs/promises') };
});
vi.mock('fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile) };
});

import { appendChatEvent, readChatSessionFold, readChatTranscript, readChatTranscriptEvent, readChatTranscriptPage, resetTranscriptCache, transcriptPath } from './chat-transcript';
import { chatControls, chatControlsOf, pendingInteractions } from '../mobile-control';
import { latestSlashCommands } from '../annex-chat-echo';
import { buildChatPage } from '../annex-chat-pages';
import { findFullEvent } from '../annex-full-events';

const realOpen = vi.mocked(fsp.open).getMockImplementation()!;

const AGENT = 'agent-r';
const CAPS = { ...MINIMAL_CHAT_CAPABILITIES, modelSwitch: 'live' as const, liveLevels: ['ask' as const, 'auto' as const] };
const GROUP = { ownAgentIds: new Set([AGENT]) };

/** A seeded generator, so every run builds the same fixtures. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

function event<T extends ChatEventType>(type: T, seq: number, data: ChatEventDataMap[T], sessionId = 's1'): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId: AGENT, sessionId, seq, ts: 1_700_000_000_000 + seq, type, data } as ChatEvent;
}

const TEXT = ['hello ', 'naïve café ', '日本語のテキスト ', 'emoji 🎉🧪 ', '"quoted" \\ back ', 'line\nbreak ', '"seq":7 in text '];

interface FixtureOptions {
  seed: number;
  events: number;
  /** Chance of a large tool output (some cross 64 KiB and 1 MiB read steps). */
  big?: number;
  /** Seqs out of order and repeated. */
  disorder?: boolean;
  /** Foreign, corrupt and blank lines. */
  noise?: boolean;
  /** How the file ends. */
  end?: 'newline' | 'torn' | 'valid-no-newline' | 'blank-lines';
}

/** Lines as the transcript holds them, plus the queued message ids a live page could have. */
function fixture(opts: FixtureOptions): { content: string; queued: string[] } {
  const r = rng(opts.seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const text = (n: number) => Array.from({ length: n }, () => pick(TEXT)).join('');
  const lines: string[] = [];
  const openPermissions: string[] = [];
  const openQuestions: string[] = [];
  const queued: string[] = [];
  let seq = 0;
  const nextSeq = () => {
    if (opts.disorder && r() < 0.05) return Math.max(1, seq - Math.floor(r() * 5));
    return ++seq;
  };
  const push = (e: ChatEvent) => lines.push(JSON.stringify(e));
  push(event('session_started', nextSeq(), { driver: 'claude_stream_json', provider: 'claude-code', cwd: '/w', resumed: false, model: 'm1', level: 'ask', capabilities: MINIMAL_CHAT_CAPABILITIES } as ChatEventDataMap['session_started']));
  for (let i = 0; i < opts.events; i++) {
    const roll = r();
    const s = nextSeq();
    if (roll < 0.45) push(event('agent_message_chunk', s, { messageId: `m${Math.floor(i / 20)}`, text: text(1 + Math.floor(r() * 6)) }));
    else if (roll < 0.5) push(event('agent_message', s, { messageId: `m${Math.floor(i / 20)}`, text: text(3) }));
    else if (roll < 0.55) {
      const size = opts.big && r() < opts.big ? 70_000 + Math.floor(r() * 1_300_000) : 200;
      push(event('tool_call', s, { toolCallId: `t${i}`, kind: 'execute', title: 'Run', status: 'completed', rawInput: { seq: s + 100_000, nested: { seq: -3 } }, content: [{ type: 'text', text: 'x'.repeat(size) + text(2) }] } as ChatEventDataMap['tool_call']));
    } else if (roll < 0.6) {
      const id = `p${i % 7}`; // ids reused, as providers may
      openPermissions.push(id);
      push(event('permission_request', s, { requestId: id, title: `Allow ${text(1)}`, options: [{ optionId: 'a', kind: 'allow_once', label: 'Allow' }, { optionId: 'd', kind: 'reject_once', label: 'Deny' }] } as unknown as ChatEventDataMap['permission_request']));
    } else if (roll < 0.64 && openPermissions.length) {
      push(event('permission_resolved', s, { requestId: openPermissions.splice(Math.floor(r() * openPermissions.length), 1)[0], decision: 'allow', by: 'user' }));
    } else if (roll < 0.67) {
      const id = `q${i}`;
      openQuestions.push(id);
      push(event('question', s, { requestId: id, questions: [{ id: 'q', prompt: text(2), allowFreeText: true }] }));
    } else if (roll < 0.69 && openQuestions.length) {
      push(event('question_resolved', s, { requestId: openQuestions.shift()!, answers: { q: 'yes' } }));
    } else if (roll < 0.72) {
      const id = `u${i}`;
      const asQueued = r() < 0.6;
      if (asQueued) queued.push(id);
      push(event('user_message', s, { messageId: id, content: [{ type: 'text', text: text(2) }], source: pick(['user', 'annex', 'mcp'] as const), delivery: asQueued ? 'queued' : 'prompt' }));
    } else if (roll < 0.74) {
      push(event('queue_state', s, { queuedMessageIds: queued.slice(-3), transition: { messageIds: queued.slice(-1), status: pick(['queued', 'delivered', 'delivery_unknown'] as const) } }));
    } else if (roll < 0.76) push(event('session_info', s, { model: pick(['m1', 'm2', null]), models: [{ id: 'm1', label: 'One' }, { id: 'm2', label: 'Two' }], efforts: ['low', 'high'], ...(r() < 0.5 && { effort: pick(['low', 'high', null]) }), ...(r() < 0.3 && { level: 'auto' as const }), ...(r() < 0.3 && { contextLimits: { effectiveTokens: 1000, compactAtTokens: 800 } }) } as ChatEventDataMap['session_info']));
    else if (roll < 0.78) push(event('model_changed', s, { modelId: pick(['m1', 'm2']), effort: pick(['low', 'high', undefined]), effortIsDefault: r() < 0.5 } as ChatEventDataMap['model_changed']));
    else if (roll < 0.8) push(event('mode_changed', s, { level: pick(['ask', 'auto', 'plan'] as const) } as ChatEventDataMap['mode_changed']));
    else if (roll < 0.83) push(event('usage', s, { scope: 'turn', ...(r() < 0.7 && { context: { used: i, size: 2000, ...(r() < 0.5 && { window: 'input' as const }) } }) }));
    else if (roll < 0.85) push(event('commands_available', s, { commands: [{ name: `cmd${i}`, description: text(1) }] } as ChatEventDataMap['commands_available']));
    else if (roll < 0.86) {
      push(event('session_ended', s, { reason: 'process_exit' } as ChatEventDataMap['session_ended']));
      openPermissions.length = 0; openQuestions.length = 0;
    } else if (roll < 0.9) push(event('agent_thought_chunk', s, { messageId: `th${i}`, text: text(2) }));
    else if (roll < 0.94) push(event('turn_ended', s, { stopReason: 'end_turn' } as ChatEventDataMap['turn_ended']));
    else if (opts.noise) {
      const kind = r();
      if (kind < 0.25) push(event('agent_message_chunk', s, { messageId: 'foreign', text: 'other session' }, 'other-session'));
      else if (kind < 0.45) lines.push(`{"v":${CHAT_CONTRACT_VERSION},"seq":${s},"type":"permission_request","data":{`);
      else if (kind < 0.6) lines.push('');
      else if (kind < 0.75) lines.push('not json at all');
      else if (kind < 0.9) lines.push(JSON.stringify({ ...event('permission_request', s, { requestId: 'bad-v', title: 't', options: [] }), v: 999 }));
      else lines.push(`{ "v" : ${CHAT_CONTRACT_VERSION} , "agentId" : "${AGENT}", "sessionId" : "s1", "seq" : ${s}, "ts" : 1, "type" : "question", "data" : {"requestId":"spaced","questions":[]} }`);
    } else push(event('session_state', s, { state: 'running' } as ChatEventDataMap['session_state']));
  }
  let content = lines.join('\n') + '\n';
  if (opts.end === 'torn') content += `{"v":${CHAT_CONTRACT_VERSION},"agentId":"${AGENT}","sessionId":"s1","seq":${seq + 1},"type":"permission_req`;
  if (opts.end === 'valid-no-newline') content += JSON.stringify(event('permission_request', seq + 1, { requestId: 'last-line', title: 'Last', options: [] }));
  if (opts.end === 'blank-lines') content += '\n\n\n';
  return { content, queued };
}

async function writeFixture(content: string, sessionId = 's1'): Promise<string> {
  // The index comes from a real append; the file is then replaced with the fixture.
  await appendChatEvent(event('session_state', 1, { state: 'idle' } as ChatEventDataMap['session_state'], sessionId));
  const file = transcriptPath(AGENT, sessionId);
  fs.writeFileSync(file, content);
  return file;
}

const shownOne = (e: ChatEvent): ChatEvent | null => {
  const s = groupChatEvent(e, GROUP);
  return s && queueStateEventForWire(s);
};
/** `phoneChatEvents` for a Dispatcher agent, without the Dispatcher service. */
const shownAll = (events: ChatEvent[]): ChatEvent[] => {
  const shown = groupChatEvents(events, GROUP);
  return shown.some((e) => queueStateEventForWire(e) !== e) ? shown.map(queueStateEventForWire) : shown;
};

interface PageRequest { limit: number; beforeSeq?: number; live: boolean; group: boolean; queuedIds: string[]; requested?: string }

/** The route as it was: the whole session, scanned. */
function oldPage(events: ChatEvent[], q: PageRequest, liveSessionId: string) {
  const sessionId = q.requested ?? (q.live ? liveSessionId : events[events.length - 1]?.sessionId);
  const current = events.filter((e) => e.sessionId === sessionId);
  const shown = q.group ? shownAll(current) : current;
  const eligible = q.beforeSeq === undefined ? shown : shown.filter((e) => e.seq < q.beforeSeq!);
  const pending = q.live ? pendingInteractions(current) : { pendingPermissions: [], pendingQuestions: [] };
  const controls = q.live ? chatControls(current, CAPS) : null;
  const slash = q.live ? latestSlashCommands(current) : null;
  const lastSeq = current[current.length - 1]?.seq ?? 0;
  return { sessionId, pending, controls, slash, lastSeq, page: build(eligible, q, pending, controls, slash, lastSeq, sessionId) };
}

/** The route as it would be: a ranged read. */
async function newPage(q: PageRequest, liveSessionId: string) {
  const read = await readChatTranscriptPage(AGENT, {
    sessionId: q.requested ?? (q.live ? liveSessionId : undefined), beforeSeq: q.beforeSeq, limit: q.limit,
    ...(q.group && { shown: shownOne }), whole: q.live,
  });
  // The fold on its own is the one a live page carries.
  if (q.live) expect(await readChatSessionFold(AGENT, q.requested ?? liveSessionId)).toEqual(read.fold);
  const sessionId = q.requested ?? (q.live ? liveSessionId : read.lastSeq !== undefined ? read.sessionId ?? undefined : undefined);
  const same = read.sessionId === sessionId;
  const fold = same && read.fold ? read.fold : chatSessionFold();
  const eligible = same ? read.events : [];
  const pending = q.live ? pendingOf(fold.pending) : { pendingPermissions: [], pendingQuestions: [] };
  const controls = q.live ? chatControlsOf(fold.controls, CAPS) : null;
  const slash = q.live ? latestSlashCommands(fold.commands ? [fold.commands] : []) : null;
  const lastSeq = same ? read.lastSeq ?? 0 : 0;
  return { sessionId, pending, controls, slash, lastSeq, page: build(eligible, q, pending, controls, slash, lastSeq, sessionId) };
}

function build(eligible: ChatEvent[], q: PageRequest, pending: ReturnType<typeof pendingInteractions>, controls: unknown, slash: unknown, lastSeq: number, sessionId: string | undefined) {
  return buildChatPage({
    eligible, limit: q.limit, pendingPermissions: pending.pendingPermissions, pendingQuestions: pending.pendingQuestions,
    metadata: { version: 1, agentId: AGENT, sessionId: sessionId ?? null, readOnly: !q.live, lastSeq, queuedMessageIds: q.queuedIds, chatControls: controls, slashCommands: slash },
  });
}

async function expectSamePages(queued: string[], requests: Partial<PageRequest>[], liveSessionId = 's1'): Promise<number> {
  let compared = 0;
  const cache = new Map<string, ChatEvent[]>();
  for (const partial of requests) {
    const q: PageRequest = { limit: 2000, live: false, group: false, queuedIds: [], ...partial };
    const readSession = q.requested ?? (q.live ? liveSessionId : undefined);
    const key = readSession ?? '';
    if (!cache.has(key)) cache.set(key, await readChatTranscript(AGENT, { sessionId: readSession }));
    const before = oldPage(cache.get(key)!, { ...q, queuedIds: q.queuedIds.length ? q.queuedIds : [] }, liveSessionId);
    const after = await newPage(q, liveSessionId);
    expect(JSON.stringify(after.pending), JSON.stringify(q)).toBe(JSON.stringify(before.pending));
    expect(after.controls, JSON.stringify(q)).toEqual(before.controls);
    expect(after.slash, JSON.stringify(q)).toEqual(before.slash);
    expect(after.lastSeq, JSON.stringify(q)).toBe(before.lastSeq);
    expect(after.sessionId, JSON.stringify(q)).toBe(before.sessionId);
    expect(after.page, JSON.stringify(q)).toEqual(before.page);
    compared++;
  }
  void queued;
  return compared;
}

/** Every request shape the route makes, over the fixture's seqs. */
function requestsFor(maxSeq: number, queued: string[]): Partial<PageRequest>[] {
  const befores = [undefined, 1, 2, Math.floor(maxSeq / 3), Math.floor(maxSeq / 2), maxSeq, maxSeq + 1, maxSeq + 50];
  const queuedSets = [[], queued.slice(0, 2), queued.slice(-2), queued];
  const out: Partial<PageRequest>[] = [];
  for (const limit of [1, 2, 7, 60, 2000]) {
    for (const beforeSeq of befores) {
      for (const live of [false, true]) {
        for (const group of [false, true]) {
          out.push({ limit, beforeSeq, live, group, queuedIds: live ? queuedSets[(limit + (beforeSeq ?? 0)) % queuedSets.length] : [] });
        }
      }
    }
  }
  return out;
}

/** Counts bytes read through file handles opened on `file`; `fail` makes a read at that position throw EIO. */
function countReads(file: string, fail?: (position: number) => boolean): { bytes: () => number; reset: () => void; stopFailing: () => void } {
  let bytes = 0;
  let failing = fail;
  vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await realOpen(...args);
    if (String(args[0]) !== file) return handle;
    const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>;
    (handle as unknown as { read: unknown }).read = async (...a: unknown[]) => {
      if (failing?.(a[3] as number)) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      const result = await read(...a);
      bytes += result.bytesRead;
      return result;
    };
    return handle;
  });
  return { bytes: () => bytes, reset: () => { bytes = 0; }, stopFailing: () => { failing = undefined; } };
}

const FIXTURES: Array<[string, FixtureOptions]> = [
  ['plain', { seed: 1, events: 400 }],
  ['noisy, out of order, torn last line', { seed: 2, events: 500, noise: true, disorder: true, end: 'torn' }],
  ['large tool outputs across read steps', { seed: 3, events: 300, big: 0.08 }],
  ['valid last line without a line break', { seed: 4, events: 350, noise: true, end: 'valid-no-newline' }],
  ['trailing blank lines', { seed: 5, events: 200, disorder: true, end: 'blank-lines' }],
  ['many queued rows', { seed: 6, events: 600, noise: true }],
];

beforeEach(() => {
  resetTranscriptCache();
  vi.mocked(fsp.open).mockImplementation(realOpen);
  vi.mocked(fsp.open).mockClear();
  vi.mocked(fsp.readFile).mockClear();
  fs.rmSync(path.join(tmpRoot, 'agent-logs'), { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('readChatTranscriptPage matches the whole read (#4449)', () => {
  it.each(FIXTURES)('same page bytes, pending requests, controls and cursor: %s', async (_name, opts) => {
    const { content, queued } = fixture(opts);
    await writeFixture(content);
    const maxSeq = Math.max(...(await readChatTranscript(AGENT, { sessionId: 's1' })).map((e) => e.seq));
    const compared = await expectSamePages(queued, requestsFor(maxSeq, queued));
    expect(compared).toBe(160);
  });

  it('stays the same as lines are appended, cached or not', async () => {
    const { content, queued } = fixture({ seed: 7, events: 300, noise: true });
    await writeFixture(content);
    const ask = [{ live: true, limit: 5 }, { live: true, limit: 5, beforeSeq: 100 }, { live: false, limit: 2000 }, { live: true, limit: 60, group: true, queuedIds: queued }];
    await expectSamePages(queued, ask);
    let seq = 10_000;
    for (let round = 0; round < 4; round++) {
      await appendChatEvent(event('permission_request', ++seq, { requestId: `late${round}`, title: 'Late', options: [] }));
      await appendChatEvent(event('model_changed', ++seq, { modelId: `late-model-${round}` }));
      await appendChatEvent(event('user_message', ++seq, { messageId: `lq${round}`, content: [{ type: 'text', text: 'later' }], source: 'annex', delivery: 'queued' }));
      if (round % 2) await appendChatEvent(event('permission_resolved', ++seq, { requestId: `late${round - 1}`, decision: 'deny', by: 'annex' }));
      await expectSamePages(queued, [...ask, { live: true, limit: 2, queuedIds: [...queued, `lq${round}`] }]);
    }
  });

  it('rebuilds when the file is replaced or cut, not only grown', async () => {
    const first = fixture({ seed: 8, events: 300 });
    const file = await writeFixture(first.content);
    await expectSamePages(first.queued, [{ live: true, limit: 10 }]);
    // Same size, other content.
    const swapped = first.content.replace(/"requestId":"p(\d)"/g, '"requestId":"r$1"');
    expect(swapped.length).toBe(first.content.length);
    fs.writeFileSync(file, swapped);
    await expectSamePages(first.queued, [{ live: true, limit: 10 }, { live: true, limit: 10, beforeSeq: 50 }]);
    // Shorter.
    fs.writeFileSync(file, first.content.slice(0, Math.floor(first.content.length / 2)));
    await expectSamePages(first.queued, [{ live: true, limit: 10 }, { live: false, limit: 3, beforeSeq: 20 }]);
    // Replaced by a longer file whose start differs.
    const other = fixture({ seed: 9, events: 500 });
    fs.writeFileSync(file, other.content);
    await expectSamePages(other.queued, [{ live: true, limit: 10, queuedIds: other.queued }, { live: true, limit: 10, beforeSeq: 80 }]);
  });

  it('answers a missing session, a missing file and an empty file as the whole read does', async () => {
    await expectSamePages([], [{ live: false }, { live: true }, { live: false, beforeSeq: 3 }]);
    await expectSamePages([], [{ live: false, requested: 'never' }, { live: true, requested: 'never' }]);
    const file = await writeFixture('');
    await expectSamePages([], [{ live: false }, { live: true }, { live: true, beforeSeq: 5 }]);
    fs.rmSync(file);
    await expectSamePages([], [{ live: false }, { live: true }, { live: true, beforeSeq: 5 }]);
  });

  it('reads one session when another is current, and none for a live session id the file does not hold', async () => {
    const { content, queued } = fixture({ seed: 10, events: 200 });
    await writeFixture(content, 's1');
    await appendChatEvent(event('session_started', 1, { driver: 'claude_stream_json', provider: 'claude-code', cwd: '/w', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES } as ChatEventDataMap['session_started'], 's2'));
    await appendChatEvent(event('agent_message', 2, { messageId: 'x', text: 'second session' }, 's2'));
    await expectSamePages(queued, [{ live: false }, { live: false, requested: 's1' }, { live: false, requested: 's1', beforeSeq: 40, limit: 3 }]);
    await expectSamePages(queued, [{ live: true, limit: 4 }, { live: true, limit: 4, queuedIds: queued }], 's1');
    await expectSamePages(queued, [{ live: true, limit: 4 }], 's2');
  });

  it('carries a pending request and a queued row older than the page', async () => {
    await writeFixture('');
    await appendChatEvent(event('permission_request', 2, { requestId: 'old', title: 'Old request', options: [] }));
    await appendChatEvent(event('question', 3, { requestId: 'old-q', questions: [{ id: 'q', prompt: 'Still?', allowFreeText: true }] }));
    await appendChatEvent(event('user_message', 4, { messageId: 'waiting', content: [{ type: 'text', text: 'queued long ago' }], source: 'annex', delivery: 'queued' }));
    for (let seq = 5; seq < 3_000; seq++) await appendChatEvent(event('agent_message_chunk', seq, { messageId: 'long', text: 'chunk ' }));
    const read = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 100, whole: true });
    expect(read.events.length).toBe(102);
    expect(read.events[0].seq).toBe(4);
    expect(pendingOf(read.fold!.pending).pendingPermissions.map((e) => e.data.requestId)).toEqual(['old']);
    expect(pendingOf(read.fold!.pending).pendingQuestions.map((e) => e.data.requestId)).toEqual(['old-q']);
    await expectSamePages([], [{ live: true, limit: 100, queuedIds: ['waiting'] }, { live: true, limit: 100, beforeSeq: 1_000, queuedIds: ['waiting'] }]);
  });
});

describe('readChatTranscriptEvent matches findFullEvent (#4449)', () => {
  it.each(FIXTURES)('same event for every seq: %s', async (_name, opts) => {
    const { content } = fixture(opts);
    await writeFixture(content);
    const events = await readChatTranscript(AGENT, { sessionId: 's1' });
    const maxSeq = Math.max(...events.map((e) => e.seq));
    for (let seq = 0; seq <= maxSeq + 2; seq++) {
      expect(await readChatTranscriptEvent(AGENT, { sessionId: 's1', eventSessionId: 's1', seq }), `seq ${seq}`).toEqual(findFullEvent(events, 's1', seq));
    }
    expect(await readChatTranscriptEvent(AGENT, { sessionId: 's1', eventSessionId: 'other-session', seq: 3 })).toBeUndefined();
    expect(await readChatTranscriptEvent(AGENT, { eventSessionId: 's1', seq: 3 })).toEqual(findFullEvent(events, 's1', 3));
    expect(await readChatTranscriptEvent('nobody', { eventSessionId: 's1', seq: 3 })).toBeUndefined();
  });

  it('finds the first of two events with one seq, as findFullEvent does', async () => {
    await writeFixture('');
    await appendChatEvent(event('agent_message', 5, { messageId: 'first', text: 'first' }));
    for (let seq = 6; seq < 2_000; seq++) await appendChatEvent(event('agent_message_chunk', seq, { messageId: 'filler', text: 'x'.repeat(200) }));
    await appendChatEvent(event('agent_message', 5, { messageId: 'second', text: 'second' }));
    const found = await readChatTranscriptEvent(AGENT, { sessionId: 's1', eventSessionId: 's1', seq: 5 });
    expect(found?.data).toMatchObject({ messageId: 'first' });
  });
});

describe('ranged reads take part of the file (#4449)', () => {
  /** 50,000 events of a long session: chunks, tool calls, an early pending request. */
  function longSession(): string {
    const lines: string[] = [];
    lines.push(JSON.stringify(event('permission_request', 1, { requestId: 'early', title: 'Early', options: [] })));
    for (let seq = 2; seq <= 50_000; seq++) {
      lines.push(JSON.stringify(seq % 50 === 0
        ? event('tool_call', seq, { toolCallId: `t${seq}`, kind: 'read', title: 'Read', status: 'completed', content: [{ type: 'text', text: 'y'.repeat(2_000) }] } as ChatEventDataMap['tool_call'])
        : event('agent_message_chunk', seq, { messageId: `m${Math.floor(seq / 100)}`, text: 'some streamed words '.repeat(5) })));
    }
    return lines.join('\n') + '\n';
  }

  it('a newest page of 2000 reads the end of the file, not all of it', async () => {
    const file = await writeFixture(longSession());
    const size = fs.statSync(file).size;
    const reads = countReads(file);
    const page = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2000 });
    expect(page.events.length).toBe(2001);
    expect(page.lastSeq).toBe(50_000);
    expect(reads.bytes()).toBeLessThan(size / 8);
    expect(fsp.readFile).not.toHaveBeenCalledWith(file, expect.anything());
  });

  it('reads the newest eligible block just once for a history page and its session cursor', async () => {
    const rows = Array.from({ length: 80 }, (_, i) => event('agent_message', i + 1, { messageId: 'm', text: '🌿' }));
    const body = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    const file = await writeFixture(body);
    await readChatSessionFold(AGENT, 's1');
    const reads = countReads(file);
    const page = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 40, beforeSeq: 78 });
    expect(page.lastSeq).toBe(80);
    expect(page.events).toEqual(rows.slice(36, 77));
    expect(reads.bytes()).toBeLessThanOrEqual(Buffer.byteLength(body) + 64);
  });

  it('a live page and a beforeSeq page read only new bytes and the page once the file is scanned', async () => {
    const file = await writeFixture(longSession());
    const size = fs.statSync(file).size;
    const reads = countReads(file);
    await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2000, whole: true });
    // The first read of a live session scans it once, in steps, without parsing every line.
    expect(reads.bytes()).toBeGreaterThanOrEqual(size);
    for (let seq = 50_001; seq <= 50_010; seq++) await appendChatEvent(event('agent_message_chunk', seq, { messageId: 'new', text: 'more' }));
    reads.reset();
    const live = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2000, whole: true });
    expect(live.events.length).toBe(2001);
    expect(pendingOf(live.fold!.pending).pendingPermissions.map((e) => e.data.requestId)).toEqual(['early']);
    expect(reads.bytes()).toBeLessThan(size / 8);
    reads.reset();
    const older = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2000, beforeSeq: 20_000 });
    expect(older.events[older.events.length - 1].seq).toBe(19_999);
    expect(older.events[0].seq).toBe(17_999);
    expect(reads.bytes()).toBeLessThan(size / 8);
  });

  it('a session\'s pending requests are read without loading the file, and again from only the new bytes', async () => {
    const file = await writeFixture(longSession());
    const reads = countReads(file);
    const parse = vi.spyOn(JSON, 'parse');
    const pending = async () => pendingOf((await readChatSessionFold(AGENT, 's1')).pending).pendingPermissions.map((e) => e.data.requestId);
    expect(await pending()).toEqual(['early']);
    expect(parse.mock.calls.length).toBeLessThan(500);
    parse.mockRestore();
    await appendChatEvent(event('permission_request', 50_001, { requestId: 'late', title: 'Late', options: [] }));
    reads.reset();
    expect(await pending()).toEqual(['early', 'late']);
    expect(reads.bytes()).toBeLessThan(4_096);
    expect(fsp.readFile).not.toHaveBeenCalledWith(file, expect.anything());
  });

  it('one event is found from a block, and a scan parses only the lines a fold needs', async () => {
    const file = await writeFixture(longSession());
    const size = fs.statSync(file).size;
    const reads = countReads(file);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect((await readChatTranscriptEvent(AGENT, { sessionId: 's1', eventSessionId: 's1', seq: 25_000 }))?.seq).toBe(25_000);
      // Not parseEvents over the whole file: far fewer parses than lines.
      expect(parse.mock.calls.length).toBeLessThan(5_000);
      reads.reset();
      parse.mockClear();
      expect((await readChatTranscriptEvent(AGENT, { sessionId: 's1', eventSessionId: 's1', seq: 40_000 }))?.seq).toBe(40_000);
      expect(reads.bytes()).toBeLessThan(size / 8);
      expect(parse.mock.calls.length).toBeLessThan(5_000);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('the kept scan of a file (#4449)', () => {
  const chunkLine = (seq: number, text: string, sessionId = 's1') => JSON.stringify(event('agent_message_chunk', seq, { messageId: 'm', text }, sessionId));
  const requestLine = (seq: number, requestId: string) => JSON.stringify(event('permission_request', seq, { requestId, title: 'Allow', options: [] }));
  const queuedLine = (seq: number, messageId: string) => JSON.stringify(event('user_message', seq, { messageId, content: [{ type: 'text', text: 'waiting' }], source: 'annex', delivery: 'queued' }));
  const lines = (from: number, count: number, text: string, sessionId = 's1') => Array.from({ length: count }, (_, i) => chunkLine(from + i, text, sessionId)).join('\n') + '\n';

  it('a scan that fails partway is not kept half done, so no queued row comes twice', async () => {
    const start = `${requestLine(1, 'early')}\n${queuedLine(2, 'q-early')}\n${lines(3, 10, 'start')}`;
    const file = await writeFixture(start);
    const queuedIds = ['q-early', 'q-late'];
    await expectSamePages([], [{ live: true, limit: 2, queuedIds }]);
    const scanned = fs.statSync(file).size;
    // More than two 1 MiB scan steps, with a queued row in the first.
    fs.appendFileSync(file, `${queuedLine(13, 'q-late')}\n${lines(14, 3_000, 'z'.repeat(1_000))}`);
    const io = countReads(file, (position) => position >= scanned + 1024 * 1024);
    await expect(readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2, whole: true })).rejects.toThrow('EIO');
    io.stopFailing();
    // Each older queued row once, then the newest three.
    const page = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2, whole: true });
    expect(page.events.map((e) => e.seq)).toEqual([2, 13, 3_011, 3_012, 3_013]);
    // A page across many blocks: each line once, in order.
    const wide = await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 2000, beforeSeq: 2_500 });
    expect(wide.events.map((e) => e.seq)).toEqual(Array.from({ length: 2001 }, (_, i) => 499 + i));
    await expectSamePages([], [{ live: true, limit: 2, queuedIds }, { live: true, limit: 2, beforeSeq: 500, queuedIds }, { live: false, limit: 2000, beforeSeq: 2_500 }]);
  });

  it('rebuilds when a longer file replaces it on the same inode (the 64-byte check)', async () => {
    const file = await writeFixture(`${requestLine(1, 'a-req')}\n${lines(2, 30, 'aaaa')}`);
    await expectSamePages([], [{ live: true, limit: 5 }]);
    const inode = fs.statSync(file).ino;
    fs.writeFileSync(file, `${requestLine(1, 'b-req')}\n${lines(2, 60, 'bbbbbbbb')}`);
    expect(fs.statSync(file).ino).toBe(inode);
    await expectSamePages([], [{ live: true, limit: 5 }, { live: true, limit: 5, beforeSeq: 10 }]);
  });

  it('rebuilds when a file with the same tail replaces it on another inode', async () => {
    const before = `${requestLine(1, 'a-req')}\n${lines(2, 30, 'same')}`;
    const file = await writeFixture(before);
    await expectSamePages([], [{ live: true, limit: 5 }]);
    const inode = fs.statSync(file, { bigint: true }).ino;
    // The same bytes where the scan ended, a different request at the start, and more after.
    fs.writeFileSync(`${file}.next`, `${before.replace('"a-req"', '"c-req"')}${lines(32, 5, 'more')}`);
    fs.renameSync(`${file}.next`, file);
    expect(fs.statSync(file, { bigint: true }).ino).not.toBe(inode);
    await expectSamePages([], [{ live: true, limit: 5 }]);
  });

  it('rebuilds when the new file id differs only past what a Number can hold, as on Windows', async () => {
    const ids = [107_241_966_128_170_273n, 107_241_966_128_170_274n];
    expect(Number(ids[0])).toBe(Number(ids[1]));
    let ino = ids[0];
    const before = `${requestLine(1, 'a-req')}\n${lines(2, 30, 'same')}`;
    const file = await writeFixture(before);
    vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await realOpen(...args);
      if (String(args[0]) !== file) return handle;
      const stat = handle.stat.bind(handle) as (opts?: { bigint?: boolean }) => Promise<fs.Stats | fs.BigIntStats>;
      (handle as unknown as { stat: unknown }).stat = async (opts?: { bigint?: boolean }) =>
        Object.assign(await stat(opts), { ino: opts?.bigint ? ino : Number(ino) });
      return handle;
    });
    const pending = async () => pendingOf((await readChatTranscriptPage(AGENT, { sessionId: 's1', limit: 5, whole: true })).fold!.pending)
      .pendingPermissions.map((e) => e.data.requestId);
    expect(await pending()).toEqual(['a-req']);
    ino = ids[1];
    fs.writeFileSync(file, `${before.replace('"a-req"', '"c-req"')}${lines(32, 5, 'more')}`);
    expect(await pending()).toEqual(['c-req']);
  });

  it('keeps the scans of the 16 files read last and drops older ones', async () => {
    const files: string[] = [];
    for (let i = 0; i < 17; i++) files.push(await writeFixture(lines(1, 3_000, 'w'.repeat(200), `lru-${i}`), `lru-${i}`));
    for (let i = 0; i < 17; i++) await readChatTranscriptPage(AGENT, { sessionId: `lru-${i}`, limit: 2, beforeSeq: 5 });
    const size = fs.statSync(files[0]).size;
    const newest = countReads(files[16]);
    await readChatTranscriptPage(AGENT, { sessionId: 'lru-16', limit: 2, beforeSeq: 5 });
    expect(newest.bytes()).toBeLessThan(size / 2);
    const oldest = countReads(files[0]);
    await readChatTranscriptPage(AGENT, { sessionId: 'lru-0', limit: 2, beforeSeq: 5 });
    expect(oldest.bytes()).toBeGreaterThanOrEqual(size);
  });
});
