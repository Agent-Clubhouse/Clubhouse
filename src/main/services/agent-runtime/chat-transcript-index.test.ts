import { afterAll, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEvent } from '../../../shared/chat';
import {
  appendChatEvent, chatTranscriptHead, flushTranscript, listChatSessions, readChatTranscript,
  resetTranscriptCache, transcriptPath,
} from './chat-transcript';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-index-'));
vi.mock('electron', () => ({ app: { getPath: () => root } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  resetTranscriptCache({ crash: true });
  vi.useRealTimers();
  fs.rmSync(path.join(root, 'agent-logs'), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const agentId = 'history';
const indexFile = path.join(path.dirname(transcriptPath(agentId, 'one')), 'index.json');
function chunk(sessionId: string, seq: number, ts: number): ChatEvent {
  return {
    v: CHAT_CONTRACT_VERSION, agentId, sessionId, seq, ts, type: seq % 2 ? 'agent_message_chunk' : 'agent_thought_chunk',
    data: { messageId: 'm', text: 'hello 🌿' },
  };
}
function start(id: string, seq: number, ts: number): ChatEvent {
  return { ...chunk(id, seq, ts), type: 'session_started', data: {
    driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/project', resumed: seq > 1, capabilities: MINIMAL_CHAT_CAPABILITIES,
  } };
}

it('keeps the most recent start distinct from the last writer and prefers the later row on ties', async () => {
  for (const [event, current] of [
    [start('a', 1, 10), 'a'],
    [chunk('b', 1, 20), 'b'], // a first event supplies the start until the first marker
    [start('b', 2, 5), 'a'],
    [start('b', 3, 10), 'b'],
    [start('a', 2, 10), 'b'],
    [chunk('a', 3, 50), 'b'],
    [{ ...chunk('a', 4, 60), type: 'session_ended', data: { reason: 'stopped' } }, 'b'],
    [start('a', 5, 30), 'a'],
    [start('a', 6, 1), 'a'],
    [chunk('b', 4, 80), 'a'],
  ] as const) {
    await appendChatEvent(event);
    expect((await chatTranscriptHead(agentId)).sessionId).toBe(current);
  }
  expect((await listChatSessions(agentId)).map((s) => s.sessionId)).toEqual(['b', 'a']);
  resetTranscriptCache();
  expect(await chatTranscriptHead(agentId)).toEqual({ sessionId: 'a', lastSeq: 6 });
  expect(await chatTranscriptHead(agentId, 'b')).toEqual({ sessionId: 'b', lastSeq: 4 });
});

it('streams a burst without sorting the session history or scanning it for every chunk', async () => {
  for (let i = 0; i < 20; i++) await appendChatEvent(start('saved.' + i, 1, i));
  const events = Array.from({ length: 64 }, (_, i) => chunk('saved.18', i + 2, 30 + i));
  await flushTranscript(agentId);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sorts = vi.spyOn(Array.prototype, 'sort');
  const finds = vi.spyOn(Array.prototype, 'find');
  for (const event of events) await appendChatEvent(event);
  await flushTranscript(agentId);
  const histories = (calls: unknown[]) => calls.filter((rows) =>
    Array.isArray(rows) && rows.length === 20 && rows[0]?.sessionId?.startsWith('saved.'));
  const counts = { sorts: histories(sorts.mock.contexts).length, finds: histories(finds.mock.contexts).length };
  vi.restoreAllMocks();
  expect(counts.sorts).toBe(0);
  expect(counts.finds).toBeLessThanOrEqual(1);
  expect(await chatTranscriptHead(agentId)).toEqual({ sessionId: 'saved.19', lastSeq: 1 });
  expect((await readChatTranscript(agentId, { sessionId: 'saved.18' })).slice(1)).toEqual(events);
});

it('selects once per bulk pass across interleaved legacy history and a later crash repair', async () => {
  const legacy = transcriptPath(agentId);
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const rows = [start('a', 1, 2), start('b', 1, 2), chunk('b', 2, 8), start('a', 2, 5), chunk('b', 3, 9)];
  fs.writeFileSync(legacy, rows.map((event) => JSON.stringify(event)).join('\n') + '\n');
  const sorts = vi.spyOn(Array.prototype, 'sort');
  const migrated = await chatTranscriptHead(agentId);
  resetTranscriptCache();
  const extra = [chunk('b', 4, 10), start('b', 5, 5), chunk('b', 6, 11)];
  fs.appendFileSync(transcriptPath(agentId, 'b'), extra.map((event) => JSON.stringify(event)).join('\n'));
  const repaired = await chatTranscriptHead(agentId);
  const count = sorts.mock.contexts.filter((rows) => Array.isArray(rows) && rows[0]?.sessionId).length;
  sorts.mockRestore();
  expect(count).toBeLessThanOrEqual(3); // staged index, first load, restart
  expect(migrated).toEqual({ sessionId: 'a', lastSeq: 2 });
  expect(repaired).toEqual({ sessionId: 'b', lastSeq: 6 });
  expect(await readChatTranscript(agentId)).toEqual([...rows.filter((e) => e.sessionId === 'b'), ...extra]);
});

it('encodes each stored session name once when checking unchanged files after a restart', async () => {
  for (let i = 0; i < 20; i++) await appendChatEvent(chunk('saved./%' + i, 1, i));
  await flushTranscript(agentId);
  const before = fs.readFileSync(indexFile, 'utf8');
  resetTranscriptCache();
  const encode = vi.spyOn(globalThis, 'encodeURIComponent');
  const head = await chatTranscriptHead(agentId);
  const calls = encode.mock.calls.filter(([id]) => String(id).startsWith('saved./%')).length;
  encode.mockRestore();
  expect(head).toEqual({ sessionId: 'saved./%19', lastSeq: 1 });
  expect(fs.readFileSync(indexFile, 'utf8')).toBe(before);
  expect(calls).toBeLessThanOrEqual(20);
});

it('keeps first-match byte accounting for duplicate rows, including a buffered write and repair', async () => {
  await appendChatEvent(chunk('one', 1, 1));
  await flushTranscript(agentId);
  resetTranscriptCache();
  const saved = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const next = chunk('one', 2, 2);
  // Only the second row already claims the final size. Repair must still scan the file.
  const bytes = saved.sessions[0].bytes + Buffer.byteLength(JSON.stringify(next) + '\n');
  const duplicate = { ...saved.sessions[0], lastSeq: 500, bytes };
  saved.sessions.push(duplicate);
  fs.writeFileSync(indexFile, JSON.stringify(saved));
  await appendChatEvent(next);
  resetTranscriptCache();
  const raw = fs.readFileSync(indexFile, 'utf8');
  const [first, second] = JSON.parse(raw).sessions;
  expect(first).toMatchObject({ lastSeq: 2, bytes: fs.statSync(transcriptPath(agentId, 'one')).size });
  expect(second).toEqual(duplicate);
  fs.writeFileSync(indexFile, JSON.stringify(saved));
  expect(await chatTranscriptHead(agentId)).toEqual({ sessionId: 'one', lastSeq: 2 });
  expect(fs.readFileSync(indexFile, 'utf8')).toBe(raw);
});
