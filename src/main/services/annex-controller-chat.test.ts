import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ToolCallContent } from '../../shared/chat';
import { CONTROLLER_CHAT_MAX_BYTES, controllerEventKey, type ControllerChatPage } from '../../shared/controller-chat';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-controller-chat-'));

const mocks = vi.hoisted(() => ({
  agentId: 'controller' as string | null,
  member: true,
  controller: true,
  outcome: 'allow',
  live: false,
  liveSessionId: 's' as string | null,
  grant: vi.fn(),
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => tmpRoot, isPackaged: false } }));
vi.mock('fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile) };
});
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => mocks.agentId }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => mocks.controller ? { enabled: true, agentId: 'caller' } : undefined }));
vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => mocks.member }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ decideGrant: (...args: unknown[]) => { mocks.grant(...args); return { outcome: mocks.outcome }; } }));
vi.mock('./agent-runtime', () => ({
  getAgentRuntime: () => mocks.live
    ? { kind: 'chat', isRunning: () => true, getSessionId: () => mocks.liveSessionId }
    : undefined,
}));

const realTranscript = vi.hoisted(() => ({
  readChatTranscript: undefined as unknown as typeof import('./agent-runtime/chat-transcript').readChatTranscript,
  readChatTranscriptPage: undefined as unknown as typeof import('./agent-runtime/chat-transcript').readChatTranscriptPage,
  chatTranscriptHead: undefined as unknown as typeof import('./agent-runtime/chat-transcript').chatTranscriptHead,
}));

vi.mock('./agent-runtime/chat-transcript', async (importActual) => {
  const actual = await importActual<typeof import('./agent-runtime/chat-transcript')>();
  realTranscript.readChatTranscript = actual.readChatTranscript;
  realTranscript.readChatTranscriptPage = actual.readChatTranscriptPage;
  realTranscript.chatTranscriptHead = actual.chatTranscriptHead;
  return {
    ...actual,
    readChatTranscript: vi.fn(actual.readChatTranscript),
    readChatTranscriptPage: vi.fn(actual.readChatTranscriptPage),
    readChatTranscriptAfter: vi.fn(actual.readChatTranscriptAfter),
  };
});

import {
  appendChatEvent,
  readChatTranscript,
  readChatTranscriptAfter,
  readChatTranscriptPage,
  resetTranscriptCache,
  transcriptPath,
} from './agent-runtime/chat-transcript';
import { remoteChatEvent } from './annex-chat-echo';
import { boundChatEvent } from './annex-chat-bounds';
import {
  readControllerChat,
  redactControllerChat,
  resetControllerChatReads,
  type ControllerChatResponse,
} from './annex-controller-chat';

const AGENT = 'controller';
const realOpen = vi.mocked(fsp.open).getMockImplementation()!;

const event = (seq: number, text = `Message ${seq}`, sessionId = 's'): ChatEvent => ({
  v: CHAT_CONTRACT_VERSION,
  agentId: AGENT,
  sessionId,
  seq,
  ts: seq,
  type: 'agent_message',
  data: { messageId: `m${seq}`, text },
});

/** Writes real JSONL lines into the agent's session transcript and indexes the session cleanly. */
async function writeSession(items: Array<ChatEvent | string>, sessionId = 's'): Promise<string> {
  resetTranscriptCache();
  fs.rmSync(path.join(tmpRoot, 'agent-logs'), { recursive: true, force: true });
  await appendChatEvent(event(1, 'seed', sessionId));
  const file = transcriptPath(AGENT, sessionId);
  const content = items.length
    ? `${items.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n')}\n`
    : '';
  fs.writeFileSync(file, content, 'utf-8');
  resetTranscriptCache();
  // Repair index metadata to match the fixture before any test read-byte counter attaches.
  await realTranscript.chatTranscriptHead(AGENT, sessionId);
  return file;
}

/** Writes a custom index.json alongside optional transcript file bytes to test stale/missing index cases. */
function writeIndexedSession(opts: {
  sessionId?: string;
  indexedLastSeq: number;
  indexedBytes?: number;
  fileContent?: string | null;
}): string {
  const sessionId = opts.sessionId ?? 's';
  resetTranscriptCache();
  fs.rmSync(path.join(tmpRoot, 'agent-logs'), { recursive: true, force: true });
  const file = transcriptPath(AGENT, sessionId);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  if (opts.fileContent !== null && opts.fileContent !== undefined) {
    fs.writeFileSync(file, opts.fileContent, 'utf-8');
  }
  const bytes = opts.indexedBytes ?? (opts.fileContent !== null && opts.fileContent !== undefined ? Buffer.byteLength(opts.fileContent) : 512);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    version: 1,
    currentSessionId: sessionId,
    sessions: [{ sessionId, startedAt: 1, lastActiveAt: 1, lastSeq: opts.indexedLastSeq, bytes }],
  }), 'utf-8');
  return file;
}

/** Counts real bytes read from `file` and optionally injects an EIO error on open or read. */
function countReads(file: string, fail?: { open?: boolean; read?: boolean }): { bytes: () => number; reset: () => void } {
  let bytes = 0;
  vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    if (String(args[0]) === file && fail?.open) {
      throw Object.assign(new Error('SECRET filesystem EIO details'), { code: 'EIO' });
    }
    const handle = await realOpen(...args);
    if (String(args[0]) !== file) return handle;
    const origRead = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>;
    (handle as unknown as { read: unknown }).read = async (...a: unknown[]) => {
      if (fail?.read) throw Object.assign(new Error('SECRET filesystem EIO details'), { code: 'EIO' });
      const result = await origRead(...a);
      bytes += result.bytesRead;
      return result;
    };
    return handle;
  });
  return { bytes: () => bytes, reset: () => { bytes = 0; } };
}

function clearReaderMocks(): void {
  vi.mocked(readChatTranscript).mockClear();
  vi.mocked(readChatTranscriptPage).mockClear();
  vi.mocked(readChatTranscriptAfter).mockClear();
}

function cumulativePageCalls(): number {
  return vi.mocked(readChatTranscriptPage).mock.calls.length + vi.mocked(readChatTranscriptAfter).mock.calls.length;
}

/** Exact pre-#4449 whole-transcript reference implementation for parity verification. */
function referenceProjection(events: ChatEvent[], wanted: ReadonlySet<number>): Map<number, ChatEvent> {
  if (!wanted.size) return new Map();
  const lastWanted = Math.max(...wanted);
  const newest = new Map<string, number>();
  for (const e of events) {
    const key = controllerEventKey(e);
    if (key && wanted.has(e.seq)) newest.set(key, e.seq);
  }
  const text = new Map<string, string>();
  const tools = new Map<string, ToolCallContent[]>();
  const out = new Map<number, ChatEvent>();
  for (const e of events) {
    if (e.seq > lastWanted) break;
    let projected = e;
    if (e.type === 'agent_message_chunk' || e.type === 'agent_thought_chunk'
      || e.type === 'agent_message' || e.type === 'agent_thought') {
      const thought = e.type === 'agent_thought_chunk' || e.type === 'agent_thought';
      const key = `${thought}:${e.data.messageId}`;
      const chunk = e.type.endsWith('_chunk');
      const whole = (chunk ? text.get(key) ?? '' : '') + e.data.text;
      text.set(key, whole);
      projected = { ...e, type: thought ? 'agent_thought' : 'agent_message', data: { ...e.data,
        text: newest.get(controllerEventKey(e)!) === e.seq ? whole : '',
      } } as ChatEvent;
    } else if (e.type === 'tool_call' || e.type === 'tool_call_update') {
      const previous = tools.get(e.data.toolCallId) ?? [];
      const content = e.type === 'tool_call_update' && e.data.contentMode === 'append'
        ? [...previous, ...(e.data.content ?? [])] : e.data.content ?? previous;
      const merged: ToolCallContent[] = [];
      for (const block of content) {
        const last = merged[merged.length - 1];
        if (last?.type === 'text' && block.type === 'text') merged[merged.length - 1] = { ...last, text: last.text + block.text };
        else if (last?.type === 'terminal' && block.type === 'terminal'
          && (block.command === undefined || block.command === last.command)
          && (block.cwd === undefined || block.cwd === last.cwd)) merged[merged.length - 1] = { ...last, ...block, output: last.output + block.output };
        else merged.push(block);
      }
      tools.set(e.data.toolCallId, merged);
      const latest = newest.get(controllerEventKey(e)!) === e.seq;
      projected = { ...e, data: { ...e.data, content: latest ? merged : [],
        ...(!latest && e.type === 'tool_call_update' && { rawOutput: undefined }),
        ...(e.type === 'tool_call_update' && { contentMode: 'replace' }),
      } } as ChatEvent;
    }
    if (wanted.has(e.seq)) out.set(e.seq, projected);
  }
  return out;
}

async function referenceControllerPage(query: string): Promise<ControllerChatResponse> {
  const params = new URLSearchParams(query);
  const sessionId = params.get('sessionId') ?? undefined;
  const before = params.has('beforeSeq') ? Number(params.get('beforeSeq')) : undefined;
  const after = params.has('afterSeq') ? Number(params.get('afterSeq')) : undefined;
  const limit = params.has('limit') ? Number(params.get('limit')) : 500;
  const agentId = mocks.agentId;
  const currentSessionId = mocks.live ? mocks.liveSessionId : null;
  if (!agentId) {
    const body: ControllerChatPage = {
      version: 1, agentId, sessionId: null, currentSessionId, events: [], readOnly: true,
      lastSeq: 0, nextBeforeSeq: null, nextAfterSeq: null,
    };
    return { status: 200, body };
  }
  const head = await realTranscript.chatTranscriptHead(agentId, sessionId);
  if (!head.sessionId) {
    const body: ControllerChatPage = {
      version: 1, agentId, sessionId: null, currentSessionId, events: [], readOnly: true,
      lastSeq: 0, nextBeforeSeq: null, nextAfterSeq: null,
    };
    return { status: 200, body };
  }
  const current = await realTranscript.readChatTranscript(agentId, { sessionId: head.sessionId });
  const lastSeq = current[current.length - 1]?.seq ?? 0;
  const eligible = after !== undefined && after >= lastSeq ? []
    : current.filter((e) => (before === undefined || e.seq < before) && (after === undefined || e.seq > after));
  const candidates = after === undefined ? [...eligible].reverse() : eligible;
  const batch = candidates.slice(0, limit);
  const projections = referenceProjection(current, new Set(batch.map((e) => e.seq)));
  const out: ChatEvent[] = [];
  let bytes = 4096;
  for (const e of batch) {
    const redacted = redactControllerChat(remoteChatEvent(projections.get(e.seq)!));
    const projected = redacted.type === 'tool_call' || redacted.type === 'tool_call_update'
      ? boundChatEvent(redacted, Buffer.byteLength(JSON.stringify(redacted)), { appendNote: false }) : redacted;
    const size = Buffer.byteLength(JSON.stringify(projected)) + 1;
    if (bytes + size > CONTROLLER_CHAT_MAX_BYTES) {
      if (!out.length) return { status: 413, body: { error: 'event_too_large' } };
      break;
    }
    bytes += size;
    out.push(projected);
  }
  out.sort((a, b) => a.seq - b.seq);
  const first = out[0]?.seq;
  const last = out[out.length - 1]?.seq;
  const body: ControllerChatPage = {
    version: 1, agentId, sessionId: head.sessionId, currentSessionId, events: out, readOnly: true,
    lastSeq,
    nextBeforeSeq: first !== undefined && eligible.some((e) => e.seq < first) ? first : null,
    nextAfterSeq: last !== undefined && eligible.some((e) => e.seq > last) ? last : null,
  };
  return { status: 200, body };
}

const read = (query = '', authorized = () => true, sessions = false) =>
  readControllerChat('peer', new URLSearchParams(query), sessions, authorized);
const page = async (query = '') => (await read(query)).body as ControllerChatPage;

async function expectParity(query = ''): Promise<ControllerChatPage> {
  const actual = await read(query);
  const expected = await referenceControllerPage(query);
  expect(actual, `query=${query || '(default)'}`).toEqual(expected);
  return actual.body as ControllerChatPage;
}

beforeEach(async () => {
  resetControllerChatReads();
  resetTranscriptCache();
  vi.mocked(fsp.open).mockImplementation(realOpen);
  vi.mocked(fsp.open).mockClear();
  vi.mocked(fsp.readFile).mockClear();
  mocks.agentId = AGENT;
  mocks.member = true;
  mocks.controller = true;
  mocks.outcome = 'allow';
  mocks.live = false;
  mocks.liveSessionId = 's';
  mocks.grant.mockClear();
  await writeSession([event(1), event(2), event(3), event(4)]);
  clearReaderMocks();
});

afterAll(() => {
  resetTranscriptCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('desktop controller chat', () => {
  it('reads full history and pages back without dropping or summarizing events', async () => {
    expect(await expectParity('limit=2')).toMatchObject({ readOnly: true, sessionId: 's', lastSeq: 4, nextBeforeSeq: 3, events: [event(3), event(4)] });
    expect(await expectParity('limit=2&beforeSeq=3')).toMatchObject({ nextBeforeSeq: null, events: [event(1), event(2)] });
    expect(mocks.grant).toHaveBeenCalledWith('caller@peer', 'agent.read', { kind: 'agent', agentId: 'controller' }, true);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('walks forward across large live bursts without gaps and reports the live session', async () => {
    mocks.live = true;
    expect(await expectParity('afterSeq=0&limit=2')).toMatchObject({ currentSessionId: 's', nextAfterSeq: 2, events: [event(1), event(2)] });
    expect(await expectParity('afterSeq=2&limit=2')).toMatchObject({ nextAfterSeq: null, events: [event(3), event(4)] });
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('reads only the tail when unchanged and only newly appended blocks on a poll', async () => {
    const file = await writeSession(Array.from({ length: 5000 }, (_, i) => event(i + 1, `Message ${i + 1} ${'x'.repeat(120)}`)));
    const fileSize = fs.statSync(file).size;
    clearReaderMocks();
    const io = countReads(file);

    expect(await page('limit=500')).toMatchObject({ lastSeq: 5000, nextBeforeSeq: 4501 });
    expect(io.bytes()).toBeLessThan(fileSize / 2);

    // Unchanged poll verifies file-backed lastSeq from the tail without scanning the whole file.
    io.reset();
    expect((await page('afterSeq=5000')).events).toEqual([]);
    expect(io.bytes()).toBeLessThan(fileSize / 4);

    // First active forward read warms the block scan; subsequent live appends read only new bytes + tail block.
    await appendChatEvent(event(5001, 'New message 1'));
    expect((await page('afterSeq=5000')).events).toEqual([event(5001, 'New message 1')]);
    io.reset();
    await appendChatEvent(event(5002, 'New message 2'));
    expect((await page('afterSeq=5001')).events).toEqual([event(5002, 'New message 2')]);
    expect(io.bytes()).toBeLessThan(fileSize / 2);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it.each(['duplicate', 'non-event'] as const)('preserves all rows when %s lines crowd the incremental tail', async (kind) => {
    const tail = kind === 'duplicate'
      ? [event(5), event(6), event(7), event(7), event(7)]
      : [event(5), 'not valid json', '{"v":2,"seq":6,"broken', event(6), event(7, 'foreign', 'other-session'), event(7)];
    await writeSession([event(1), event(2), event(3), event(4), ...tail]);
    clearReaderMocks();
    const result = await expectParity('afterSeq=4');
    expect(result.events).toEqual(kind === 'duplicate'
      ? [event(5), event(6), event(7), event(7), event(7)]
      : [event(5), event(6), event(7)]);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('matches whole-read parity for duplicate seqs on forward and backward cursors (Finding 1)', async () => {
    // Cold [1,2,3,3,3,3] with afterSeq=1&limit=5 must return all 5 rows.
    await writeSession([event(1), event(2), event(3), event(3), event(3), event(3)]);
    clearReaderMocks();
    const dupTail = await expectParity('afterSeq=1&limit=5');
    expect(dupTail.events).toHaveLength(5);
    expect(dupTail).toMatchObject({ lastSeq: 3, nextBeforeSeq: null, nextAfterSeq: null });
    expect(readChatTranscript).not.toHaveBeenCalled();

    // [1,2,2,3] with afterSeq=1&limit=1 must give nextAfterSeq=2 and match projection winner.
    await writeSession([event(1), event(2, 'first-2'), event(2, 'second-2'), event(3)]);
    clearReaderMocks();
    const dupForward = await expectParity('afterSeq=1&limit=1');
    expect(dupForward).toMatchObject({
      events: [event(2, 'second-2')],
      lastSeq: 3,
      nextBeforeSeq: null,
      nextAfterSeq: 2,
    });

    // [1,2,2,2] with limit=2 must give nextBeforeSeq=2; [2,2,2,2] must give nextBeforeSeq=null.
    await writeSession([event(1), event(2), event(2), event(2)]);
    clearReaderMocks();
    const dupBackward = await expectParity('limit=2');
    expect(dupBackward).toMatchObject({ events: [event(2), event(2)], lastSeq: 2, nextBeforeSeq: 2, nextAfterSeq: null });
    expect(readChatTranscript).not.toHaveBeenCalled();
    expect(cumulativePageCalls()).toBe(2); // 1 tail page + 1 strict beforeSeq=2 probe

    await writeSession([event(2), event(2), event(2), event(2)]);
    clearReaderMocks();
    const allSame = await expectParity('limit=2');
    expect(allSame).toMatchObject({ events: [event(2), event(2)], lastSeq: 2, nextBeforeSeq: null, nextAfterSeq: null });
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('matches whole-read parity for disordered rows in file order (Finding 1)', async () => {
    await writeSession([event(1), event(4), event(2), event(3), event(5)]);
    clearReaderMocks();
    const firstEligible = await expectParity('afterSeq=1&limit=1');
    expect(firstEligible).toMatchObject({
      events: [event(4)],
      lastSeq: 5,
      nextBeforeSeq: 4,
      nextAfterSeq: 4,
    });
    await expectParity('afterSeq=1&limit=2');
    await expectParity('limit=2');

    // Earlier disordered row before a monotonic tail matching afterSeq.
    await writeSession([event(1), event(4), event(2), event(3), event(3), event(5), event(6)]);
    clearReaderMocks();
    const disorderedEarlier = await expectParity('afterSeq=2&limit=1');
    expect(disorderedEarlier.events).toEqual([event(4)]);
  });

  it('preserves exact pages, cursors, and bounded cumulative work for a long transcript', async () => {
    const events = Array.from({ length: 5000 }, (_, i) => event(i + 1, `Message ${i + 1} ${'a'.repeat(100)}`));
    const file = await writeSession(events);
    const fileSize = fs.statSync(file).size;
    clearReaderMocks();
    const io = countReads(file);

    const tail = await expectParity('limit=500');
    expect(tail).toMatchObject({ lastSeq: 5000, nextBeforeSeq: 4501, nextAfterSeq: null });
    expect(io.bytes()).toBeLessThan(fileSize / 2);

    // Warm the block scan once, then verify every subsequent cursor reads only a fraction of the file.
    await expectParity('limit=500&beforeSeq=4501');
    let warmBytes = 0;
    for (const query of ['limit=500&beforeSeq=501', 'afterSeq=0&limit=500', 'afterSeq=2500&limit=500', 'afterSeq=4995&limit=500', 'afterSeq=5000']) {
      io.reset();
      const actual = await read(query);
      warmBytes += io.bytes();
      expect(actual, query).toEqual(await referenceControllerPage(query));
    }

    expect(warmBytes).toBeLessThan(fileSize * 2);
    expect(cumulativePageCalls()).toBe(7);
    for (const [, opts] of vi.mocked(readChatTranscriptPage).mock.calls) {
      expect(opts.limit).toBeLessThanOrEqual(2000);
    }
    for (const [, opts] of vi.mocked(readChatTranscriptAfter).mock.calls) {
      expect(opts.limit).toBeLessThanOrEqual(2000);
    }
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('keeps prior tool content across a repeated tool_call with content omitted and redacts across chunks (Finding 2)', async () => {
    const toolEvents: ChatEvent[] = [
      {
        ...event(1),
        type: 'tool_call',
        data: { toolCallId: 't1', kind: 'other', title: 'Run', status: 'in_progress', content: [{ type: 'text', text: 'A' }] },
      } as ChatEvent,
      {
        ...event(2),
        type: 'tool_call',
        data: { toolCallId: 't1', kind: 'other', title: 'Run', status: 'in_progress' },
      } as ChatEvent,
      {
        ...event(3),
        type: 'tool_call_update',
        data: { toolCallId: 't1', contentMode: 'append', content: [{ type: 'text', text: 'B' }] },
      } as ChatEvent,
    ];
    await writeSession(toolEvents);
    clearReaderMocks();
    for (const query of ['limit=1', 'limit=2', 'afterSeq=1', 'afterSeq=2', 'beforeSeq=4&limit=1']) {
      const res = await expectParity(query);
      const last = res.events[res.events.length - 1];
      expect(last, query).toMatchObject({ seq: 3, data: { content: [{ type: 'text', text: 'AB' }] } });
    }
    expect(readChatTranscript).not.toHaveBeenCalled();

    // Secret split across initial tool_call, omitted-content repeat tool_call, and appended update.
    await writeSession([
      {
        ...event(1),
        type: 'tool_call',
        data: { toolCallId: 't2', kind: 'other', title: 'Run', status: 'in_progress', content: [{ type: 'text', text: 'sk-abcdefghij' }] },
      } as ChatEvent,
      {
        ...event(2),
        type: 'tool_call',
        data: { toolCallId: 't2', kind: 'other', title: 'Run', status: 'in_progress' },
      } as ChatEvent,
      {
        ...event(3),
        type: 'tool_call_update',
        data: { toolCallId: 't2', contentMode: 'append', content: [{ type: 'text', text: 'klmnopqrstuv' }] },
      } as ChatEvent,
    ]);
    clearReaderMocks();
    for (const query of ['limit=1', 'afterSeq=2']) {
      const res = await expectParity(query);
      expect(res.events[0], query).toMatchObject({ seq: 3, data: { content: [{ type: 'text', text: '<redacted>' }] } });
    }

    // Duplicate seq straddling a backward context boundary must not drop earlier duplicate chunks.
    await writeSession([
      { ...event(1), type: 'agent_message', data: { messageId: 'dup', text: 'A' } } as ChatEvent,
      { ...event(2), type: 'agent_message_chunk', data: { messageId: 'dup', text: 'B' } } as ChatEvent,
      { ...event(2), type: 'agent_message_chunk', data: { messageId: 'dup', text: 'C' } } as ChatEvent,
      { ...event(3), type: 'agent_message_chunk', data: { messageId: 'dup', text: 'D' } } as ChatEvent,
    ]);
    clearReaderMocks();
    const boundary = await expectParity('limit=1');
    expect(boundary.events[0]).toMatchObject({ seq: 3, type: 'agent_message', data: { text: 'ABCD' } });
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('verifies file-backed lastSeq instead of trusting stale or missing index metadata, and returns 500 on read failure (Finding 3)', async () => {
    // Indexed at lastSeq=10, missing transcript file -> lastSeq=0 for both tail and afterSeq=10.
    writeIndexedSession({ indexedLastSeq: 10, fileContent: null });
    clearReaderMocks();
    expect(await expectParity('')).toMatchObject({ sessionId: 's', lastSeq: 0, events: [], nextBeforeSeq: null, nextAfterSeq: null });
    expect(await expectParity('afterSeq=10')).toMatchObject({ sessionId: 's', lastSeq: 0, events: [], nextBeforeSeq: null, nextAfterSeq: null });

    // Indexed at lastSeq=10, empty transcript file -> lastSeq=0.
    writeIndexedSession({ indexedLastSeq: 10, fileContent: '' });
    clearReaderMocks();
    expect(await expectParity('')).toMatchObject({ sessionId: 's', lastSeq: 0, events: [] });
    expect(await expectParity('afterSeq=10')).toMatchObject({ sessionId: 's', lastSeq: 0, events: [] });

    // Corrupt trailing row does not alter the file-backed watermark.
    await writeSession([event(1), event(2), event(3), '{"v":2,"seq":999,"type":"agent_message","data":{']);
    clearReaderMocks();
    expect(await expectParity('')).toMatchObject({ lastSeq: 3, events: [event(1), event(2), event(3)] });
    expect(await expectParity('afterSeq=3')).toMatchObject({ lastSeq: 3, events: [] });
    expect(await expectParity('afterSeq=2')).toMatchObject({ lastSeq: 3, events: [event(3)] });

    // Stale index head (lower than file, and higher than file) never short-circuits or corrupts lastSeq.
    const fiveLines = `${[event(1), event(2), event(3), event(4), event(5)].map((e) => JSON.stringify(e)).join('\n')}\n`;
    writeIndexedSession({ indexedLastSeq: 2, fileContent: fiveLines });
    clearReaderMocks();
    expect(await expectParity('afterSeq=2')).toMatchObject({ lastSeq: 5, events: [event(3), event(4), event(5)] });

    writeIndexedSession({ indexedLastSeq: 10, fileContent: fiveLines });
    clearReaderMocks();
    expect(await expectParity('afterSeq=5')).toMatchObject({ lastSeq: 5, events: [] });

    // Cold read failure on an indexed session returns 500 even when afterSeq >= indexedLastSeq.
    const failingFile = writeIndexedSession({ indexedLastSeq: 10, fileContent: fiveLines });
    countReads(failingFile, { open: true });
    expect(await read('afterSeq=10')).toEqual({ status: 500, body: { error: 'controller_chat_failed' } });
    resetTranscriptCache();
    expect(await read('')).toEqual({ status: 500, body: { error: 'controller_chat_failed' } });
  });

  it('never serves stale rows after same-seq file replacement or compaction (Finding 4)', async () => {
    const file = await writeSession([event(1, 'before-1'), event(2, 'before-2'), event(3, 'before-3')]);
    expect((await page()).events).toEqual([event(1, 'before-1'), event(2, 'before-2'), event(3, 'before-3')]);

    // Same-size, same-seq in-place replacement.
    const replaced = [event(1, 'after!-1'), event(2, 'after!-2'), event(3, 'after!-3')];
    fs.writeFileSync(file, `${replaced.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf-8');
    expect(await expectParity('')).toMatchObject({ events: replaced, lastSeq: 3 });
    expect(await expectParity('afterSeq=1&limit=2')).toMatchObject({ events: replaced.slice(1), lastSeq: 3 });
    expect(await expectParity('beforeSeq=3&limit=2')).toMatchObject({ events: replaced.slice(0, 2), lastSeq: 3 });

    // Compaction (shorter file via atomic rename to a new inode, keeping the same seqs).
    const compacted = [event(1, 'c1'), event(2, 'c2')];
    fs.writeFileSync(`${file}.next`, `${compacted.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf-8');
    fs.renameSync(`${file}.next`, file);
    expect(await expectParity('')).toMatchObject({ events: compacted, lastSeq: 2 });
    expect(await expectParity('afterSeq=0&limit=5')).toMatchObject({ events: compacted, lastSeq: 2 });
  });

  it('bounds ranged work and falls back to whole-read for an unresolved long chunk stream (Finding 5)', async () => {
    const chunks: ChatEvent[] = Array.from({ length: 4500 }, (_, i) => ({
      ...event(i + 1),
      type: 'agent_message_chunk',
      data: { messageId: 'long-stream', text: i === 0 ? 'start:' : i === 4499 ? ':end' : 'x' },
    } as ChatEvent));
    await writeSession(chunks);
    clearReaderMocks();

    const result = await expectParity('limit=1');
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      seq: 4500,
      type: 'agent_message',
      data: { text: `start:${'x'.repeat(4498)}:end` },
    });
    // Bounded to 1 initial tail page + 2 context pages, then 1 whole-read fallback.
    expect(cumulativePageCalls()).toBe(3);
    expect(readChatTranscript).toHaveBeenCalledTimes(1);
  });

  it('rate limits each peer before transcript IO', async () => {
    for (let i = 0; i < 20; i++) expect((await read()).status).toBe(200);
    const calls = cumulativePageCalls();
    expect(await read()).toMatchObject({ status: 429, body: { error: 'rate_limited' } });
    expect(cumulativePageCalls()).toBe(calls);
    expect((await readControllerChat('another-peer', new URLSearchParams(), false, () => true)).status).toBe(200);
  });

  it.each(['refuse', 'ask'])('refuses a host grant of %s before reading', async (outcome) => {
    mocks.outcome = outcome;
    expect((await read()).status).toBe(403);
    expect(cumulativePageCalls()).toBe(0);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('rejects nonmembers and unverified controller identities', async () => {
    mocks.member = false;
    expect((await read()).status).toBe(403);
    mocks.member = true;
    mocks.controller = false;
    expect((await read()).status).toBe(403);
    expect(cumulativePageCalls()).toBe(0);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('rechecks the pin/membership, host grant, and agent identity after transcript IO', async () => {
    let allowed = true;
    vi.mocked(readChatTranscriptPage).mockImplementationOnce(async (...args) => {
      allowed = false;
      return realTranscript.readChatTranscriptPage(...args);
    });
    expect((await read('', () => allowed)).status).toBe(403);

    resetControllerChatReads();
    vi.mocked(readChatTranscriptPage).mockImplementationOnce(async (...args) => {
      mocks.outcome = 'refuse';
      return realTranscript.readChatTranscriptPage(...args);
    });
    expect((await read()).status).toBe(403);

    resetControllerChatReads();
    mocks.outcome = 'allow';
    vi.mocked(readChatTranscriptPage).mockImplementationOnce(async (...args) => {
      mocks.agentId = 'other-controller';
      return realTranscript.readChatTranscriptPage(...args);
    });
    expect((await read()).status).toBe(403);
  });

  it('scrubs nested credential values, tool inputs and output text, without cutting ordinary chat', async () => {
    const secret = 'sk-abcdefghijklmnopqrstuvw';
    await writeSession([event(1, `Useful context ${secret} Bearer abcdefghijklmno`), {
      ...event(2), type: 'tool_call', data: { toolCallId: 'tool', kind: 'other', title: 'Read', status: 'completed', rawInput: { password: 'private', nested: { apiKey: 'private' } }, content: [{ type: 'text', text: 'token=private-output' }] },
    } as ChatEvent]);
    const result = JSON.stringify(await page());
    expect(result).toContain('Useful context');
    expect(result).toContain('tool_call');
    for (const value of [secret, 'abcdefghijklmno', 'private', 'private-output']) expect(result).not.toContain(value);
    expect(redactControllerChat({ inputTokens: 123, text: 'a'.repeat(5000) })).toEqual({ inputTokens: 123, text: 'a'.repeat(5000) });
  });

  it('reads saved sessions and scrubs their titles', async () => {
    await writeSession([{
      v: CHAT_CONTRACT_VERSION,
      agentId: AGENT,
      sessionId: 's',
      seq: 1,
      ts: 1,
      type: 'user_message',
      data: { messageId: 'u1', content: [{ type: 'text', text: 'token=private-value' }], source: 'user', delivery: 'prompt' },
    } as ChatEvent]);
    const res = await read('', () => true, true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sessions: [{ sessionId: 's', title: 'token=<redacted>' }] });
  });

  it('redacts credentials spanning streamed message, thought and appended tool output chunks', async () => {
    await writeSession([
      { ...event(1), type: 'agent_message_chunk', data: { messageId: 'm', text: 'Bearer abc' } },
      { ...event(2), type: 'agent_message_chunk', data: { messageId: 'm', text: 'defghi' } },
      { ...event(3), type: 'agent_thought_chunk', data: { messageId: 't', text: 'sk-abcdefghij' } },
      { ...event(4), type: 'agent_thought_chunk', data: { messageId: 't', text: 'klmnopqrstuv' } },
      { ...event(5), type: 'tool_call', data: { toolCallId: 'tool', kind: 'other', title: 'Output', status: 'in_progress', content: [{ type: 'terminal', output: 'sk-abcdefghij' }] } },
      { ...event(6), type: 'tool_call_update', data: { toolCallId: 'tool', contentMode: 'append', content: [{ type: 'terminal', output: 'klmnopqrstuv' }] } },
    ] as ChatEvent[]);
    clearReaderMocks();
    const result = await expectParity('afterSeq=1');
    expect(result.events[0]).toMatchObject({ seq: 2, type: 'agent_message', data: { text: 'Bearer <redacted>' } });
    expect(result.events.find((e) => e.seq === 4)).toMatchObject({ type: 'agent_thought', data: { text: '<redacted>' } });
    expect(result.events.find((e) => e.seq === 6)).toMatchObject({ type: 'tool_call_update', data: { contentMode: 'replace', content: [{ type: 'terminal', output: '<redacted>' }] } });
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('represents an empty conversation, and bounds failures without exporting content', async () => {
    resetTranscriptCache();
    fs.rmSync(path.join(tmpRoot, 'agent-logs'), { recursive: true, force: true });
    expect(await expectParity()).toMatchObject({ events: [], sessionId: null, lastSeq: 0, nextBeforeSeq: null, nextAfterSeq: null });

    const file = await writeSession([event(1)]);
    countReads(file, { read: true });
    expect(await read()).toEqual({ status: 500, body: { error: 'controller_chat_failed' } });
  });

  it('preserves distinct terminal command contexts when projecting output', async () => {
    await writeSession([{ ...event(1), type: 'tool_call', data: { toolCallId: 'tool', kind: 'other', title: 'Commands', status: 'completed', content: [
      { type: 'terminal', command: 'first', output: 'one' }, { type: 'terminal', command: 'second', output: 'two' },
    ] } } as ChatEvent]);
    expect((await expectParity()).events[0]).toMatchObject({ data: { content: [
      { type: 'terminal', command: 'first', output: 'one' }, { type: 'terminal', command: 'second', output: 'two' },
    ] } });
  });

  it('returns explicit failure for an oversized whole event rather than summarizing or skipping it', async () => {
    await writeSession([event(1, 'x'.repeat(8 * 1024 * 1024))]);
    expect(await read()).toEqual({ status: 413, body: { error: 'event_too_large' } });
  });

  it('keeps 500 events from a 30 KB reply streamed in 1000 chunks without quadratic body copies (P1)', async () => {
    await writeSession(Array.from({ length: 1000 }, (_, i) => ({ ...event(i + 1), type: 'agent_message_chunk', data: { messageId: 'reply', text: 'x'.repeat(30) } } as ChatEvent)));
    clearReaderMocks();
    const result = await expectParity();
    expect(result.events).toHaveLength(500);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(200_000);
    const text = result.events.filter((e) => e.type === 'agent_message').map((e) => e.data.text).filter(Boolean);
    expect(text).toEqual(['x'.repeat(30_000)]);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('shows a labeled bounded tool preview instead of 413 for 2000 appended 5 KB blocks (P1b)', async () => {
    await writeSession([
      { ...event(1), type: 'tool_call', data: { toolCallId: 'large', kind: 'other', title: 'Large output', status: 'in_progress', content: [] } } as ChatEvent,
      ...Array.from({ length: 2000 }, (_, i) => ({ ...event(i + 2), type: 'tool_call_update', data: { toolCallId: 'large', contentMode: 'append', content: [{ type: 'terminal', output: 'x'.repeat(5000) }] } } as ChatEvent)),
    ]);
    clearReaderMocks();
    const result = await read();
    expect(result.status).toBe(200);
    const value = result.body as ControllerChatPage;
    expect(value.events).toHaveLength(500);
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(1024 * 1024);
    expect(JSON.stringify(value.events[value.events.length - 1])).toContain('omitted here');
    expect(readChatTranscript).not.toHaveBeenCalled();
  });

  it('blanks every superseded per-character token prefix (P4)', async () => {
    const token = 'sk-abcdefghijklmnopqrstuvwxyz';
    await writeSession([...token].map((text, i) => ({ ...event(i + 1), type: 'agent_message_chunk', data: { messageId: 'secret', text } } as ChatEvent)));
    const value = await expectParity();
    expect(value.events.slice(0, -1).every((e) => e.type === 'agent_message' && e.data.text === '')).toBe(true);
    expect(value.events[value.events.length - 1]).toMatchObject({ data: { text: '<redacted>' } });
    expect(JSON.stringify(value)).not.toContain('sk-');
  });

  it('preserves usage tokens and turn totals as structured numeric values (P5)', async () => {
    const tokens = { input: 20, output: 10, cachedInput: 3, cacheWrite: 4, total: 30 };
    const usageEvents = [
      { ...event(1), type: 'usage', data: { scope: 'turn', tokens, costUsd: 0.2 } },
      { ...event(2), type: 'turn_ended', data: { stopReason: 'end_turn', usage: tokens, costUsd: 0.2 } },
    ] as ChatEvent[];
    await writeSession(usageEvents);
    expect((await expectParity()).events).toEqual(usageEvents);
    expect(redactControllerChat({ tokens: { password: 'secret', input: 2 }, password: ['secret text'] })).toEqual({ tokens: { password: '<redacted>', input: 2 }, password: ['secret text'] });
  });

  it.each(['limit=0', 'limit=2001', 'beforeSeq=-1', 'afterSeq=-1', 'sessionId=', 'beforeSeq=3&afterSeq=1', 'limit=1&limit=2', 'command=send'])('rejects malformed query %s', async (query) => {
    expect((await read(query)).status).toBe(400);
    expect(cumulativePageCalls()).toBe(0);
    expect(readChatTranscript).not.toHaveBeenCalled();
  });
});
