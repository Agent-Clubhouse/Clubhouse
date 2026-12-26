import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../shared/chat';
import {
  ANNEX_FRAME_MAX_BYTES,
  MOBILE_WS_FRAME_MAX_BYTES,
  SNAPSHOT_FRAME_MAX_BYTES,
} from '../../shared/icon-limits';
import { TERMINAL_UNAVAILABLE } from './annex-controller-shells';

const telemetryMocks = vi.hoisted(() => ({
  recordFrameOverLimit: vi.fn(),
  recordSnapshot: vi.fn(),
}));

const logMocks = vi.hoisted(() => ({
  appLog: vi.fn(),
}));

const ptyMocks = vi.hoisted(() => ({
  getSerializedBufferSnapshot: vi.fn(),
}));

const chatBoundsMocks = vi.hoisted(() => ({
  boundChatEvent: vi.fn(),
}));

vi.mock('../telemetry/annex-telemetry', () => telemetryMocks);
vi.mock('./log-service', () => logMocks);
vi.mock('./pty-manager', () => ptyMocks);
vi.mock('./annex-chat-bounds', () => chatBoundsMocks);

import {
  enforceFrameLimit,
  fitSnapshotFrame,
  noteFrameSize,
  readBoundedPtyBuffer,
  reportFrameOverLimit,
  reportSnapshot,
  resetFrameLogs,
  type SnapshotIconStats,
} from './annex-frame-limits';

const LARGE_FRAME_LOG_BYTES = 4 * 1024 * 1024;
const PTY_BUFFER_MAX_ENCODED_BYTES = ANNEX_FRAME_MAX_BYTES - 1024;

function asciiFrame(type: string, totalBytes: number): string {
  const prefix = `{"type":"${type}","data":"`;
  const suffix = '"}';
  const fill = Math.max(0, totalBytes - prefix.length - suffix.length);
  return `${prefix}${'a'.repeat(fill)}${suffix}`;
}

function threeByteUtf8String(targetBytes: number): string {
  // '界' is 1 UTF-16 code unit and 3 UTF-8 bytes
  const count = Math.floor(targetBytes / 3);
  const rem = targetBytes - count * 3;
  return '界'.repeat(count) + 'a'.repeat(rem);
}

describe('annex-frame-limits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    resetFrameLogs();
  });

  afterEach(() => {
    resetFrameLogs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('noteFrameSize', () => {
    it('skips frames strictly below LARGE_FRAME_LOG_BYTES including UTF-8 byte boundary', () => {
      noteFrameSize('{"type":"small"}');
      // Length * 3 >= 4 MiB, but actual ASCII byte length is 4 MiB - 1
      noteFrameSize(asciiFrame('chat:event', LARGE_FRAME_LOG_BYTES - 1));
      expect(logMocks.appLog).not.toHaveBeenCalled();
    });

    it('logs warn at exact 4 MiB boundary (including 3-byte UTF-8 chars) and infers type from JSON or falls back to other', () => {
      // Exact 4 MiB using 3-byte UTF-8 characters so length * 3 === LARGE_FRAME_LOG_BYTES
      const utf8AtBoundary = threeByteUtf8String(LARGE_FRAME_LOG_BYTES);
      expect(Buffer.byteLength(utf8AtBoundary)).toBe(LARGE_FRAME_LOG_BYTES);
      noteFrameSize(utf8AtBoundary);
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'warn',
        'Sending a large WebSocket frame',
        { meta: { type: 'other', bytes: LARGE_FRAME_LOG_BYTES, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES } },
      );

      logMocks.appLog.mockClear();
      const typedJson = asciiFrame('pty:data', LARGE_FRAME_LOG_BYTES);
      noteFrameSize(typedJson);
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'warn',
        'Sending a large WebSocket frame',
        { meta: { type: 'pty:data', bytes: LARGE_FRAME_LOG_BYTES, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES } },
      );

      // Explicit type overrides JSON type (including empty string via nullish coalescing)
      logMocks.appLog.mockClear();
      noteFrameSize(typedJson, 'custom:type');
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'warn',
        'Sending a large WebSocket frame',
        { meta: { type: 'custom:type', bytes: LARGE_FRAME_LOG_BYTES, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES } },
      );

      logMocks.appLog.mockClear();
      noteFrameSize(typedJson, '');
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'warn',
        'Sending a large WebSocket frame',
        { meta: { type: '', bytes: LARGE_FRAME_LOG_BYTES, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES } },
      );
    });

    it('logs warn at exact MOBILE_WS_FRAME_MAX_BYTES and error strictly above it', () => {
      const atMobileLimit = asciiFrame('at_limit', MOBILE_WS_FRAME_MAX_BYTES);
      noteFrameSize(atMobileLimit);
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'warn',
        'Sending a large WebSocket frame',
        { meta: { type: 'at_limit', bytes: MOBILE_WS_FRAME_MAX_BYTES, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES } },
      );

      logMocks.appLog.mockClear();
      const overMobileLimit = asciiFrame('over_limit', MOBILE_WS_FRAME_MAX_BYTES + 1);
      noteFrameSize(overMobileLimit);
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'error',
        'Sending a large WebSocket frame',
        { meta: { type: 'over_limit', bytes: MOBILE_WS_FRAME_MAX_BYTES + 1, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES } },
      );
    });

    it('rate-limits logging per frame type to 60s (including epoch 0) and clears on resetFrameLogs', () => {
      vi.setSystemTime(0);
      const frame = asciiFrame('chat:event', LARGE_FRAME_LOG_BYTES);
      noteFrameSize(frame);
      expect(logMocks.appLog).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(59_999);
      noteFrameSize(frame);
      expect(logMocks.appLog).toHaveBeenCalledTimes(1);

      // Different type logs immediately
      noteFrameSize(asciiFrame('other:type', LARGE_FRAME_LOG_BYTES));
      expect(logMocks.appLog).toHaveBeenCalledTimes(2);

      // At exact 60_000ms boundary, original type logs again
      vi.advanceTimersByTime(1);
      noteFrameSize(frame);
      expect(logMocks.appLog).toHaveBeenCalledTimes(3);

      // Reset clears throttle immediately
      resetFrameLogs();
      noteFrameSize(frame);
      expect(logMocks.appLog).toHaveBeenCalledTimes(4);
    });
  });

  describe('enforceFrameLimit & reportFrameOverLimit', () => {
    it('passes through frames at or below ANNEX_FRAME_MAX_BYTES and snapshot frames of any size', () => {
      const small = '{"type":"chat:event","payload":{}}';
      expect(enforceFrameLimit(small)).toBe(small);

      const exactLimit = asciiFrame('chat:event', ANNEX_FRAME_MAX_BYTES);
      expect(Buffer.byteLength(exactLimit)).toBe(ANNEX_FRAME_MAX_BYTES);
      expect(enforceFrameLimit(exactLimit)).toBe(exactLimit);

      const hugeSnapshot = asciiFrame('snapshot', ANNEX_FRAME_MAX_BYTES + 100);
      expect(enforceFrameLimit(hugeSnapshot)).toBe(hugeSnapshot);
      expect(telemetryMocks.recordFrameOverLimit).not.toHaveBeenCalled();
    });

    it('applies chat:event fallback via boundChatEvent and reports fallback vs sent_over_limit', () => {
      const bigEvent = { type: 'tool_call_update', data: { text: 'x'.repeat(ANNEX_FRAME_MAX_BYTES) } } as unknown as ChatEvent;
      const frame = JSON.stringify({ type: 'chat:event', seq: 7, payload: { agentId: 'a1', event: bigEvent } });
      const expectedEventBytes = Buffer.byteLength(JSON.stringify(bigEvent));

      chatBoundsMocks.boundChatEvent.mockReturnValueOnce({ type: 'tool_call_update', data: { text: 'trimmed' } });
      const result = enforceFrameLimit(frame);
      const parsed = JSON.parse(result);

      expect(chatBoundsMocks.boundChatEvent).toHaveBeenCalledWith(bigEvent, expectedEventBytes);
      expect(parsed).toEqual({
        type: 'chat:event',
        seq: 7,
        payload: { agentId: 'a1', event: { type: 'tool_call_update', data: { text: 'trimmed' } } },
      });
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('chat:event', 'fallback');

      // Bounded frame at exact ANNEX_FRAME_MAX_BYTES still counts as 'fallback'
      resetFrameLogs();
      telemetryMocks.recordFrameOverLimit.mockClear();
      const skeleton = JSON.stringify({
        type: 'chat:event',
        seq: 7,
        payload: { agentId: 'a1', event: { type: 'tool_call_update', data: { text: '' } } },
      });
      const exactFill = ANNEX_FRAME_MAX_BYTES - Buffer.byteLength(skeleton);
      chatBoundsMocks.boundChatEvent.mockReturnValueOnce({
        type: 'tool_call_update',
        data: { text: 'e'.repeat(exactFill) },
      });
      const exactBounded = enforceFrameLimit(frame);
      expect(Buffer.byteLength(exactBounded)).toBe(ANNEX_FRAME_MAX_BYTES);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('chat:event', 'fallback');

      // When fallback still exceeds ANNEX_FRAME_MAX_BYTES, reports sent_over_limit
      resetFrameLogs();
      telemetryMocks.recordFrameOverLimit.mockClear();
      chatBoundsMocks.boundChatEvent.mockReturnValueOnce({
        type: 'tool_call_update',
        data: { text: 'y'.repeat(ANNEX_FRAME_MAX_BYTES + 10) },
      });
      const stillBig = enforceFrameLimit(frame);
      expect(Buffer.byteLength(stillBig)).toBeGreaterThan(ANNEX_FRAME_MAX_BYTES);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('chat:event', 'sent_over_limit');
    });

    it('applies canvas:state fallback preserving projectId/scope and reporting omitted state byte length', () => {
      const state = { nodes: ['界'.repeat(Math.ceil(ANNEX_FRAME_MAX_BYTES / 3))] };
      const stateBytes = Buffer.byteLength(JSON.stringify(state));
      const withScope = JSON.stringify({
        type: 'canvas:state',
        payload: { projectId: 'p1', scope: 'global', state },
      });
      const bounded = JSON.parse(enforceFrameLimit(withScope));
      expect(bounded).toEqual({
        type: 'canvas:state',
        payload: {
          projectId: 'p1',
          scope: 'global',
          stateOmitted: { version: 1, reason: 'frame_limit', bytes: stateBytes },
        },
      });

      // Missing projectId defaults to null, missing scope is omitted, undefined state yields 0 bytes
      const withoutOptional = JSON.stringify({
        type: 'canvas:state',
        payload: { extra: 'a'.repeat(ANNEX_FRAME_MAX_BYTES) },
      });
      const boundedNoOpt = JSON.parse(enforceFrameLimit(withoutOptional));
      expect(boundedNoOpt).toEqual({
        type: 'canvas:state',
        payload: {
          projectId: null,
          stateOmitted: { version: 1, reason: 'frame_limit', bytes: 0 },
        },
      });
      expect(boundedNoOpt.payload).not.toHaveProperty('scope');

      // Empty string projectId is preserved (not coerced to null)
      const emptyProjectId = JSON.stringify({
        type: 'canvas:state',
        payload: { projectId: '', extra: 'a'.repeat(ANNEX_FRAME_MAX_BYTES) },
      });
      expect(JSON.parse(enforceFrameLimit(emptyProjectId)).payload.projectId).toBe('');
    });

    it('applies pty:attach:ack fallback returning TERMINAL_UNAVAILABLE error', () => {
      const frame = JSON.stringify({
        type: 'pty:attach:ack',
        payload: { agentId: 'agent-42', buffer: 'z'.repeat(ANNEX_FRAME_MAX_BYTES) },
      });
      const bounded = JSON.parse(enforceFrameLimit(frame));
      expect(bounded).toEqual({
        type: 'error',
        payload: { message: TERMINAL_UNAVAILABLE, op: 'pty:attach', agentId: 'agent-42' },
      });
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('pty:attach:ack', 'fallback');
    });

    it('returns original frame and reports sent_over_limit for unknown or untyped frames', () => {
      const raw = 'x'.repeat(ANNEX_FRAME_MAX_BYTES + 5);
      expect(enforceFrameLimit(raw)).toBe(raw);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('other', 'sent_over_limit');

      telemetryMocks.recordFrameOverLimit.mockClear();
      const custom = asciiFrame('custom:event', ANNEX_FRAME_MAX_BYTES + 1);
      expect(enforceFrameLimit(custom)).toBe(custom);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('custom:event', 'sent_over_limit');

      // Explicit empty string type is preserved rather than falling back to regex or 'other'
      telemetryMocks.recordFrameOverLimit.mockClear();
      expect(enforceFrameLimit(custom, '')).toBe(custom);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('', 'sent_over_limit');
    });

    it('always records telemetry in reportFrameOverLimit while rate-limiting appLog per type to 60s (including epoch 0)', () => {
      vi.setSystemTime(0);
      reportFrameOverLimit('chat:event', 'fallback', 9_000_000, 1000);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledTimes(1);
      expect(logMocks.appLog).toHaveBeenCalledTimes(1);
      expect(logMocks.appLog).toHaveBeenCalledWith('core:annex', 'warn', 'A frame was over its limit', {
        meta: {
          type: 'chat:event',
          action: 'fallback',
          bytes: 9_000_000,
          boundedBytes: 1000,
          limitBytes: ANNEX_FRAME_MAX_BYTES,
        },
      });

      // A different frame type inside the 60s window logs immediately (per-type, not global throttle)
      vi.advanceTimersByTime(30_000);
      reportFrameOverLimit('canvas:state', 'fallback', 9_100_000, 500);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledTimes(2);
      expect(logMocks.appLog).toHaveBeenCalledTimes(2);
      expect(logMocks.appLog).toHaveBeenLastCalledWith('core:annex', 'warn', 'A frame was over its limit', {
        meta: {
          type: 'canvas:state',
          action: 'fallback',
          bytes: 9_100_000,
          boundedBytes: 500,
          limitBytes: ANNEX_FRAME_MAX_BYTES,
        },
      });

      // Repeating the first type before 60_000ms stays throttled
      vi.advanceTimersByTime(29_999);
      reportFrameOverLimit('chat:event', 'fallback', 9_000_001, 1001);
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledTimes(3);
      expect(logMocks.appLog).toHaveBeenCalledTimes(2);

      // At exact 60_000ms from first chat:event log, chat:event logs again
      vi.advanceTimersByTime(1);
      reportFrameOverLimit('chat:event', 'fallback', 9_000_002, 1002);
      expect(logMocks.appLog).toHaveBeenCalledTimes(3);

      resetFrameLogs();
      reportFrameOverLimit('chat:event', 'fallback', 9_000_003, 1003);
      expect(logMocks.appLog).toHaveBeenCalledTimes(4);
    });
  });

  describe('readBoundedPtyBuffer', () => {
    it('returns snapshot when within fast-path or exact JSON-encoded UTF-8 byte limit (mixed multi-byte + escaped)', async () => {
      const smallSnap = { data: 'hello', seq: 1 };
      ptyMocks.getSerializedBufferSnapshot.mockResolvedValueOnce(smallSnap);
      await expect(readBoundedPtyBuffer('a1', 'pty:attach:ack')).resolves.toBe(smallSnap);
      expect(ptyMocks.getSerializedBufferSnapshot).toHaveBeenCalledWith('a1', {
        maxEncodedBytes: PTY_BUFFER_MAX_ENCODED_BYTES,
      });

      // Mixed multi-byte UTF-8 ('界' = 3 UTF-8 bytes, 'é' = 2 UTF-8 bytes) + escaped '\x00' (6 JSON bytes):
      // JSON.stringify(data).length << limit, while Buffer.byteLength(JSON.stringify(data)) === exact limit
      const exactBytesTarget = PTY_BUFFER_MAX_ENCODED_BYTES - 2; // minus surrounding JSON quotes
      const mixedPrefix = '\x00é'; // 6 + 2 = 8 JSON UTF-8 bytes
      const remBytes = exactBytesTarget - 8;
      const cjkCount = Math.floor(remBytes / 3);
      const padAscii = 'a'.repeat(remBytes - cjkCount * 3);
      const exactMixed = mixedPrefix + '界'.repeat(cjkCount) + padAscii;
      const exactEncoded = JSON.stringify(exactMixed);
      expect(Buffer.byteLength(exactEncoded)).toBe(PTY_BUFFER_MAX_ENCODED_BYTES);
      expect(exactEncoded.length).toBeLessThan(PTY_BUFFER_MAX_ENCODED_BYTES);

      const exactSnap = { data: exactMixed, seq: 2 };
      ptyMocks.getSerializedBufferSnapshot.mockResolvedValueOnce(exactSnap);
      await expect(readBoundedPtyBuffer('a1', 'pty:attach:ack')).resolves.toBe(exactSnap);
      expect(telemetryMocks.recordFrameOverLimit).not.toHaveBeenCalled();
    });

    it('returns null and reports fallback when JSON-encoded UTF-8 bytes exceed PTY_BUFFER_MAX_ENCODED_BYTES by +1 even if JS .length is far smaller', async () => {
      // Exact limit + 1 byte using mixed multi-byte UTF-8 + '\x00': JS .length (~2.8M) < limit (8.38M), UTF-8 bytes === limit + 1
      const overBytesTarget = PTY_BUFFER_MAX_ENCODED_BYTES - 2 + 1;
      const mixedPrefix = '\x00é'; // 8 JSON UTF-8 bytes
      const remBytes = overBytesTarget - 8;
      const cjkCount = Math.floor(remBytes / 3);
      const padAscii = 'a'.repeat(remBytes - cjkCount * 3);
      const overMixed = mixedPrefix + '界'.repeat(cjkCount) + padAscii;
      const encoded = JSON.stringify(overMixed);
      const encodedBytes = Buffer.byteLength(encoded);
      expect(encodedBytes).toBe(PTY_BUFFER_MAX_ENCODED_BYTES + 1);
      expect(encoded.length).toBeLessThan(PTY_BUFFER_MAX_ENCODED_BYTES);

      ptyMocks.getSerializedBufferSnapshot.mockResolvedValueOnce({ data: overMixed, seq: 3 });
      await expect(readBoundedPtyBuffer('a2', 'pty:buffer')).resolves.toBeNull();
      expect(telemetryMocks.recordFrameOverLimit).toHaveBeenCalledWith('pty:buffer', 'fallback');
      expect(logMocks.appLog).toHaveBeenCalledWith(
        'core:annex',
        'warn',
        'A frame was over its limit',
        expect.objectContaining({
          meta: expect.objectContaining({ type: 'pty:buffer', action: 'fallback', bytes: encodedBytes, boundedBytes: 0 }),
        }),
      );
    });
  });

  describe('reportSnapshot', () => {
    const stats: SnapshotIconStats = { iconCount: 2, iconBytes: 512, iconsLeftOut: 0 };

    it('uses info level for ok and warn for non-ok, and logs immediately when result changes', () => {
      reportSnapshot('ok', 'connect', 1024, 5, stats);
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith('ok', 'connect', {
        bytes: 1024,
        items: 5,
        ...stats,
      });
      expect(logMocks.appLog).toHaveBeenCalledWith('core:annex', 'info', 'Sending a snapshot', {
        meta: { result: 'ok', trigger: 'connect', bytes: 1024, items: 5, ...stats },
      });

      // Same result within 60s is throttled (telemetry still recorded)
      vi.advanceTimersByTime(59_999);
      reportSnapshot('ok', 'refresh', 1024, 5, stats);
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledTimes(2);
      expect(logMocks.appLog).toHaveBeenCalledTimes(1);

      // Different result logs immediately at warn level
      reportSnapshot('canvas_omitted', 'refresh', 2048, 5, stats);
      expect(logMocks.appLog).toHaveBeenCalledTimes(2);
      expect(logMocks.appLog).toHaveBeenLastCalledWith('core:annex', 'warn', 'Sending a snapshot', {
        meta: { result: 'canvas_omitted', trigger: 'refresh', bytes: 2048, items: 5, ...stats },
      });

      // Same non-ok result logs again after 60_000ms
      vi.advanceTimersByTime(60_000);
      reportSnapshot('canvas_omitted', 'refresh', 2048, 5, stats);
      expect(logMocks.appLog).toHaveBeenCalledTimes(3);

      // resetFrameLogs clears lastSnapshotLog
      resetFrameLogs();
      reportSnapshot('canvas_omitted', 'refresh', 2048, 5, stats);
      expect(logMocks.appLog).toHaveBeenCalledTimes(4);
    });
  });

  describe('fitSnapshotFrame', () => {
    const baseIcons: SnapshotIconStats = { iconCount: 3, iconBytes: 300, iconsLeftOut: 0 };

    it('reports ok or icons_left_out without truncation when within SNAPSHOT_FRAME_MAX_BYTES', () => {
      const payload = { projects: [], agents: {} };
      const frame = fitSnapshotFrame(payload, {
        form: 'inline',
        phone: false,
        trigger: 'connect',
        items: 1,
        icons: baseIcons,
      });
      expect(JSON.parse(frame)).toEqual({ type: 'snapshot', payload });
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith('ok', 'connect', expect.objectContaining(baseIcons));

      telemetryMocks.recordSnapshot.mockClear();
      fitSnapshotFrame(payload, {
        form: 'inline',
        phone: false,
        trigger: 'refresh',
        items: 1,
        icons: { iconCount: 2, iconBytes: 200, iconsLeftOut: 1 },
      });
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'icons_left_out',
        'refresh',
        expect.objectContaining({ iconsLeftOut: 1 }),
      );
    });

    it('measures initial snapshot in UTF-8 bytes (not JS .length), preserving agentObservation at exact 8 MiB and dropping it at 8 MiB + 1 byte', () => {
      const skeleton = JSON.stringify({
        type: 'snapshot',
        payload: { projects: [], agentObservation: { states: { a: '' } } },
      });
      const exactFillBytes = SNAPSHOT_FRAME_MAX_BYTES - Buffer.byteLength(skeleton);
      // Mix 3-byte '界' + 2-byte 'é' so UTF-8 bytes === exact limit while JS .length << limit
      const exactMixed = `é${threeByteUtf8String(exactFillBytes - 2)}`;
      const exactPayload: Record<string, unknown> = {
        projects: [],
        agentObservation: { states: { a: exactMixed } },
      };
      const exactSerialized = JSON.stringify({ type: 'snapshot', payload: exactPayload });
      expect(Buffer.byteLength(exactSerialized)).toBe(SNAPSHOT_FRAME_MAX_BYTES);
      expect(exactSerialized.length).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);

      const exactFrame = fitSnapshotFrame(exactPayload, {
        form: 'inline',
        phone: false,
        trigger: 'refresh',
        items: 2,
        icons: baseIcons,
      });
      const parsedExact = JSON.parse(exactFrame);
      expect(parsedExact.payload.agentObservation).toEqual({ states: { a: exactMixed } });
      expect(parsedExact.payload).not.toHaveProperty('snapshotTruncated');
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith('ok', 'refresh', expect.objectContaining(baseIcons));

      // +1 byte over SNAPSHOT_FRAME_MAX_BYTES with JS .length still far under limit: agentObservation MUST be dropped
      telemetryMocks.recordSnapshot.mockClear();
      const overPayload: Record<string, unknown> = {
        projects: [],
        agentObservation: { states: { a: `${exactMixed}a` } },
      };
      const overSerialized = JSON.stringify({ type: 'snapshot', payload: overPayload });
      expect(Buffer.byteLength(overSerialized)).toBe(SNAPSHOT_FRAME_MAX_BYTES + 1);
      expect(overSerialized.length).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);

      const overFrame = fitSnapshotFrame(overPayload, {
        form: 'inline',
        phone: false,
        trigger: 'refresh',
        items: 2,
        icons: baseIcons,
      });
      const parsedOver = JSON.parse(overFrame);
      expect(parsedOver.payload).not.toHaveProperty('agentObservation');
      expect(parsedOver.payload).not.toHaveProperty('snapshotTruncated');
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith('ok', 'refresh', expect.objectContaining(baseIcons));
    });

    it('triggers canvas truncation when multi-byte UTF-8 initial snapshot exceeds 8 MiB by +1 byte despite small JS .length', () => {
      const skeleton = JSON.stringify({
        type: 'snapshot',
        payload: { canvasState: { p1: '' }, appCanvasState: { active: 'g' } },
      });
      const overFillBytes = SNAPSHOT_FRAME_MAX_BYTES - Buffer.byteLength(skeleton) + 1;
      const payload: Record<string, unknown> = {
        canvasState: { p1: `é${threeByteUtf8String(overFillBytes - 2)}` },
        appCanvasState: { active: 'g' },
      };
      const serialized = JSON.stringify({ type: 'snapshot', payload });
      expect(Buffer.byteLength(serialized)).toBe(SNAPSHOT_FRAME_MAX_BYTES + 1);
      expect(serialized.length).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);

      const frame = fitSnapshotFrame(payload, {
        form: 'inline',
        phone: false,
        trigger: 'connect',
        items: 1,
        icons: baseIcons,
      });
      const parsed = JSON.parse(frame);
      expect(parsed.payload).not.toHaveProperty('canvasState');
      expect(parsed.payload.snapshotTruncated).toEqual({
        version: 1,
        reason: 'frame_limit',
        omitted: ['canvasState', 'appCanvasState'],
        bytes: SNAPSHOT_FRAME_MAX_BYTES + 1,
      });
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith('canvas_omitted', 'connect', expect.objectContaining(baseIcons));
    });

    it('omits canvases first for desktop inline snapshots and stops once under limit', () => {
      const payload: Record<string, unknown> = {
        canvasState: { p1: 'c'.repeat(SNAPSHOT_FRAME_MAX_BYTES) },
        appCanvasState: { active: 'g' },
        agentIcons: { a1: 'data:image/png;base64,abc' },
        projectIcons: { p1: 'data:image/png;base64,def' },
      };
      const originalBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', payload }));
      const frame = fitSnapshotFrame(payload, {
        form: 'inline',
        phone: false,
        trigger: 'connect',
        items: 4,
        icons: baseIcons,
      });
      const parsed = JSON.parse(frame);
      expect(parsed.payload).not.toHaveProperty('canvasState');
      expect(parsed.payload).not.toHaveProperty('appCanvasState');
      expect(parsed.payload.agentIcons).toEqual({ a1: 'data:image/png;base64,abc' });
      expect(parsed.payload.projectIcons).toEqual({ p1: 'data:image/png;base64,def' });
      expect(parsed.payload.snapshotTruncated).toEqual({
        version: 1,
        reason: 'frame_limit',
        omitted: ['canvasState', 'appCanvasState'],
        bytes: originalBytes,
      });
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'canvas_omitted',
        'connect',
        expect.objectContaining({ iconCount: 3, iconBytes: 300, iconsLeftOut: 0 }),
      );

      // Exact SNAPSHOT_FRAME_MAX_BYTES after omitting canvases still stops before dropping icons
      telemetryMocks.recordSnapshot.mockClear();
      const canvasText = 'c'.repeat(2048);
      const baseWithCanvas: Record<string, unknown> = {
        canvasState: { p1: canvasText },
        appCanvasState: { active: 'g' },
        agentIcons: { a1: 'keep-me' },
        projectIcons: { p1: 'keep-proj' },
        filler: '',
      };
      // Solve exact filler length so post-canvas frame with snapshotTruncated === SNAPSHOT_FRAME_MAX_BYTES
      const roughBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', payload: { ...baseWithCanvas, filler: 'f'.repeat(SNAPSHOT_FRAME_MAX_BYTES - 1024) } }));
      const reducedSkeleton = JSON.stringify({
        type: 'snapshot',
        payload: {
          agentIcons: { a1: 'keep-me' },
          projectIcons: { p1: 'keep-proj' },
          filler: '',
          snapshotTruncated: { version: 1, reason: 'frame_limit', omitted: ['canvasState', 'appCanvasState'], bytes: roughBytes },
        },
      });
      const exactFillerLen = SNAPSHOT_FRAME_MAX_BYTES - Buffer.byteLength(reducedSkeleton);
      const exactPayload: Record<string, unknown> = {
        ...baseWithCanvas,
        filler: 'f'.repeat(exactFillerLen),
      };
      const exactFullBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', payload: exactPayload }));
      expect(String(exactFullBytes).length).toBe(String(roughBytes).length);

      const exactFrame = fitSnapshotFrame(exactPayload, {
        form: 'inline',
        phone: false,
        trigger: 'connect',
        items: 4,
        icons: baseIcons,
      });
      expect(Buffer.byteLength(exactFrame)).toBe(SNAPSHOT_FRAME_MAX_BYTES);
      const parsedExact = JSON.parse(exactFrame);
      expect(parsedExact.payload.agentIcons).toEqual({ a1: 'keep-me' });
      expect(parsedExact.payload.snapshotTruncated.omitted).toEqual(['canvasState', 'appCanvasState']);
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'canvas_omitted',
        'connect',
        expect.objectContaining({ iconCount: 3, iconBytes: 300, iconsLeftOut: 0 }),
      );
    });

    it('skips canvas_omitted step for phones and drops inline icons to empty maps while updating icon stats', () => {
      const payload: Record<string, unknown> = {
        agentIcons: { a1: 'i'.repeat(SNAPSHOT_FRAME_MAX_BYTES) },
        projectIcons: { p1: 'j' },
      };
      const icons: SnapshotIconStats = { iconCount: 4, iconBytes: 500, iconsLeftOut: 2 };
      const frame = fitSnapshotFrame(payload, {
        form: 'inline',
        phone: true,
        trigger: 'connect',
        items: 2,
        icons,
      });
      const parsed = JSON.parse(frame);
      expect(parsed.payload.agentIcons).toEqual({});
      expect(parsed.payload.projectIcons).toEqual({});
      expect(parsed.payload.snapshotTruncated.omitted).toEqual(['agentIcons', 'projectIcons']);
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'icons_dropped',
        'connect',
        expect.objectContaining({ iconCount: 0, iconBytes: 0, iconsLeftOut: 6 }),
      );
    });

    it('deletes iconRefs (absent, not empty) for refs form and reports over_mobile_limit if still above 16 MiB', () => {
      const refsPayload: Record<string, unknown> = {
        iconRefs: { agents: { a1: 'r'.repeat(SNAPSHOT_FRAME_MAX_BYTES) }, projects: {} },
      };
      const refsFrame = fitSnapshotFrame(refsPayload, {
        form: 'refs',
        phone: true,
        trigger: 'refresh',
        items: 1,
        icons: { iconCount: 1, iconBytes: 0, iconsLeftOut: 0 },
      });
      const parsedRefs = JSON.parse(refsFrame);
      expect(parsedRefs.payload).not.toHaveProperty('iconRefs');
      expect(parsedRefs.payload.snapshotTruncated.omitted).toEqual(['iconRefs']);
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'icons_dropped',
        'refresh',
        expect.objectContaining({ iconCount: 0, iconBytes: 0, iconsLeftOut: 1 }),
      );

      // Reduced frame at exact MOBILE_WS_FRAME_MAX_BYTES reports icons_dropped (not over_mobile_limit)
      telemetryMocks.recordSnapshot.mockClear();
      const roughHugeBytes = MOBILE_WS_FRAME_MAX_BYTES + 20;
      const mobileExactSkeleton = JSON.stringify({
        type: 'snapshot',
        payload: {
          agents: { p1: [{ name: '' }] },
          snapshotTruncated: { version: 1, reason: 'frame_limit', omitted: ['iconRefs'], bytes: roughHugeBytes },
        },
      });
      const mobileExactFill = MOBILE_WS_FRAME_MAX_BYTES - Buffer.byteLength(mobileExactSkeleton);
      const mobileExactPayload: Record<string, unknown> = {
        agents: { p1: [{ name: 'm'.repeat(mobileExactFill) }] },
        iconRefs: { agents: {}, projects: {} },
      };
      const mobileExactFullBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', payload: mobileExactPayload }));
      expect(String(mobileExactFullBytes).length).toBe(String(roughHugeBytes).length);
      const mobileExactFrame = fitSnapshotFrame(mobileExactPayload, {
        form: 'refs',
        phone: true,
        trigger: 'refresh',
        items: 1,
        icons: { iconCount: 2, iconBytes: 0, iconsLeftOut: 1 },
      });
      expect(Buffer.byteLength(mobileExactFrame)).toBe(MOBILE_WS_FRAME_MAX_BYTES);
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'icons_dropped',
        'refresh',
        expect.objectContaining({ iconCount: 0, iconBytes: 0, iconsLeftOut: 3 }),
      );

      // Irreducible payload strictly above MOBILE_WS_FRAME_MAX_BYTES reports over_mobile_limit
      telemetryMocks.recordSnapshot.mockClear();
      const hugePayload: Record<string, unknown> = {
        agents: { p1: [{ name: 'b'.repeat(MOBILE_WS_FRAME_MAX_BYTES) }] },
        iconRefs: { agents: {}, projects: {} },
      };
      fitSnapshotFrame(hugePayload, {
        form: 'refs',
        phone: false,
        trigger: 'refresh',
        items: 1,
        icons: { iconCount: 2, iconBytes: 0, iconsLeftOut: 1 },
      });
      expect(telemetryMocks.recordSnapshot).toHaveBeenCalledWith(
        'over_mobile_limit',
        'refresh',
        expect.objectContaining({ iconCount: 0, iconBytes: 0, iconsLeftOut: 3 }),
      );
    });
  });
});
