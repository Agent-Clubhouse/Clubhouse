import { describe, expect, it } from 'vitest';
import type { FeedbackDiagnosticLine, FeedbackDiagnostics } from '../../../shared/feedback-types';
import { normalizeDiagnostics } from '../../vendor/framebriar/adapters/node/index.mjs';
import { OPERATION_BY_EVENT, toDiagnosticsV1, type DiagnosticsV1Delivery } from './feedback-diagnostics-v1';

const windowTimes = { windowStart: '2026-01-01T00:00:00Z', windowEnd: '2026-01-01T00:05:00Z' };
const line: FeedbackDiagnosticLine = {
  at: '2026-01-01T00:02:00Z', level: 'warn', ns: 'core:annex-client', event: 'annex.client.state',
};
const empty = { v: 1, ...windowTimes, lines: 0, bytes: 0, dropped: 0, droppedAttrs: 0, entries: [] } as const;

function capture(lines: FeedbackDiagnosticLine[]): FeedbackDiagnostics {
  return { status: 'available', ...windowTimes, lines, bytes: 12345, dropped: 2 };
}

function attach(lines: FeedbackDiagnosticLine[], delivery?: DiagnosticsV1Delivery) {
  return toDiagnosticsV1(capture(lines), { status: 'attached', lines: lines.length }, delivery);
}

describe('diagnostics v1 outcomes', () => {
  it('removes captured data, drop counts and delivery when the reporter opts out', () => {
    expect(toDiagnosticsV1(capture([line]), { status: 'left_out', reason: 'reporter' }, { queued: 1 }))
      .toStrictEqual({ ...empty, state: 'left_out' });
  });

  it.each([
    ['no_lines', 'none', 'empty'], ['collection_failed', 'unavailable', 'provider-failed'],
    ['not_connected', 'none', 'not_connected'], ['no_review', 'none', 'no_review'],
  ] as const)('maps %s before SDK normalization', (reason, state, mapped) => {
    expect(toDiagnosticsV1(capture([line]), { status: 'none', reason }, { queued: 5 }))
      .toStrictEqual({ ...empty, state, reason: mapped });
  });

  it('recounts only valid entries, omits empty attrs and agrees with the SDK on the attached payload', () => {
    const result = attach([
      { ...line, ns: 'invalid ns', attrs: { private: 'hidden' } }, { ...line, event: 'user/path' },
      { ...line, event: 'x'.repeat(65) },
      { ...line, at: '2026-01-01' }, { ...line, at: '2026-14-01T00:00:00Z' },
      { ...line, attrs: { error: 'private' } },
    ], { queued: 0, lastResult: 'ok' });
    expect(result).toStrictEqual({
      ...empty, state: 'attached', lines: 1, bytes: Buffer.byteLength(JSON.stringify([line])),
      dropped: 7, droppedAttrs: 1, entries: [line], delivery: { queued: 0, lastResult: 'ok' },
    });
    expect(normalizeDiagnostics(result)).toStrictEqual(result);
  });

  it('turns an entirely invalid attachment into unavailable without delivery', () => {
    expect(attach([{ ...line, ns: '' }], { queued: 42 }))
      .toStrictEqual({ ...empty, state: 'unavailable', reason: 'invalid', dropped: 3 });
  });
});

describe('operation and attribute projection', () => {
  it('assigns only the defined operations and overrides an unrelated operation on a known event', () => {
    const operations = {
      'annex.server.starting': 'server.start', 'annex.server.start_failed': 'server.start',
      'annex.server.listen_failed': 'server.listen', 'annex.pairing.listen_failed': 'pairing.listen',
      'annex.ws.snapshot_failed': 'snapshot.send', 'annex.ws.broadcast_failed': 'broadcast.send',
      'annex.client.connecting': 'connect', 'annex.client.identity_failed': 'identity.fetch',
      'annex.client.identity_error': 'identity.fetch', 'annex.client.discovery_failed': 'discovery.start',
      'chat.starting': 'chat.start', 'chat.start_failed': 'chat.start', 'chat.stopping': 'chat.stop',
      'chat.probe_failed': 'chat.probe', 'agent.kill_failed': 'agent.kill',
      'feedback.start_failed': 'feedback.start', 'feedback.send_failed': 'feedback.send',
    };
    expect(Object.fromEntries(OPERATION_BY_EVENT)).toStrictEqual(operations);
    const result = attach([{ ...line, event: 'feedback.send_failed', attrs: { operation: 'connect' } }, line]);
    expect(result.entries).toStrictEqual([{ ...line, event: 'feedback.send_failed', attrs: { operation: 'feedback.send' } }, line]);
  });

  it('reduces private CLI names and negotiation preferences and rejects open-ended attributes', () => {
    const attrs = {
      fromState: 'connected', toState: 'offline', failure: 'timeout', count: 0, durationMs: 1.25,
      driver: 'codex_app_server', provider: 'private-cli', link: 'mtls-first',
      reason: 'private', operation: 'local.command', token: 'secret', host: 'private.local',
      backoffMs: -1, bytes: Infinity, attempt: '2',
    };
    const result = attach([{ ...line, attrs }]);
    expect(result.entries).toStrictEqual([{ ...line, attrs: {
      fromState: 'connected', toState: 'offline', failure: 'timeout', count: 0, durationMs: 1.25,
      driver: 'codex_app_server', provider: 'custom', link: 'unknown',
    } }]);
    expect(result.droppedAttrs).toBe(7);
  });

  it('retains observed links and allowed operations, dropping private words even when token-shaped', () => {
    const result = attach([
      { ...line, attrs: { link: 'mtls', operation: 'identity.fetch', provider: 'codex-cli' } },
      { ...line, attrs: { link: 'bearer', driver: 'local-tool' } },
      { ...line, attrs: { link: 'unknown', provider: '', driver: 3 } },
      { ...line, attrs: { link: 'proxy', failure: 'private', fromState: 'secret', toState: 'internal' } },
    ]);
    expect(result.entries.map(entry => entry.attrs)).toStrictEqual([
      { link: 'mtls', operation: 'identity.fetch', provider: 'codex-cli' },
      { link: 'bearer', driver: 'custom' }, { link: 'unknown' }, undefined,
    ]);
    expect(result.droppedAttrs).toBe(6);
  });

  it('lowercases UUIDs and accepts only well-shaped pseudonyms and spans', () => {
    const id = 'ABCDEF01-2345-6789-ABCD-0123456789AB';
    const ref = 'abcdef0123456789';
    const result = attach([
      { ...line, attrs: { attemptId: id, connectionId: id, traceId: ref + ref, peerRef: ref, spanId: ref, agentRef: ref } },
      { ...line, attrs: { attemptId: ref, connectionId: 'private', traceId: id, spanId: id, agentRef: ref.toUpperCase(), peerRef: 'secret' } },
      { ...line, attrs: { traceId: ref, peerRef: ref.slice(1), agentRef: ref + 'a' } },
    ]);
    expect(result.entries.map(entry => entry.attrs)).toStrictEqual([
      { attemptId: id.toLowerCase(), connectionId: id.toLowerCase(), traceId: ref + ref, peerRef: ref, spanId: ref, agentRef: ref },
      { traceId: id.toLowerCase() }, undefined,
    ]);
    expect(result.droppedAttrs).toBe(8);
  });

  it('separates actual exit codes from unobserved chat exits and preserves a known reason', () => {
    const chat = { ...line, event: 'chat.ended' };
    const result = attach([
      { ...chat, attrs: { exitCode: 0 } }, { ...chat, attrs: { exitCode: 0, reason: 'idle_timeout' } },
      { ...line, attrs: { exitCode: 0, statusCode: 100, closeCode: 1000 } },
      { ...line, attrs: { exitCode: 255, statusCode: 599, closeCode: 4999 } },
      { ...line, attrs: { exitCode: 256, statusCode: 600, closeCode: 5000 } },
      { ...line, attrs: { exitCode: -1, statusCode: 99, closeCode: 999, reason: 'killed' } },
    ]);
    expect(result.entries.map(entry => entry.attrs)).toStrictEqual([
      { reason: 'exit_code_unavailable' }, { reason: 'idle_timeout' },
      { exitCode: 0, statusCode: 100, closeCode: 1000 }, { exitCode: 255, statusCode: 599, closeCode: 4999 },
      { reason: 'exit_code_unavailable' }, { reason: 'killed' },
    ]);
    expect(result.droppedAttrs).toBe(8);
  });
});

describe('delivery and retention', () => {
  it('requires a safe nonnegative queue count', () => {
    for (const queued of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(attach([line], { queued, lastResult: 'ok' })).not.toHaveProperty('delivery');
    }
  });

  it('keeps known failure results and defaults absent or private words to unknown', () => {
    expect(attach([line], { queued: 1 }).delivery).toStrictEqual({ queued: 1, lastResult: 'unknown' });
    expect(attach([line], { queued: 2, lastResult: 'private' }).delivery).toStrictEqual({ queued: 2, lastResult: 'unknown' });
    const delivery = { queued: Number.MAX_SAFE_INTEGER, lastResult: 'tls' };
    expect(attach([line], delivery).delivery).toStrictEqual(delivery);
  });

  it('retains an exact 64 KiB suffix when the byte budget binds before the line count', () => {
    // Each entry occupies 256 bytes plus a separator. 255 entries and the brackets fill the budget.
    const full = {
      ...line, ns: 'a'.repeat(64), event: 'b'.repeat(64), attrs: { traceId: 'c'.repeat(32), count: 1 },
    };
    const result = attach([line, ...Array.from({ length: 255 }, () => full)]);
    expect(result).toMatchObject({ lines: 255, bytes: 65_536, dropped: 3 });
    expect(result.entries[0]).toStrictEqual(full);
  });

  it('drops the oldest entries over the 500 line limit and recalculates bytes', () => {
    const kept = Array.from({ length: 500 }, () => line);
    const result = attach([{ ...line, level: 'debug' }, ...kept]);
    expect(result.entries).toEqual(kept);
    expect(result).toMatchObject({ lines: 500, dropped: 3, bytes: Buffer.byteLength(JSON.stringify(kept)) });
  });
});
