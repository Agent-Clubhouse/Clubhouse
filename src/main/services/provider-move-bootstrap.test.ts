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

vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
}));

vi.mock('./agent-runtime/chat-transcript', async (original) => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(),
  chatTranscriptHead: vi.fn(async () => ({ sessionId: state.headSessionId, lastSeq: state.events.length })),
  readChatTranscript: vi.fn(async () => state.events),
}));

import {
  buildProviderMoveBootstrap,
  clearPreservedQueue,
  formatPreservedQueueChunk,
  formatPreservedQueuePrompt,
  readPreservedQueue,
  removePreservedQueueMessages,
  savePreservedQueue,
} from './provider-move-bootstrap';
import {
  clearMoveHandoff,
  MOVE_HANDOFF_FILENAME,
  writeMoveHandoff,
} from './provider-move-handoff';
import { transcriptPath } from './agent-runtime/chat-transcript';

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
    state.userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-move-bootstrap-'));
    state.headSessionId = 'sess-1';
    state.events = [];
  });

  afterEach(async () => {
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

    const prompt = formatPreservedQueuePrompt(loaded);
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
});
