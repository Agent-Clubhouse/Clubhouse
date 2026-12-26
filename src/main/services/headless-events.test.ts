import type { ChildProcess } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HeadlessSession } from './headless-session';
import { HeadlessUsageAccumulator } from './headless-usage';
import type { StreamJsonEvent } from './jsonl-parser';
import { mapToHookEvent, noteRawEvent, resultOutcome, runDiagnostics } from './headless-events';

function makeSession(overrides: Partial<HeadlessSession> = {}): HeadlessSession {
  return {
    process: { pid: 5555 } as unknown as ChildProcess,
    agentId: 'agent-1',
    outputKind: 'stream-json',
    parser: null,
    normalizeEvent: null,
    transcript: [],
    transcriptLines: [],
    transcriptEventSizes: [],
    transcriptBytes: 0,
    transcriptEvicted: false,
    totalTranscriptEvents: 0,
    totalTranscriptBytesWritten: 0,
    transcriptPath: '/tmp/transcript.jsonl',
    startedAt: 1_000,
    turn: { agentId: 'agent-1', ended: false },
    usage: new HeadlessUsageAccumulator(),
    rawEventTypes: new Map(),
    nextLiveReportMs: 60_000,
    ...overrides,
  };
}

describe('headless-events', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('runDiagnostics', () => {
    it('computes distinct elapsed timings and exposes only safe diagnostic fields', () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);

      const session = makeSession({
        agentId: 'agent-diag',
        startedAt: 2_000,
        lastOutputAt: 6_500,
        resultSeenAt: 9_200,
        totalTranscriptEvents: 14,
        transcript: [{ type: 'assistant', result: 'secret output' }],
        rawEventTypes: new Map([
          ['assistant', 5],
          ['result', 1],
        ]),
      });

      const diag = runDiagnostics(session);
      expect(diag).toEqual({
        agentId: 'agent-diag',
        pid: 5555,
        runMs: 8_000,
        msSinceLastEvent: 3_500,
        resultSeen: true,
        msSinceResult: 800,
        events: 14,
        rawEventTypes: { assistant: 5, result: 1 },
      });
      expect(Object.keys(diag).sort()).toEqual([
        'agentId',
        'events',
        'msSinceLastEvent',
        'msSinceResult',
        'pid',
        'rawEventTypes',
        'resultSeen',
        'runMs',
      ]);
    });

    it('reports null intervals independently for lastOutputAt vs resultSeenAt, and treats epoch 0 timestamps as defined', () => {
      vi.useFakeTimers();
      vi.setSystemTime(5_000);

      const outputOnly = makeSession({
        startedAt: 1_500,
        lastOutputAt: 4_000,
        resultSeenAt: undefined,
      });
      expect(runDiagnostics(outputOnly)).toEqual({
        agentId: 'agent-1',
        pid: 5555,
        runMs: 3_500,
        msSinceLastEvent: 1_000,
        resultSeen: false,
        msSinceResult: null,
        events: 0,
        rawEventTypes: {},
      });

      const resultOnly = makeSession({
        startedAt: 1_500,
        lastOutputAt: undefined,
        resultSeenAt: 4_200,
      });
      expect(runDiagnostics(resultOnly)).toEqual({
        agentId: 'agent-1',
        pid: 5555,
        runMs: 3_500,
        msSinceLastEvent: null,
        resultSeen: true,
        msSinceResult: 800,
        events: 0,
        rawEventTypes: {},
      });

      const epochZero = makeSession({
        startedAt: 0,
        lastOutputAt: 0,
        resultSeenAt: 0,
      });
      expect(runDiagnostics(epochZero)).toEqual({
        agentId: 'agent-1',
        pid: 5555,
        runMs: 5_000,
        msSinceLastEvent: 5_000,
        resultSeen: true,
        msSinceResult: 5_000,
        events: 0,
        rawEventTypes: {},
      });
    });
  });

  describe('noteRawEvent', () => {
    it('counts raw event types, keeps empty strings distinct, and buckets non-string or nullish events under (none)', () => {
      const session = makeSession();

      noteRawEvent(session, { type: 'assistant' });
      noteRawEvent(session, { type: 'assistant' });
      noteRawEvent(session, { type: '' });
      noteRawEvent(session, {} as StreamJsonEvent);
      noteRawEvent(session, { type: 42 as unknown as string });
      noteRawEvent(session, null as unknown as StreamJsonEvent);

      expect(Object.fromEntries(session.rawEventTypes)).toEqual({
        assistant: 2,
        '': 1,
        '(none)': 3,
      });
    });

    it('keeps 48-char event types intact and truncates longer types at 48 chars', () => {
      const session = makeSession();
      const exact48 = 'x'.repeat(48);
      const longA = `${'a'.repeat(48)}XYZ`;
      const longB = `${'a'.repeat(48)}123`;

      noteRawEvent(session, { type: exact48 });
      noteRawEvent(session, { type: longA });
      noteRawEvent(session, { type: longB });

      expect(session.rawEventTypes.get(exact48)).toBe(1);
      expect(session.rawEventTypes.get('a'.repeat(48))).toBe(2);
      expect(session.rawEventTypes.size).toBe(2);
    });

    it('caps distinct event types at 32, keeps counting known keys, and buckets new keys under (other)', () => {
      const session = makeSession();
      for (let i = 0; i < 32; i++) {
        noteRawEvent(session, { type: `ev-${i}` });
      }
      expect(session.rawEventTypes.size).toBe(32);
      expect(session.rawEventTypes.has('ev-31')).toBe(true);
      expect(session.rawEventTypes.has('(other)')).toBe(false);

      noteRawEvent(session, { type: 'ev-0' });
      expect(session.rawEventTypes.get('ev-0')).toBe(2);
      expect(session.rawEventTypes.has('(other)')).toBe(false);

      noteRawEvent(session, { type: 'ev-32' });
      noteRawEvent(session, { type: 'ev-33' });
      expect(session.rawEventTypes.get('(other)')).toBe(2);
      expect(session.rawEventTypes.has('ev-32')).toBe(false);
    });
  });

  describe('resultOutcome', () => {
    it('classifies cancelled as interrupted even when is_error is true', () => {
      expect(resultOutcome({ type: 'result', subtype: 'cancelled' })).toBe('interrupted');
      expect(resultOutcome({ type: 'result', subtype: 'cancelled', is_error: true })).toBe('interrupted');
    });

    it('classifies strict is_error === true or error-prefixed subtype as failed, not mid-string error', () => {
      expect(resultOutcome({ type: 'result', is_error: true })).toBe('failed');
      expect(resultOutcome({ type: 'result', subtype: 'error' })).toBe('failed');
      expect(resultOutcome({ type: 'result', subtype: 'error_max_turns' })).toBe('failed');
      expect(resultOutcome({ type: 'result', subtype: 'not_an_error' })).toBe('completed');
      expect(resultOutcome({ type: 'result', is_error: 'true' as unknown as boolean })).toBe('completed');
    });

    it('classifies normal or non-string subtype results as completed', () => {
      expect(resultOutcome({ type: 'result', subtype: 'success', is_error: false })).toBe('completed');
      expect(resultOutcome({ type: 'result', subtype: 123 as unknown as string })).toBe('completed');
      expect(resultOutcome({ type: 'result' })).toBe('completed');
    });
  });

  describe('mapToHookEvent', () => {
    it('uses numeric _ts including 0 and falls back to Date.now() when absent or non-numeric', () => {
      vi.useFakeTimers();
      vi.setSystemTime(7_777);

      expect(mapToHookEvent({ type: 'result', _ts: 0 }, new Map())).toEqual([
        { kind: 'stop', outcome: 'completed', message: undefined, timestamp: 0 },
      ]);
      expect(mapToHookEvent({ type: 'result', _ts: '999' as unknown as number }, new Map())).toEqual([
        { kind: 'stop', outcome: 'completed', message: undefined, timestamp: 7_777 },
      ]);
    });

    it('maps verbose assistant tool_use with deduplication, ignores invalid blocks/messages, and preserves unnamed/idless boundaries', () => {
      const activeToolBlocks = new Map<number, string>();
      const toolNamesById = new Map<string, string>();

      // Missing message, non-array content (string or non-iterable object), and mismatched event type emit nothing
      expect(mapToHookEvent({ type: 'assistant', _ts: 10 }, activeToolBlocks, toolNamesById)).toEqual([]);
      expect(
        mapToHookEvent({ type: 'assistant', _ts: 10, message: { content: 'not-an-array' } }, activeToolBlocks, toolNamesById),
      ).toEqual([]);
      expect(
        mapToHookEvent({ type: 'assistant', _ts: 10, message: { content: { type: 'tool_use', name: 'Read' } } }, activeToolBlocks, toolNamesById),
      ).toEqual([]);
      expect(
        mapToHookEvent(
          { type: 'user', _ts: 10, message: { content: [{ type: 'tool_use', id: 'wrong-type', name: 'Read' }] } },
          activeToolBlocks,
          toolNamesById,
        ),
      ).toEqual([]);

      const pre = mapToHookEvent(
        {
          type: 'assistant',
          _ts: 1_234,
          message: {
            content: [
              { type: 'text', name: 'IgnoredTextWithName', text: 'thinking' },
              { type: 'tool_use', id: 'no-name-id' },
              { type: 'tool_use', id: 'tu-1', name: 'Read', input: { path: 'a.ts' } },
              { type: 'tool_use', id: 'tu-1', name: 'Read', input: { path: 'a.ts' } },
              { type: 'tool_use', id: '', name: 'Grep', input: { pattern: 'foo' } },
              { type: 'tool_use', id: 99 as unknown as string, name: 'Glob', input: { pattern: '*.ts' } },
            ],
          },
        },
        activeToolBlocks,
        toolNamesById,
      );

      expect(pre).toEqual([
        { kind: 'pre_tool', toolName: 'Read', toolInput: { path: 'a.ts' }, toolUseId: 'tu-1', timestamp: 1_234 },
        { kind: 'pre_tool', toolName: 'Grep', toolInput: { pattern: 'foo' }, timestamp: 1_234 },
        { kind: 'pre_tool', toolName: 'Glob', toolInput: { pattern: '*.ts' }, timestamp: 1_234 },
      ]);
      expect('toolUseId' in pre[1]).toBe(false);
      expect('toolUseId' in pre[2]).toBe(false);
      expect([...toolNamesById.entries()]).toEqual([['tu-1', 'Read']]);
    });

    it('maps verbose user tool_result, clears only the resolved toolUseId, ignores non-iterable content, and omits invalid tool_use_id fields', () => {
      const activeToolBlocks = new Map<number, string>();
      const toolNamesById = new Map<string, string>([
        ['tu-1', 'Read'],
        ['tu-2', 'Edit'],
      ]);

      // Missing message, non-iterable content object, and wrong event type emit nothing and preserve tracked tools
      expect(mapToHookEvent({ type: 'user', _ts: 20 }, activeToolBlocks, toolNamesById)).toEqual([]);
      expect(
        mapToHookEvent(
          { type: 'user', _ts: 20, message: { content: { type: 'tool_result', tool_use_id: 'tu-1' } } },
          activeToolBlocks,
          toolNamesById,
        ),
      ).toEqual([]);
      expect(
        mapToHookEvent(
          { type: 'assistant', _ts: 20, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1' }] } },
          activeToolBlocks,
          toolNamesById,
        ),
      ).toEqual([]);
      expect(toolNamesById.get('tu-1')).toBe('Read');

      // Resolving tu-1 deletes only tu-1 while preserving sibling tu-2
      const firstBatch = mapToHookEvent(
        {
          type: 'user',
          _ts: 1_500,
          message: {
            content: [
              { type: 'text', text: 'ignored' },
              { type: 'tool_result', tool_use_id: 'tu-1' },
              { type: 'tool_result', tool_use_id: 'tu-1' },
              { type: 'tool_result', tool_use_id: '' },
              { type: 'tool_result', tool_use_id: 42 as unknown as string },
            ],
          },
        },
        activeToolBlocks,
        toolNamesById,
      );

      expect(firstBatch).toEqual([
        { kind: 'post_tool', toolName: 'Read', toolUseId: 'tu-1', timestamp: 1_500 },
        { kind: 'post_tool', toolUseId: 'tu-1', timestamp: 1_500 },
        { kind: 'post_tool', timestamp: 1_500 },
        { kind: 'post_tool', timestamp: 1_500 },
      ]);
      expect('toolName' in firstBatch[1]).toBe(false);
      expect('toolUseId' in firstBatch[2]).toBe(false);
      expect('toolUseId' in firstBatch[3]).toBe(false);
      expect(toolNamesById.has('tu-1')).toBe(false);
      expect(toolNamesById.get('tu-2')).toBe('Edit');

      const secondBatch = mapToHookEvent(
        {
          type: 'user',
          _ts: 1_600,
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu-2' }] },
        },
        activeToolBlocks,
        toolNamesById,
      );
      expect(secondBatch).toEqual([{ kind: 'post_tool', toolName: 'Edit', toolUseId: 'tu-2', timestamp: 1_600 }]);
      expect(toolNamesById.size).toBe(0);
    });

    it('maps result events with string messages (including empty string) and non-string as undefined', () => {
      expect(
        mapToHookEvent({ type: 'result', subtype: 'success', result: 'All done', _ts: 2_000 }, new Map()),
      ).toEqual([{ kind: 'stop', outcome: 'completed', message: 'All done', timestamp: 2_000 }]);

      expect(
        mapToHookEvent({ type: 'result', subtype: 'cancelled', result: '', _ts: 2_001 }, new Map()),
      ).toEqual([{ kind: 'stop', outcome: 'interrupted', message: '', timestamp: 2_001 }]);

      expect(
        mapToHookEvent({ type: 'result', is_error: true, result: 123 as unknown as string, _ts: 2_002 }, new Map()),
      ).toEqual([{ kind: 'stop', outcome: 'failed', message: undefined, timestamp: 2_002 }]);
    });

    it('maps legacy content_block_start/stop, defaults missing tool name to unknown, and guards non-negative indices', () => {
      const activeToolBlocks = new Map<number, string>();

      // Non-tool_use content_block or wrong event type is ignored
      expect(
        mapToHookEvent(
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'hello' }, _ts: 100 },
          activeToolBlocks,
        ),
      ).toEqual([]);
      expect(
        mapToHookEvent(
          { type: 'other', index: 0, content_block: { type: 'tool_use', name: 'Read' }, _ts: 100 },
          activeToolBlocks,
        ),
      ).toEqual([]);
      expect(activeToolBlocks.size).toBe(0);

      // Missing/non-numeric index emits pre_tool without polluting activeToolBlocks[0]
      expect(
        mapToHookEvent(
          { type: 'content_block_start', content_block: { type: 'tool_use' }, _ts: 200 },
          activeToolBlocks,
        ),
      ).toEqual([{ kind: 'pre_tool', toolName: 'unknown', timestamp: 200 }]);
      expect(activeToolBlocks.size).toBe(0);

      // Index 0 is tracked and matched on stop; missing index on stop does not touch index 0
      expect(
        mapToHookEvent(
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Bash' }, _ts: 3_000 },
          activeToolBlocks,
        ),
      ).toEqual([{ kind: 'pre_tool', toolName: 'Bash', timestamp: 3_000 }]);
      expect(mapToHookEvent({ type: 'content_block_stop', _ts: 3_050 }, activeToolBlocks)).toEqual([]);
      expect(activeToolBlocks.get(0)).toBe('Bash');

      expect(mapToHookEvent({ type: 'content_block_stop', index: 0, _ts: 3_100 }, activeToolBlocks)).toEqual([
        { kind: 'post_tool', toolName: 'Bash', timestamp: 3_100 },
      ]);
      expect(activeToolBlocks.size).toBe(0);

      // Positive legacy indices (1, 2) are tracked and matched out of order
      expect(
        mapToHookEvent(
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Read' }, _ts: 3_110 },
          activeToolBlocks,
        ),
      ).toEqual([{ kind: 'pre_tool', toolName: 'Read', timestamp: 3_110 }]);
      expect(
        mapToHookEvent(
          { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', name: 'Edit' }, _ts: 3_120 },
          activeToolBlocks,
        ),
      ).toEqual([{ kind: 'pre_tool', toolName: 'Edit', timestamp: 3_120 }]);
      expect(mapToHookEvent({ type: 'content_block_stop', index: 2, _ts: 3_130 }, activeToolBlocks)).toEqual([
        { kind: 'post_tool', toolName: 'Edit', timestamp: 3_130 },
      ]);
      expect(activeToolBlocks.get(1)).toBe('Read');
      expect(mapToHookEvent({ type: 'content_block_stop', index: 1, _ts: 3_140 }, activeToolBlocks)).toEqual([
        { kind: 'post_tool', toolName: 'Read', timestamp: 3_140 },
      ]);
      expect(activeToolBlocks.size).toBe(0);

      // Second stop for index 0 and negative index stop emit nothing
      expect(mapToHookEvent({ type: 'content_block_stop', index: 0, _ts: 3_200 }, activeToolBlocks)).toEqual([]);
      activeToolBlocks.set(-1, 'Stale');
      expect(mapToHookEvent({ type: 'content_block_stop', index: -1, _ts: 3_300 }, activeToolBlocks)).toEqual([]);
      expect(activeToolBlocks.has(-1)).toBe(true);
    });
  });
});
