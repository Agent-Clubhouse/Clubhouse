import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { MESSAGE_SOURCES, type ChatEvent } from '../../shared/chat';
import type { ProviderMoveProvenance } from '../../shared/types';

const state = vi.hoisted(() => ({
  userData: '',
  events: [] as ChatEvent[],
  headSessionId: 'sess-1' as string | null,
}));

vi.mock('node:fs/promises', async original => {
  const real = await original<typeof import('node:fs/promises')>();
  return { ...real, default: real };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
}));

// Keep provider-move-handoff's disk/digest/formatting logic real while avoiding
// loading unrelated main-process service graphs when writing test handoffs.
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(async () => null), isSameProject: vi.fn(async () => false) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('./agent-system', () => ({ isAgentRunning: () => false, isAgentStopping: () => false }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => undefined }));
vi.mock('./helper-activity', () => ({ isHelperSpawning: () => false }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => []) }));
vi.mock('./git-service', () => ({ getGitInfo: vi.fn(async () => ({ hasGit: false, branch: '', branches: [], status: [], log: [], ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false })) }));
vi.mock('./clubhouse-owned-files', () => ({ withoutClubhouseOwnedChanges: vi.fn(async (_dir: string, status: unknown[]) => status) }));

vi.mock('./agent-runtime/chat-transcript', async (original) => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(),
  chatTranscriptHead: vi.fn(async () => ({ sessionId: state.headSessionId, lastSeq: state.events.length })),
  readChatTranscript: vi.fn(async () => state.events),
}));

import {
  buildProviderMoveBootstrap,
  buildProviderMoveProvenance,
  clearPreservedQueue,
  DEFAULT_MAX_BOOTSTRAP_CHARS,
  formatPreservedQueueChunk,
  MAX_PRESERVED_FILE_BYTES,
  preserveQueuedMessagesForMove,
  readMoveTranscriptPage,
  readPreservedQueue,
  removePreservedQueueMessages,
  savePreservedQueue,
} from './provider-move-bootstrap';
import {
  clearMoveHandoff,
  MOVE_HANDOFF_FILENAME,
  writeMoveHandoff,
} from './provider-move-handoff';
import {
  appendChatEvent,
  chatTranscriptHead,
  flushTranscript,
  readChatTranscript,
  resetTranscriptCache,
  transcriptPath,
} from './agent-runtime/chat-transcript';

function makeEvent(seq: number, type: string, data: Record<string, unknown>, sessionId = 'sess-1'): ChatEvent {
  return {
    v: 2,
    agentId: 'agent-1',
    sessionId,
    seq,
    ts: 1_700_000_000_000 + seq * 1000,
    type,
    data,
  } as unknown as ChatEvent;
}

const provenance: ProviderMoveProvenance = {
  previousProvider: 'claude-code',
  targetProvider: 'codex-cli',
  reason: 'quota_exhausted',
  movedAt: '2026-12-06T02:00:00.000Z',
  resetsAt: '2026-12-06T05:00:00.000Z',
  transcriptSessionId: 'sess-1',
  bootstrapPending: true,
};

describe('provider-move-bootstrap (#4765)', () => {
  beforeEach(async () => {
    resetTranscriptCache();
    state.userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-move-bootstrap-'));
    state.headSessionId = 'sess-1';
    state.events = [];
  });

  afterEach(async () => {
    resetTranscriptCache();
    await fsp.rm(state.userData, { recursive: true, force: true });
  });

  it('builds a deterministic, token-free bootstrap with reset notice, provenance, transcript pointer, and folded turns', async () => {
    const file = transcriptPath('agent-1', 'sess-1');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, '{"placeholder":true}\n', 'utf8');

    state.events = [
      makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Implement stage 2 provider move.' }] }),
      makeEvent(2, 'agent_thought_chunk', { messageId: 't1', text: 'internal reasoning should be omitted' }),
      makeEvent(3, 'agent_message_chunk', { messageId: 'm1', text: 'Working on ' }),
      makeEvent(4, 'agent_message_chunk', { messageId: 'm1', text: 'PR B now.' }),
      makeEvent(5, 'tool_call', { toolCallId: 'tc1', title: 'Edit src/main.ts', status: 'in_progress' }),
      makeEvent(6, 'tool_call_update', { toolCallId: 'tc1', title: 'Edit src/main.ts', status: 'completed' }),
      makeEvent(7, 'usage', { inputTokens: 100, outputTokens: 20 }),
      makeEvent(8, 'error', { message: 'Rate limit hit on previous provider.' }),
    ];

    const first = await buildProviderMoveBootstrap('agent-1', provenance);
    const second = await buildProviderMoveBootstrap('agent-1', provenance);

    expect(first).toEqual(second);
    expect(first.text).toContain('PROVIDER MOVE CONTINUITY BOOTSTRAP');
    expect(first.text).toContain('claude-code');
    expect(first.text).toContain('codex-cli');
    expect(first.text).toContain('quota_exhausted');
    expect(first.text).toContain('2026-12-06T05:00:00.000Z');
    expect(first.text).toMatch(/native.*session continuity was reset/i);
    expect(first.text).toContain('sess-1');
    expect(first.text).toContain(file);
    expect(first.text).toContain('Implement stage 2 provider move.');
    expect(first.text).toContain('Working on PR B now.');
    expect(first.text).toContain('Edit src/main.ts');
    expect(first.text).toContain('Rate limit hit on previous provider.');
    expect(first.text).not.toContain('internal reasoning should be omitted');
    expect(first.itemCount).toBe(4);
    expect(first.truncated).toBe(false);
    expect(first.sessionId).toBe('sess-1');
  });

  it('redacts known credentials and strips control characters from transcript excerpts and preserved messages', async () => {
    const fakeKey = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const fakePat = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
    state.events = [
      makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: `Use token ${fakeKey} and\x07\x1b[31m continue` }] }),
      makeEvent(2, 'agent_message', { messageId: 'm1', text: `Found ${fakePat} in logs.` }),
    ];

    const result = await buildProviderMoveBootstrap('agent-1', provenance, [
      { messageId: 'q1', source: 'mcp', queuedAt: 1000, text: `Pending secret ${fakeKey}` },
    ]);

    expect(result.text).not.toContain(fakeKey);
    expect(result.text).not.toContain(fakePat);
    expect(result.text).not.toContain('\x07');
    expect(result.text).not.toContain('\x1b');
    expect(result.text).toContain('Preserved Queued Messages');
    expect(result.preservedQueuedCount).toBe(1);
  });

  it('strictly bounds total bootstrap size, turn count, and per-item length', async () => {
    state.events = Array.from({ length: 30 }, (_, i) =>
      makeEvent(i + 1, 'user_message', { source: 'user', content: [{ type: 'text', text: `Turn ${i + 1}: ${'x'.repeat(1200)}` }] }),
    );

    const result = await buildProviderMoveBootstrap('agent-1', provenance, [], {
      maxChars: 2400,
      maxTurns: 6,
      maxEventChars: 200,
    });

    expect(result.text.length).toBeLessThanOrEqual(2400);
    expect(result.truncated).toBe(true);
    expect(result.itemCount).toBeLessThanOrEqual(6);
    expect(result.text).toContain('Turn 30:');
  });

  it('handles missing or empty transcripts gracefully', async () => {
    state.headSessionId = null;
    state.events = [];
    const result = await buildProviderMoveBootstrap('agent-1', { ...provenance, transcriptSessionId: undefined });
    expect(result.text).toContain('PROVIDER MOVE CONTINUITY BOOTSTRAP');
    expect(result.text).toMatch(/no saved chat transcript/i);
    expect(result.itemCount).toBe(0);
    expect(result.sessionId).toBeNull();
  });

  it('persists, redacts, reads, and clears preserved queued messages privately on disk', async () => {
    const fakeKey = 'sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const saved = await savePreservedQueue('agent-1', [
      { messageId: 'm1', source: 'user', queuedAt: 100, text: `First task with ${fakeKey}` },
      { messageId: 'm2', source: 'mcp', queuedAt: 200, text: 'Second queued message' },
    ]);
    expect(saved).toBe(2);

    const loaded = await readPreservedQueue('agent-1');
    expect(loaded).toHaveLength(2);
    expect(loaded[0].text).not.toContain(fakeKey);
    expect(loaded[1].text).toBe('Second queued message');

    const prompt = formatPreservedQueueChunk(loaded).text;
    expect(prompt).toContain('Second queued message');
    expect(prompt).not.toContain(fakeKey);

    await clearPreservedQueue('agent-1');
    expect(await readPreservedQueue('agent-1')).toEqual([]);
  });

  it('keeps every message source through a provider move, so a spoken message never becomes the user\'s', async () => {
    await savePreservedQueue('agent-1', MESSAGE_SOURCES.map((source, i) => ({ messageId: `m${i}`, source, queuedAt: i, text: `from ${source}` })));
    const loaded = await readPreservedQueue('agent-1');
    expect(loaded.map((m) => m.source)).toEqual([...MESSAGE_SOURCES]);
    expect(loaded.find((m) => m.text === 'from voice')?.source).toBe('voice');
  });

  it('trims oldest preserved queued messages instead of dropping all when multi-byte UTF-8 exceeds byte budget', async () => {
    const heavy = Array.from({ length: 20 }, (_, i) => ({
      messageId: `m${i + 1}`,
      source: 'user' as const,
      queuedAt: 100 + i,
      text: `msg-${i + 1}-${'🚀'.repeat(600)}`,
    }));
    const saved = await savePreservedQueue('agent-1', heavy);
    expect(saved).toBeGreaterThan(0);
    expect(saved).toBeLessThan(20);
    const loaded = await readPreservedQueue('agent-1');
    expect(loaded).toHaveLength(saved);
    expect(loaded[loaded.length - 1].messageId).toBe('m20');
  });

  describe('QA4836 owned private persistence and bounded replay', () => {
    const message = (id: string, text = 'pending work') => ({
      messageId: id,
      source: 'user' as const,
      queuedAt: 100,
      text,
    });

    it('QA4836 refuses a hard-linked predictable temp file without touching its target (H1)', async () => {
      const dir = path.dirname(transcriptPath('agent-1', 'sess-1'));
      await fsp.mkdir(dir, { recursive: true });
      const victim = path.join(state.userData, 'outside-sentinel');
      await fsp.writeFile(victim, 'ORIGINAL');
      await fsp.link(victim, path.join(dir, 'preserved-queue.json.tmp'));
      await savePreservedQueue('agent-1', [message('q1')]);
      expect(await fsp.readFile(victim, 'utf8')).toBe('ORIGINAL');
    });

    it.skipIf(process.platform === 'win32')('QA4836 keeps queue private when a regular temp file already exists (H1)', async () => {
      const dir = path.dirname(transcriptPath('agent-1', 'sess-1'));
      await fsp.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, 'preserved-queue.json.tmp');
      await fsp.writeFile(tmp, 'old');
      await fsp.chmod(tmp, 0o644);
      await savePreservedQueue('agent-1', [message('q1')]);
      expect((await fsp.stat(path.join(dir, 'preserved-queue.json'))).mode & 0o777).toBe(0o600);
    });

    it('QA4836 refuses reads and clears through a linked agent folder (H1)', async () => {
      const dir = path.dirname(transcriptPath('agent-1', 'sess-1'));
      await fsp.mkdir(path.dirname(dir), { recursive: true });
      const outside = path.join(state.userData, 'outside');
      await fsp.mkdir(outside);
      const victim = path.join(outside, 'preserved-queue.json');
      await fsp.writeFile(victim, JSON.stringify({ version: 1, messages: [message('outside', 'OUTSIDE SENTINEL')] }));
      await fsp.symlink(outside, dir, 'dir');
      const read = await readPreservedQueue('agent-1');
      await clearPreservedQueue('agent-1');
      expect({ read: read.length, exists: await fsp.stat(victim).then(() => true, () => false) }).toEqual({ read: 0, exists: true });
    });

    it('QA4836 refuses hard-linked preserved-queue.json on read, save, and clear (H1)', async () => {
      const dir = path.dirname(transcriptPath('agent-1', 'sess-1'));
      await fsp.mkdir(dir, { recursive: true });
      const victim = path.join(state.userData, 'linked-outside.json');
      await fsp.writeFile(victim, JSON.stringify({ version: 1, messages: [message('outside', 'LINKED')] }));
      await fsp.link(victim, path.join(dir, 'preserved-queue.json'));
      expect(await readPreservedQueue('agent-1')).toEqual([]);
      await clearPreservedQueue('agent-1');
      expect(await fsp.stat(path.join(dir, 'preserved-queue.json')).then(() => true, () => false)).toBe(true);
      await expect(savePreservedQueue('agent-1', [message('q1')])).rejects.toThrow();
      expect(await fsp.readFile(victim, 'utf8')).toContain('LINKED');
    });

    it('QA4836 never acknowledges queued messages omitted from a bounded replay chunk and delivers all chunks without loss (M2)', async () => {
      const messages = Array.from({ length: 20 }, (_, i) => message(`q${i}`, `QUEUE-${i}-${'x'.repeat(970)}`));
      const count = await savePreservedQueue('agent-1', messages);
      expect(count).toBe(20);
      const loaded = await readPreservedQueue('agent-1');
      const replay = await buildProviderMoveBootstrap('agent-1', provenance, loaded);
      expect(replay.preservedQueuedCount).toBeGreaterThan(0);
      expect(replay.preservedQueuedCount).toBeLessThan(20);
      expect(replay.deliveredQueuedIds).toHaveLength(replay.preservedQueuedCount);
      expect(replay.remainingQueuedCount).toBe(20 - replay.preservedQueuedCount);
      for (const id of replay.deliveredQueuedIds) {
        expect(replay.text).toContain(`QUEUE-${id.slice(1)}-`);
      }
      expect(replay.text).not.toContain('QUEUE-19-');

      // Remove only the delivered chunk and iterate remaining chunks until every message is delivered.
      const seen = new Set<string>(replay.deliveredQueuedIds);
      let left = await removePreservedQueueMessages('agent-1', replay.deliveredQueuedIds);
      expect(left).toBe(20 - replay.deliveredQueuedIds.length);
      while (left > 0) {
        const pending = await readPreservedQueue('agent-1');
        const chunk = formatPreservedQueueChunk(pending);
        expect(chunk.deliveredIds.length).toBeGreaterThan(0);
        for (const id of chunk.deliveredIds) {
          expect(chunk.text).toContain(`QUEUE-${id.slice(1)}-`);
          seen.add(id);
        }
        left = await removePreservedQueueMessages('agent-1', chunk.deliveredIds);
      }
      expect(seen.size).toBe(20);
      expect(await readPreservedQueue('agent-1')).toEqual([]);
    });
  });

  describe('move handoff delivery on wake (#5886)', () => {
    it('loads a matching verified move handoff from disk and places it prominently ahead of transcript and preserved queue', async () => {
      const written = await writeMoveHandoff(
        'agent-1',
        '/proj/demo',
        'In flight: migrating provider control.\nOpen item: verify helper branches.',
      );
      state.events = [
        makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Earlier turn content' }] }),
      ];

      const result = await buildProviderMoveBootstrap(
        'agent-1',
        { ...provenance, handoffId: written.handoff.handoffId },
        [{ messageId: 'q1', source: 'user', queuedAt: 100, text: 'Queued message after sleep' }],
      );

      expect(result.handoffId).toBe(written.handoff.handoffId);
      expect(result.handoffIncluded).toBe(true);
      expect(result.routedSummary).toContain('saved move handoff');

      const handoffIdx = result.text.indexOf('## Self-Handoff Written Before Provider Move');
      const excerptIdx = result.text.indexOf('## Recent Transcript Excerpt');
      const queueIdx = result.text.indexOf('## Preserved Queued Messages');
      expect(handoffIdx).toBeGreaterThan(0);
      expect(excerptIdx).toBeGreaterThan(handoffIdx);
      expect(queueIdx).toBeGreaterThan(excerptIdx);
      expect(result.text).toContain('In flight: migrating provider control.');
      expect(result.text).toContain('### Owned Helpers (0)');
      expect(result.text).toContain('Earlier turn content');
      expect(result.text).toContain('Queued message after sleep');

      await clearMoveHandoff('agent-1', written.handoff.handoffId);
    });

    it('fails closed when on-disk handoff is mismatched or tampered and still delivers transcript bootstrap', async () => {
      const written = await writeMoveHandoff('agent-1', '/proj/demo', 'Original handoff');

      // Mismatched handoffId -> ignored.
      const mismatched = await buildProviderMoveBootstrap('agent-1', { ...provenance, handoffId: 'different-handoff-id' });
      expect(mismatched.handoffIncluded).toBeUndefined();
      expect(mismatched.text).not.toContain('Original handoff');

      // Tampered digest on disk -> ignored.
      const file = path.join(path.dirname(transcriptPath('agent-1', 'sess-1')), MOVE_HANDOFF_FILENAME);
      await fsp.writeFile(file, JSON.stringify({ ...written.handoff, summary: 'Tampered!' }), 'utf8');
      const tampered = await buildProviderMoveBootstrap('agent-1', { ...provenance, handoffId: written.handoff.handoffId });
      expect(tampered.handoffIncluded).toBeUndefined();
      expect(tampered.text).not.toContain('Tampered!');
    });

    it('strictly bounds the formatted handoff block via maxHandoffChars', async () => {
      const written = await writeMoveHandoff('agent-1', '/proj/demo', `Detailed status: ${'item '.repeat(1200)}`);
      const result = await buildProviderMoveBootstrap(
        'agent-1',
        { ...provenance, handoffId: written.handoff.handoffId },
        [],
        { maxHandoffChars: 700 },
      );
      expect(result.handoffIncluded).toBe(true);
      expect(result.truncated).toBe(true);
      expect(result.text).toContain('…[truncated]');
    });
  });

  describe('preserved queue sanitization, fail-closed parsing, and chunk boundaries', () => {
    const queueFile = () => path.join(path.dirname(transcriptPath('agent-1', 'sess-1')), 'preserved-queue.json');

    it('skips empty writes, sanitizes blank IDs/invalid sources/non-finite timestamps, and honors exact byte budget', async () => {
      expect(await savePreservedQueue('agent-1', [])).toBe(0);
      expect(await fsp.stat(queueFile()).then(() => true, () => false)).toBe(false);

      expect(await savePreservedQueue('agent-1', [
        { messageId: 'e1', source: 'user', queuedAt: 1, text: '   \x1b[31m\x07  ' },
      ])).toBe(0);
      expect(await fsp.stat(queueFile()).then(() => true, () => false)).toBe(false);

      const before = Date.now();
      const count = await savePreservedQueue('agent-1', [
        { messageId: 'empty', source: 'user', queuedAt: 10, text: '   ' },
        { messageId: undefined as unknown as string, source: 'bogus' as unknown as 'user', queuedAt: Number.NaN, text: 'first' },
        { messageId: '  ', source: 'mcp', queuedAt: '999' as unknown as number, text: 'second' },
        { messageId: 'm3', source: 'user', queuedAt: 12345, text: 'third' },
      ]);
      const after = Date.now();
      expect(count).toBe(3);

      // Verify raw persisted JSON normalized the invalid source to 'user' before writing.
      const rawPersisted = JSON.parse(await fsp.readFile(queueFile(), 'utf8')) as { messages: Array<{ source: string }> };
      expect(rawPersisted.messages[0].source).toBe('user');

      const loaded = await readPreservedQueue('agent-1');
      expect(loaded.map((m) => ({ id: m.messageId, source: m.source, text: m.text }))).toEqual([
        { id: 'q_1', source: 'user', text: 'first' },
        { id: 'q_2', source: 'mcp', text: 'second' },
        { id: 'm3', source: 'user', text: 'third' },
      ]);
      expect(loaded[0].queuedAt).toBeGreaterThanOrEqual(before);
      expect(loaded[0].queuedAt).toBeLessThanOrEqual(after);
      expect(loaded[1].queuedAt).toBeGreaterThanOrEqual(before);
      expect(loaded[2].queuedAt).toBe(12345);

      // Exact MAX_PRESERVED_FILE_BYTES payload must be kept without dropping any message.
      const baseMessages = Array.from({ length: 32 }, (_, i) => ({
        messageId: `b${i}`,
        source: 'user' as const,
        queuedAt: 1000,
        text: 'a'.repeat(950),
      }));
      const baseLen = Buffer.byteLength(JSON.stringify({ version: 1, messages: baseMessages }), 'utf8');
      const padMsg = { messageId: 'pad', source: 'user' as const, queuedAt: 1000, text: '' };
      const overhead = Buffer.byteLength(JSON.stringify({ version: 1, messages: [...baseMessages, padMsg] }), 'utf8') - baseLen;
      const exactPad = MAX_PRESERVED_FILE_BYTES - baseLen - overhead;
      expect(exactPad).toBeGreaterThan(0);
      expect(exactPad).toBeLessThanOrEqual(1000);
      const exactList = [...baseMessages, { ...padMsg, text: 'b'.repeat(exactPad) }];
      expect(Buffer.byteLength(JSON.stringify({ version: 1, messages: exactList }), 'utf8')).toBe(MAX_PRESERVED_FILE_BYTES);
      expect(await savePreservedQueue('agent-1', exactList)).toBe(exactList.length);
    });

    it('can still prune the queue when recording the receipt alone fails (#6790)', async () => {
      const messages = ['q1', 'q2'].map(messageId => ({ messageId, source: 'user' as const, queuedAt: 1, text: messageId }));
      await savePreservedQueue('agent-1', messages);
      const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      try {
        await removePreservedQueueMessages('agent-1', ['q1'], { strict: true });
      } finally { rename.mockRestore(); }
      expect(await readPreservedQueue('agent-1', { strict: true })).toEqual([messages[1]]);
    });

    it('finishes a failed unlink from the on-disk receipt before serving a queue (#6790)', async () => {
      await savePreservedQueue('agent-1', [{ messageId: 'q1', source: 'user', queuedAt: 1, text: 'private queued text' }]);
      const unlink = vi.spyOn(fsp, 'unlink').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      try {
        await expect(removePreservedQueueMessages('agent-1', ['q1'], { strict: true })).rejects.toMatchObject({ code: 'EBUSY' });
      } finally { unlink.mockRestore(); }
      const receipt = path.join(path.dirname(queueFile()), 'preserved-queue-retired.json');
      expect(JSON.parse(await fsp.readFile(receipt, 'utf8'))).toEqual(['q1']);
      expect(await readPreservedQueue('agent-1', { strict: true })).toEqual([]);
      await expect(fsp.stat(queueFile())).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fsp.stat(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('recovers retired IDs from disk after a failed cleanup without losing the unsent tail (#6790)', async () => {
      const messages = ['q1', 'q2'].map(messageId => ({ messageId, source: 'user' as const, queuedAt: 1, text: messageId }));
      await savePreservedQueue('agent-1', messages);
      const file = queueFile();
      await fsp.rename(file, file + '.bak');
      await fsp.mkdir(file);
      await expect(removePreservedQueueMessages('agent-1', ['q1'], { strict: true })).rejects.toThrow();
      await fsp.rmdir(file);
      await fsp.rename(file + '.bak', file);
      // No in-memory retry. A new process must recover directly from the owned files.
      expect(await readPreservedQueue('agent-1', { strict: true })).toEqual([messages[1]]);
      expect(await readPreservedQueue('agent-1')).toEqual([messages[1]]);
    });

    it('distinguishes a missing queue from an unreadable file and recovers on retry (#6790)', async () => {
      const read = () => readPreservedQueue('agent-1', { strict: true });
      expect(await read()).toEqual([]);
      const messages = [{ messageId: 'm1', source: 'user' as const, queuedAt: 1, text: 'queued' }];
      await savePreservedQueue('agent-1', messages);
      const file = queueFile();
      await fsp.rename(file, file + '.bak');
      await fsp.mkdir(file);
      await expect(read()).rejects.toThrow('saved queue');
      await fsp.rmdir(file);
      await fsp.writeFile(file, '{broken');
      await expect(read()).rejects.toThrow('saved queue');
      await fsp.unlink(file);
      await fsp.rename(file + '.bak', file);
      expect(await read()).toEqual(messages);
    });

    it('fails closed on unsupported schema versions and skips malformed rows while normalizing fields on read', async () => {
      await fsp.mkdir(path.dirname(queueFile()), { recursive: true });

      await fsp.writeFile(queueFile(), JSON.stringify({ version: 2, messages: [{ messageId: 'm1', source: 'user', queuedAt: 1, text: 'hi' }] }), 'utf8');
      expect(await readPreservedQueue('agent-1')).toEqual([]);

      await fsp.writeFile(queueFile(), JSON.stringify({ version: 1, messages: 'not-an-array' }), 'utf8');
      expect(await readPreservedQueue('agent-1')).toEqual([]);

      await fsp.writeFile(queueFile(), JSON.stringify({
        version: 1,
        messages: [
          null,
          'primitive',
          { text: 123 },
          { text: '   ' },
          { messageId: 99, source: 'bogus', queuedAt: Number.POSITIVE_INFINITY, text: 'row one' },
          { messageId: 'm2', source: 'mcp', queuedAt: 777, text: 'row two' },
          { messageId: null, source: 42, queuedAt: '10', text: 'row three' },
        ],
      }), 'utf8');
      const loaded = await readPreservedQueue('agent-1');
      expect(loaded).toEqual([
        { messageId: 'q_1', source: 'user', queuedAt: 0, text: 'row one' },
        { messageId: 'm2', source: 'mcp', queuedAt: 777, text: 'row two' },
        { messageId: 'q_3', source: 'user', queuedAt: 0, text: 'row three' },
      ]);
    });

    it('handles no-op removals without rewriting or deleting unrelated queue files', async () => {
      // Corrupt file on disk -> readPreservedQueue is [], removePreservedQueueMessages must not delete it.
      await fsp.mkdir(path.dirname(queueFile()), { recursive: true });
      await fsp.writeFile(queueFile(), '{corrupt', 'utf8');
      expect(await removePreservedQueueMessages('agent-1', ['m1'])).toBe(0);
      expect(await fsp.readFile(queueFile(), 'utf8')).toBe('{corrupt');
      await fsp.unlink(queueFile());

      await savePreservedQueue('agent-1', [{ messageId: 'keep-1', source: 'user', queuedAt: 100, text: 'stay' }]);
      const beforeStat = await fsp.stat(queueFile());
      expect(await removePreservedQueueMessages('agent-1', [])).toBe(1);
      expect(await removePreservedQueueMessages('agent-1', ['non-existent'])).toBe(1);
      const afterStat = await fsp.stat(queueFile());
      expect(afterStat.ino).toBe(beforeStat.ino);
    });

    it('bounds chunks cleanly, skips empty items, marks per-item truncation, and guarantees progress on oversized first items', () => {
      expect(formatPreservedQueueChunk([
        { messageId: 'e1', source: 'user', queuedAt: 1, text: '  \x07 ' },
      ])).toEqual({ text: '', deliveredIds: [], remainingCount: 0, truncated: false });

      const clean = formatPreservedQueueChunk([
        { messageId: 'm1', source: 'user', queuedAt: 1, text: 'short item' },
      ]);
      expect(clean.truncated).toBe(false);
      expect(clean.remainingCount).toBe(0);
      expect(clean.deliveredIds).toEqual(['m1']);
      expect(clean.text).not.toContain('additional preserved queued message');

      // Single item exceeding MAX_PRESERVED_MESSAGE_CHARS (1000) still fits in default chunk budget, but marks truncated=true.
      const itemTrunc = formatPreservedQueueChunk([
        { messageId: 'big1', source: 'user', queuedAt: 1, text: 'z'.repeat(1200) },
      ]);
      expect(itemTrunc.deliveredIds).toEqual(['big1']);
      expect(itemTrunc.remainingCount).toBe(0);
      expect(itemTrunc.truncated).toBe(true);
      expect(itemTrunc.text).toContain('…[truncated]');
      expect(itemTrunc.text).not.toContain('additional preserved queued message');

      // Exact budget fit must include the item without clamping.
      const heading = ['[Q]'];
      const exactText = `${heading[0]}\n- [user] ${'a'.repeat(243)}`;
      expect(exactText.length).toBe(256);
      const exactFit = formatPreservedQueueChunk(
        [{ messageId: 'exact', source: 'user', queuedAt: 1, text: 'a'.repeat(243) }],
        256,
        heading,
      );
      expect(exactFit.text).toBe(exactText);
      expect(exactFit.truncated).toBe(false);

      // Single oversized item exceeding tight budget (256) with no second item still sets truncated=true.
      const singleClamped = formatPreservedQueueChunk([
        { messageId: 'solo', source: 'user', queuedAt: 1, text: 'w'.repeat(400) },
      ], 256, heading);
      expect(singleClamped.deliveredIds).toEqual(['solo']);
      expect(singleClamped.remainingCount).toBe(0);
      expect(singleClamped.truncated).toBe(true);
      expect(singleClamped.text.length).toBeLessThanOrEqual(256);
      expect(singleClamped.text).toContain('…[truncated]');

      // Two short items where only the first fits cleanly: first is delivered untruncated, second is deferred, truncated=true.
      const deferred = formatPreservedQueueChunk([
        { messageId: 'd1', source: 'user', queuedAt: 1, text: 'a'.repeat(120) },
        { messageId: 'd2', source: 'mcp', queuedAt: 2, text: `SECOND-DEFERRED-${'b'.repeat(150)}` },
      ], 256, heading);
      expect(deferred.deliveredIds).toEqual(['d1']);
      expect(deferred.remainingCount).toBe(1);
      expect(deferred.truncated).toBe(true);
      expect(deferred.text).not.toContain('SECOND-DEFERRED');
      expect(deferred.text).toContain('(1 additional preserved queued message(s) remain saved on disk for subsequent delivery.)');

      // Single oversized item exceeding tight budget (256) with a second item still makes forward progress.
      const clamped = formatPreservedQueueChunk([
        { messageId: 'c1', source: 'user', queuedAt: 1, text: 'w'.repeat(400) },
        { messageId: 'c2', source: 'mcp', queuedAt: 2, text: 'second' },
      ], 256, heading);
      expect(clamped.deliveredIds).toEqual(['c1']);
      expect(clamped.remainingCount).toBe(1);
      expect(clamped.truncated).toBe(true);
      expect(clamped.text.length).toBeLessThanOrEqual(256);
      expect(clamped.text).toContain('…[truncated]');
      expect(clamped.text).toContain('(1 additional preserved queued message(s) remain saved on disk for subsequent delivery.)');
    });
  });

  describe('transcript folding, option defaults, and bootstrap boundaries', () => {
    it('folds file blocks, standalone/empty assistant updates, orphan/incremental tool updates, and error events accurately', async () => {
      state.events = [
        makeEvent(1, 'user_message', {
          source: 'user',
          content: [
            { type: 'text', text: 'Check files' },
            { type: 'file', name: 'spec.md', path: '/tmp/spec.md' },
            { type: 'file', path: '/tmp/raw.ts' },
            { type: 'image', data: 'ignored' },
          ],
        }),
        makeEvent(2, 'user_message', { source: 'user', content: [{ type: 'text', text: '   ' }] }),
        makeEvent(3, 'agent_message_chunk', { messageId: 'm-clear', text: 'stale draft' }),
        makeEvent(4, 'agent_message', { messageId: 'm-clear', text: '   ' }),
        makeEvent(5, 'agent_message', { messageId: 'm-empty', text: '   ' }),
        makeEvent(6, 'agent_message_chunk', { messageId: 'm-stream', text: 'hello' }),
        makeEvent(7, 'agent_message', { messageId: 'm-standalone', text: 'final ' }),
        makeEvent(8, 'agent_message_chunk', { messageId: 'm-standalone', text: 'answer' }),
        makeEvent(9, 'tool_call', { toolCallId: 'tc-solo', title: 'Read README.md', status: 'in_progress' }),
        makeEvent(10, 'tool_call', { toolCallId: 'tc-inherit', title: 'Initial Title', status: 'in_progress' }),
        makeEvent(11, 'tool_call_update', { toolCallId: 'tc-inherit', status: 'completed' }),
        makeEvent(12, 'tool_call', { toolCallId: 'tc-rename', title: 'Old Title', status: 'in_progress' }),
        makeEvent(13, 'tool_call_update', { toolCallId: 'tc-rename', title: 'New Title', status: 'completed' }),
        makeEvent(14, 'tool_call', { toolCallId: 'tc-notitle', status: 'in_progress' }),
        makeEvent(15, 'tool_call_update', { toolCallId: 'tc-notitle', status: 'failed', error: 'disk full' }),
        makeEvent(16, 'tool_call_update', { toolCallId: 'tc-notitle' }),
        makeEvent(17, 'tool_call_update', { toolCallId: 'tc-orphan' }),
        makeEvent(18, 'tool_call_update', { toolCallId: 'tc-orphan-titled', title: 'Run tests' }),
        makeEvent(19, 'error', { message: '   ' }),
        makeEvent(20, 'error', {}),
        makeEvent(21, 'error', { message: 'fatal crash' }),
      ];

      const result = await buildProviderMoveBootstrap('agent-1', provenance);
      expect(result.text).toContain('- [user] Check files\n[file: spec.md]\n[file: /tmp/raw.ts]');
      expect(result.text).not.toContain('[file: undefined]');
      expect(result.text).not.toContain('stale draft');
      expect(result.text).toContain('- [assistant] hello');
      expect(result.text).not.toContain('undefinedhello');
      expect(result.text).toContain('- [assistant] final answer');
      expect(result.text).toContain('- [tool] Read README.md (in_progress)');
      expect(result.text).toContain('- [tool] Initial Title (completed)');
      expect(result.text).toContain('- [tool] New Title (completed)');
      expect(result.text).toContain('- [tool] tc-notitle (failed: disk full)');
      expect(result.text).toContain('- [tool] tc-orphan (in_progress)');
      expect(result.text).toContain('- [tool] Run tests (in_progress)');
      expect(result.text).toContain('- [error] fatal crash');
      expect(result.itemCount).toBe(10);
      expect(result.truncated).toBe(false);
    });

    it('handles session fallback, directory file pointers, absent resetsAt, direct moveHandoff overrides, and truncation bounds', async () => {
      // Session fallback via chatTranscriptHead when provenance.transcriptSessionId is absent.
      state.headSessionId = 'head-sess';
      state.events = [makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'only one turn' }] }, 'head-sess')];
      // Make transcriptPath a directory (not a regular file) so filePointer stays null.
      await fsp.mkdir(transcriptPath('agent-1', 'head-sess'), { recursive: true });

      vi.mocked(chatTranscriptHead).mockClear();
      vi.mocked(readChatTranscript).mockClear();
      const single = await buildProviderMoveBootstrap('agent-1', {
        ...provenance,
        transcriptSessionId: undefined,
        resetsAt: undefined,
      });
      expect(chatTranscriptHead).toHaveBeenCalledTimes(1);
      expect(readChatTranscript).toHaveBeenCalledWith('agent-1', { sessionId: 'head-sess', tail: 250 });
      expect(single.sessionId).toBe('head-sess');
      expect(single.text).toContain('- Session ID: head-sess');
      expect(single.text).toContain('- Transcript file: no saved chat transcript found');
      expect(single.text).not.toContain('quota resets at');
      expect(single.text).toContain('## Recent Transcript Excerpt (1 recent item, deterministic, bounded, redacted)');
      expect(single.text).not.toContain(', truncated)');
      expect(single.text.endsWith('\n\n')).toBe(false);
      expect(single.routedSummary).not.toContain('saved move handoff');

      // Provided transcriptSessionId skips chatTranscriptHead; null sessionId skips readChatTranscript.
      vi.mocked(chatTranscriptHead).mockClear();
      await buildProviderMoveBootstrap('agent-1', provenance);
      expect(chatTranscriptHead).not.toHaveBeenCalled();

      state.headSessionId = null;
      vi.mocked(readChatTranscript).mockClear();
      const missing = await buildProviderMoveBootstrap('agent-1', { ...provenance, transcriptSessionId: undefined });
      expect(readChatTranscript).not.toHaveBeenCalled();
      expect(missing.text).toContain('- Session ID: none recorded');
      expect(missing.text).toContain('- (no recent transcript items available)');

      // Explicit options.moveHandoff: null suppresses disk load; explicit handoff object works even without provenance.handoffId.
      const written = await writeMoveHandoff('agent-1', '/proj/demo', 'Saved handoff');
      const suppressed = await buildProviderMoveBootstrap('agent-1', { ...provenance, handoffId: written.handoff.handoffId }, [], { moveHandoff: null });
      expect(suppressed.handoffIncluded).toBeUndefined();

      const omittedNotice = await buildProviderMoveBootstrap('agent-1', provenance);
      expect(omittedNotice.handoffIncluded).toBeUndefined();

      const direct = await buildProviderMoveBootstrap('agent-1', provenance, [], { moveHandoff: written.handoff });
      expect(direct.handoffIncluded).toBe(true);
      expect(direct.text.match(/\[PROVIDER MOVE CONTINUITY BOOTSTRAP\]/g)).toHaveLength(1);

      // Handoff with omitted helpers (without summary truncation) marks bootstrap truncated=true.
      const manyHelpers = Array.from({ length: 10 }, (_, i) => ({
        helperId: `helper-${i}`,
        name: `long-helper-name-${i}-${'x'.repeat(30)}`,
        project: 'Main App',
        status: 'running',
        branch: 'feat/x',
        provider: 'codex-cli',
        model: 'gpt-5.4',
        dirty: 0,
        ahead: 0,
        behind: 0,
      }));
      const omittedHandoff = await buildProviderMoveBootstrap(
        'agent-1',
        provenance,
        [],
        { moveHandoff: { ...written.handoff, summary: 'brief', helpers: manyHelpers }, maxHandoffChars: 600 },
      );
      expect(omittedHandoff.text).toContain('omitted for size');
      expect(omittedHandoff.truncated).toBe(true);

      // Default maxTurns (12) and maxEventChars (800) apply when options are omitted.
      state.events = Array.from({ length: 14 }, (_, i) =>
        makeEvent(i + 1, 'user_message', { source: 'user', content: [{ type: 'text', text: `Msg ${i + 1}` }] }),
      );
      const defTurns = await buildProviderMoveBootstrap('agent-1', provenance);
      expect(defTurns.itemCount).toBe(12);
      expect(defTurns.truncated).toBe(true);
      expect(defTurns.text).toContain('12 recent items, deterministic, bounded, redacted, truncated)');

      // Exact maxTurns count is NOT truncated.
      state.events = [
        makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'one' }] }),
        makeEvent(2, 'user_message', { source: 'user', content: [{ type: 'text', text: 'two' }] }),
      ];
      const exactTurns = await buildProviderMoveBootstrap('agent-1', provenance, [], { maxTurns: 2 });
      expect(exactTurns.itemCount).toBe(2);
      expect(exactTurns.truncated).toBe(false);
      expect(exactTurns.text).toContain('(2 recent items, deterministic, bounded, redacted)');

      // Single event truncated by default maxEventChars (800) AND by explicit maxEventChars (100).
      state.events = [makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'k'.repeat(900) }] })];
      const eventTrunc = await buildProviderMoveBootstrap('agent-1', provenance);
      expect(eventTrunc.truncated).toBe(true);
      expect(eventTrunc.text).toContain('…[truncated]');

      state.events = [makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'k'.repeat(250) }] })];
      const explicitEventTrunc = await buildProviderMoveBootstrap('agent-1', provenance, [], { maxEventChars: 100 });
      expect(explicitEventTrunc.truncated).toBe(true);
      expect(explicitEventTrunc.text).toContain('…[truncated]');

      // Default maxChars (8000) applies when options.maxChars is omitted.
      state.events = Array.from({ length: 12 }, (_, i) =>
        makeEvent(i + 1, 'user_message', { source: 'user', content: [{ type: 'text', text: `D${i}-${'x'.repeat(750)}` }] }),
      );
      const defaultMaxCharsRes = await buildProviderMoveBootstrap('agent-1', provenance);
      expect(defaultMaxCharsRes.text.length).toBeLessThanOrEqual(DEFAULT_MAX_BOOTSTRAP_CHARS);
      expect(defaultMaxCharsRes.truncated).toBe(true);

      // Exact maxChars match on a 2-item excerpt must NOT shift or hard-truncate.
      state.events = [
        makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'first-turn' }] }),
        makeEvent(2, 'user_message', { source: 'user', content: [{ type: 'text', text: 'second-turn' }] }),
      ];
      const baselineTwo = await buildProviderMoveBootstrap('agent-1', provenance);
      const exactBudgetRes = await buildProviderMoveBootstrap('agent-1', provenance, [], { maxChars: baselineTwo.text.length });
      expect(exactBudgetRes.truncated).toBe(false);
      expect(exactBudgetRes.itemCount).toBe(2);
      expect(exactBudgetRes.text).toBe(baselineTwo.text);

      // Multi-item excerpt exceeding maxChars drops oldest items (leaving >1 or 1), and single huge item hard-clamps to maxChars.
      state.events = [
        makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: `OLD-${'a'.repeat(350)}` }] }),
        makeEvent(2, 'user_message', { source: 'user', content: [{ type: 'text', text: `MID-${'b'.repeat(350)}` }] }),
        makeEvent(3, 'user_message', { source: 'user', content: [{ type: 'text', text: `NEW-${'c'.repeat(350)}` }] }),
      ];
      const shifted = await buildProviderMoveBootstrap('agent-1', provenance, [], { maxChars: 1300 });
      expect(shifted.text.length).toBeLessThanOrEqual(1300);
      expect(shifted.truncated).toBe(true);
      expect(shifted.itemCount).toBeLessThan(3);
      expect(shifted.text).not.toContain('OLD-');
      expect(shifted.text).toContain('NEW-');
      expect(shifted.text).toContain(', truncated)');

      state.events = [makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'h'.repeat(600) }] })];
      const hardClamped = await buildProviderMoveBootstrap('agent-1', provenance, [], { maxChars: 512 });
      expect(hardClamped.text.length).toBe(512);
      expect(hardClamped.itemCount).toBe(1);
      expect(hardClamped.truncated).toBe(true);
      expect(hardClamped.text.endsWith('…[truncated]')).toBe(true);

      // Untruncated excerpt + truncated queue chunk propagates truncated=true and honors maxQueueChars.
      state.events = [makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'short' }] })];
      const queueTrunc = await buildProviderMoveBootstrap(
        'agent-1',
        provenance,
        [
          { messageId: 'q1', source: 'user', queuedAt: 1, text: 'p'.repeat(220) },
          { messageId: 'q2', source: 'user', queuedAt: 2, text: 'q'.repeat(220) },
        ],
        { maxQueueChars: 256 },
      );
      expect(queueTrunc.truncated).toBe(true);
      expect(queueTrunc.deliveredQueuedIds).toEqual(['q1']);
      expect(queueTrunc.remainingQueuedCount).toBe(1);
    });
  });

  describe('unified provenance, queue preservation, wake pointer, and transcript paging', () => {
    it('builds canonical ProviderMoveProvenance normalizing default/blank model and optional metadata', () => {
      const full = buildProviderMoveProvenance({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'auto_failover:current_quota_exhausted',
        movedAt: '2026-12-29T12:00:00.000Z',
        previousModel: '  claude-opus-4-6  ',
        previousEffort: '  high ',
        transcriptSessionId: 'sess-prior',
        resetsAt: '2026-12-29T15:00:00.000Z',
        handoffId: 'handoff-123',
      });
      expect(full).toEqual({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'auto_failover:current_quota_exhausted',
        movedAt: '2026-12-29T12:00:00.000Z',
        previousModel: 'claude-opus-4-6',
        previousEffort: 'high',
        transcriptSessionId: 'sess-prior',
        resetsAt: '2026-12-29T15:00:00.000Z',
        handoffId: 'handoff-123',
        bootstrapPending: true,
      });

      const normalized = buildProviderMoveProvenance({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_failover',
        movedAt: Date.UTC(2026, 11, 29, 12, 0, 0),
        previousModel: 'default',
        previousEffort: '   ',
        transcriptSessionId: '',
        resetsAt: null,
        handoffId: undefined,
      });
      expect(normalized).toEqual({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_failover',
        movedAt: '2026-12-29T12:00:00.000Z',
        bootstrapPending: true,
      });
      expect('previousModel' in normalized).toBe(false);
      expect('previousEffort' in normalized).toBe(false);
      expect('transcriptSessionId' in normalized).toBe(false);
      expect('resetsAt' in normalized).toBe(false);
      expect('handoffId' in normalized).toBe(false);

      const upperDefault = buildProviderMoveProvenance({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_failover',
        movedAt: '2026-12-29T12:00:00.000Z',
        previousModel: '  DEFAULT ',
      });
      expect('previousModel' in upperDefault).toBe(false);

      // Out-of-range finite numeric movedAt falls back safely to current ISO timestamp; string movedAt is sanitized.
      const outOfRange = buildProviderMoveProvenance({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_failover',
        movedAt: 1e20,
      });
      expect(Number.isNaN(Date.parse(outOfRange.movedAt))).toBe(false);

      const sanitizedMovedAt = buildProviderMoveProvenance({
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_failover',
        movedAt: '2026-12-29T12:00:00.000Z\x07\x1b[31m',
      });
      expect(sanitizedMovedAt.movedAt).toBe('2026-12-29T12:00:00.000Z');
    });

    it('merges and deduplicates preserved queued messages in order and enforces strictCount when requested', async () => {
      const fakeKey = 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
      await savePreservedQueue('agent-1', [
        { messageId: 'm1', source: 'user', queuedAt: 100, text: 'First prior message' },
        { messageId: 'm2', source: 'mcp', queuedAt: 200, text: 'Second prior message' },
      ]);

      const merged = await preserveQueuedMessagesForMove('agent-1', [
        { messageId: 'm2', source: 'mcp', queuedAt: 200, text: 'Duplicate m2 should not repeat' },
        { messageId: 'm3', source: 'user', queuedAt: 300, text: `Third with ${fakeKey}` },
      ]);
      expect(merged.priorQueue.map((m) => m.messageId)).toEqual(['m1', 'm2']);
      expect(merged.totalCount).toBe(3);
      expect(merged.savedCount).toBe(3);

      const loaded = await readPreservedQueue('agent-1');
      expect(loaded.map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);
      expect(loaded[1].text).toBe('Second prior message');
      expect(loaded[2].text).not.toContain(fakeKey);

      // Empty newlyFrozen preserves existing queue without failing.
      const noop = await preserveQueuedMessagesForMove('agent-1', []);
      expect(noop.priorQueue.map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);
      expect(noop.savedCount).toBe(3);
      expect(noop.totalCount).toBe(3);

      // Strict count throws BEFORE writing disk when byte budget trims messages or an empty item would be dropped,
      // leaving existing preserved-queue.json completely untouched.
      const beforeReject = await readPreservedQueue('agent-1');
      const oversized = Array.from({ length: 40 }, (_, i) => ({
        messageId: `big-${i}`,
        source: 'user' as const,
        queuedAt: 400 + i,
        text: `payload-${i}-${'x'.repeat(950)}`,
      }));
      await expect(preserveQueuedMessagesForMove('agent-1', oversized, { strictCount: true })).rejects.toThrow();
      expect(await readPreservedQueue('agent-1')).toEqual(beforeReject);
      expect((await readPreservedQueue('agent-1')).map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);

      await expect(preserveQueuedMessagesForMove('agent-1', [
        { messageId: 'empty-strict', source: 'user', queuedAt: 999, text: '   \x07  ' },
      ], { strictCount: true })).rejects.toThrow();
      expect(await readPreservedQueue('agent-1')).toEqual(beforeReject);
    });

    it('includes read_move_transcript wake guidance only when a saved sessionId exists', async () => {
      state.events = [
        makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Continue review' }] }),
      ];
      const withSession = await buildProviderMoveBootstrap('agent-1', provenance);
      expect(withSession.text).toContain(
        '- To read and summarize earlier context from this saved session, call read_move_transcript (optionally with sessionId and beforeSeq to page backward).',
      );

      state.headSessionId = null;
      state.events = [];
      const withoutSession = await buildProviderMoveBootstrap('agent-1', { ...provenance, transcriptSessionId: undefined });
      expect(withoutSession.text).not.toContain('read_move_transcript');
    });

    it('paginates folded, sanitized, redacted transcript pages backward without skipping or repeating items', async () => {
      const fakePat = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
      const session = 'sess-paged';
      const events: ChatEvent[] = [
        makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Turn 1 prompt' }] }, session),
        makeEvent(2, 'agent_thought_chunk', { messageId: 't1', text: 'private thought ignored' }, session),
        makeEvent(3, 'agent_message_chunk', { messageId: 'a1', text: 'Turn 1 ' }, session),
        makeEvent(4, 'agent_message_chunk', { messageId: 'a1', text: `reply with ${fakePat} and\x07\x1b[31m alert` }, session),
        makeEvent(5, 'tool_call', { toolCallId: 'tc1', title: 'Run tests', status: 'in_progress' }, session),
        makeEvent(6, 'tool_call_update', { toolCallId: 'tc1', title: 'Run tests', status: 'completed' }, session),
        makeEvent(7, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Turn 2 prompt' }] }, session),
        makeEvent(8, 'agent_message', { messageId: 'a2', text: 'Turn 2 reply' }, session),
        makeEvent(9, 'error', { message: 'Quota exhausted at 100%' }, session),
      ];
      for (const ev of events) await appendChatEvent(ev);
      await flushTranscript('agent-1');

      const page1 = await readMoveTranscriptPage('agent-1', { sessionId: session, limit: 2 });
      expect(page1.sessionId).toBe(session);
      expect(page1.hasMore).toBe(true);
      expect(page1.truncated).toBe(false);
      expect(page1.items).toEqual([
        { seq: 8, kind: 'assistant', text: 'Turn 2 reply' },
        { seq: 9, kind: 'error', text: 'Quota exhausted at 100%' },
      ]);
      expect(page1.nextBeforeSeq).toBe(8);

      const page2 = await readMoveTranscriptPage('agent-1', { sessionId: session, beforeSeq: page1.nextBeforeSeq!, limit: 2 });
      expect(page2.hasMore).toBe(true);
      expect(page2.items).toEqual([
        { seq: 5, kind: 'tool', text: 'Run tests (completed)' },
        { seq: 7, kind: 'user', text: 'Turn 2 prompt' },
      ]);
      expect(page2.nextBeforeSeq).toBe(5);

      const page3 = await readMoveTranscriptPage('agent-1', { sessionId: session, beforeSeq: page2.nextBeforeSeq!, limit: 2 });
      expect(page3.hasMore).toBe(false);
      expect(page3.nextBeforeSeq).toBeNull();
      expect(page3.items).toHaveLength(2);
      expect(page3.items[0]).toEqual({ seq: 1, kind: 'user', text: 'Turn 1 prompt' });
      expect(page3.items[1].seq).toBe(3);
      expect(page3.items[1].kind).toBe('assistant');
      expect(page3.items[1].text).toContain('Turn 1 reply with');
      expect(page3.items[1].text).not.toContain(fakePat);
      expect(page3.items[1].text).not.toContain('\x07');
      expect(page3.items[1].text).not.toContain('\x1b');
      expect(page3.items.map((i) => i.text).join(' ')).not.toContain('private thought ignored');
    });

    it('strictly scopes readMoveTranscriptPage to agentId, rejects traversal/foreign sessions, and enforces char bounds', async () => {
      const ownSession = 'own-sess';
      const otherSession = 'other-agent-sess';
      await appendChatEvent(makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: `Item 1 ${'a'.repeat(400)}` }] }, ownSession));
      await appendChatEvent(makeEvent(2, 'user_message', { source: 'user', content: [{ type: 'text', text: `Item 2 ${'b'.repeat(400)}` }] }, ownSession));
      await flushTranscript('agent-1');

      const foreignEvent = {
        ...makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Secret from agent-2' }] }, otherSession),
        agentId: 'agent-2',
      };
      await appendChatEvent(foreignEvent);
      await flushTranscript('agent-2');

      // Foreign session belonging to agent-2 cannot be read by agent-1.
      const foreign = await readMoveTranscriptPage('agent-1', { sessionId: otherSession });
      expect(foreign).toEqual({ sessionId: null, items: [], hasMore: false, nextBeforeSeq: null, truncated: false });

      // Path traversal and control characters in sessionId are rejected.
      for (const bad of ['', '   ', '../agent-2/other-agent-sess', 'a/b', 'a\\b', 'sess\x00id', 'x'.repeat(129)]) {
        const res = await readMoveTranscriptPage('agent-1', { sessionId: bad });
        expect(res, `sessionId=${JSON.stringify(bad)}`).toEqual({
          sessionId: null, items: [], hasMore: false, nextBeforeSeq: null, truncated: false,
        });
      }

      // maxChars clamps returned page and sets hasMore + nextBeforeSeq so dropped items can be paged.
      const bounded = await readMoveTranscriptPage('agent-1', { sessionId: ownSession, maxChars: 512, maxEventChars: 500 });
      expect(bounded.items).toHaveLength(1);
      expect(bounded.items[0].seq).toBe(2);
      expect(bounded.items[0].text.length).toBeLessThanOrEqual(512);
      expect(bounded.hasMore).toBe(true);
      expect(bounded.nextBeforeSeq).toBe(2);
      expect(bounded.truncated).toBe(true);

      const older = await readMoveTranscriptPage('agent-1', {
        sessionId: ownSession, beforeSeq: bounded.nextBeforeSeq!, maxChars: 512, maxEventChars: 500,
      });
      expect(older.items).toHaveLength(1);
      expect(older.items[0].seq).toBe(1);
      expect(older.hasMore).toBe(false);
      expect(older.nextBeforeSeq).toBeNull();

      // Default session fallback via chatTranscriptHead when sessionId is omitted.
      state.headSessionId = ownSession;
      const fallback = await readMoveTranscriptPage('agent-1');
      expect(fallback.sessionId).toBe(ownSession);
      expect(fallback.items).toHaveLength(2);
    });

    it('keeps a streamed assistant message intact across raw-event page boundaries and degrades cleanly on edge inputs', async () => {
      const session = 'sess-streamed';
      await appendChatEvent(makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: 'First question' }] }, session));
      // 260 streaming chunks (> READ_TRANSCRIPT_PAGE_MIN_RAW = 250) belonging to a single assistant message (~780 chars).
      for (let i = 0; i < 260; i++) {
        await appendChatEvent(makeEvent(i + 2, 'agent_message_chunk', { messageId: 'stream-1', text: i === 0 ? 'START:' : i === 259 ? ':END' : 'aaa' }, session));
      }
      await flushTranscript('agent-1');

      const newest = await readMoveTranscriptPage('agent-1', { sessionId: session, limit: 1, maxEventChars: 2000 });
      expect(newest.items).toHaveLength(1);
      expect(newest.items[0].seq).toBe(2);
      expect(newest.items[0].kind).toBe('assistant');
      expect(newest.items[0].text.startsWith('START:')).toBe(true);
      expect(newest.items[0].text.endsWith(':END')).toBe(true);
      expect(newest.hasMore).toBe(true);
      expect(newest.nextBeforeSeq).toBe(2);

      const previous = await readMoveTranscriptPage('agent-1', { sessionId: session, beforeSeq: newest.nextBeforeSeq!, limit: 1 });
      expect(previous.items).toEqual([{ seq: 1, kind: 'user', text: 'First question' }]);
      expect(previous.hasMore).toBe(false);
      expect(previous.nextBeforeSeq).toBeNull();

      // Single item exceeding tight maxChars (512) is clamped and still makes forward progress.
      const singleClamped = await readMoveTranscriptPage('agent-1', { sessionId: session, limit: 1, maxChars: 512, maxEventChars: 800 });
      expect(singleClamped.items).toHaveLength(1);
      expect(singleClamped.items[0].text.length).toBeLessThanOrEqual(512);
      expect(singleClamped.truncated).toBe(true);
      expect(singleClamped.hasMore).toBe(true);

      // Unsafe agentId and invalid beforeSeq degrade cleanly without throwing.
      expect(await readMoveTranscriptPage('../escape', { sessionId: session })).toEqual({
        sessionId: null, items: [], hasMore: false, nextBeforeSeq: null, truncated: false,
      });
      expect(await readMoveTranscriptPage('agent-1', { sessionId: session, beforeSeq: 0 })).toEqual({
        sessionId: session, items: [], hasMore: false, nextBeforeSeq: null, truncated: false,
      });
      expect(await readMoveTranscriptPage('agent-1', { sessionId: session, beforeSeq: Number.NaN })).toEqual({
        sessionId: session, items: [], hasMore: false, nextBeforeSeq: null, truncated: false,
      });
    });

    it('handles 4,000 streamed assistant chunks in linear time without redacting per chunk and scopes truncated to kept items', async () => {
      const session = 'sess-4k-chunks';
      const fakeKey = 'sk-ant-api03-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
      // Older item that exceeds maxEventChars (200), followed by a 4,000-chunk assistant reply and a short newest turn.
      await appendChatEvent(makeEvent(1, 'user_message', { source: 'user', content: [{ type: 'text', text: `OLD-${'z'.repeat(400)}` }] }, session));
      for (let i = 0; i < 3998; i++) {
        const chunk = i === 0 ? `HEAD:${fakeKey}:` : `chunk-${String(i).padStart(4, '0')}-abcdef `;
        await appendChatEvent(makeEvent(i + 2, 'agent_message_chunk', { messageId: 'big-stream', text: chunk }, session));
      }
      await appendChatEvent(makeEvent(4000, 'user_message', { source: 'user', content: [{ type: 'text', text: 'Short final turn' }] }, session));
      await flushTranscript('agent-1');

      // Page containing only the short newest item must report truncated: false even though older items exceed maxEventChars.
      const newestOnly = await readMoveTranscriptPage('agent-1', { sessionId: session, limit: 1, maxEventChars: 200 });
      expect(newestOnly.items).toEqual([{ seq: 4000, kind: 'user', text: 'Short final turn' }]);
      expect(newestOnly.hasMore).toBe(true);
      expect(newestOnly.nextBeforeSeq).toBe(4000);
      expect(newestOnly.truncated).toBe(false);

      // Reading the 4,000-chunk assistant reply must finish quickly in linear time and redact the secret.
      const t0 = performance.now();
      const streamedPage = await readMoveTranscriptPage('agent-1', {
        sessionId: session, beforeSeq: newestOnly.nextBeforeSeq!, limit: 1, maxEventChars: 200,
      });
      const elapsedMs = performance.now() - t0;

      expect(streamedPage.items).toHaveLength(1);
      expect(streamedPage.items[0].seq).toBe(2);
      expect(streamedPage.items[0].kind).toBe('assistant');
      expect(streamedPage.items[0].text).toContain('HEAD:');
      expect(streamedPage.items[0].text).not.toContain(fakeKey);
      expect(streamedPage.items[0].text.length).toBeLessThanOrEqual(200);
      expect(streamedPage.truncated).toBe(true);
      expect(streamedPage.hasMore).toBe(true);
      expect(streamedPage.nextBeforeSeq).toBe(2);
      expect(elapsedMs).toBeLessThan(2_000);
    });
  });
});
