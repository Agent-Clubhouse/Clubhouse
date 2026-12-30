import { afterEach, expect, it, vi } from 'vitest';
import { CONTEXT_SNAPSHOT_EVENT, type ContextTelemetryRecord } from '../../shared/context-telemetry';
import { getAttributeSpec } from '../../shared/telemetry/attributes';
import { recordContextSnapshot } from './context-telemetry';
import { passThroughSink } from './__test-utils__/producing-runtime';
import { abortPending, beginPending, setLocalSink, tel } from './facade';

const record: ContextTelemetryRecord = {
  schemaVersion: 1, timestamp: '2026-12-30T00:00:00.000Z', eventKind: 'turn',
  role: 'controller', agentIdHash: '0000000000000000', projectIdHash: null, sessionIdHash: '1111111111111111',
  provider: 'codex-cli', model: 'openai/gpt-5.5', sessionAgeMs: 900, state: 'idle',
  contextWindowTokens: 3000, usedTokens: 1000, fillRatio: 0.3333, inputTokens: 15, cachedInputTokens: 0,
  outputTokens: null, cacheWriteTokens: null, compactAtTokens: null, compactionTrigger: null,
  compactionBeforeTokens: null, compactionAfterTokens: null,
};

afterEach(() => {
  abortPending();
  setLocalSink(null);
});

it('does not produce a telemetry signal when local signal recording is off, even during export startup', () => {
  beginPending();
  const send = vi.spyOn(tel, 'event');
  recordContextSnapshot(record, { agentId: 'agent-id', sessionId: 'session-id' });
  expect(send).not.toHaveBeenCalled();
});

it('maps to registered enums, integers and hash attributes, preserving zero and omitting null', () => {
  const send = vi.spyOn(tel, 'event');
  setLocalSink(passThroughSink());
  recordContextSnapshot(record, { agentId: 'agent-id', sessionId: 'session-id' });
  const [[event, attrs]] = send.mock.calls;
  expect(event).toBe(CONTEXT_SNAPSHOT_EVENT);
  expect(Object.fromEntries((attrs ?? []).map(attr => [attr.key, attr.value]))).toEqual({
    'clubhouse.agent.id_hash': 'agent-id',
    'clubhouse.context.session.id_hash': 'session-id',
    'clubhouse.context.event_kind': 'turn',
    'clubhouse.context.agent_role': 'controller',
    'clubhouse.context.agent_state': 'idle',
    'clubhouse.context.session_age_ms': 900,
    'clubhouse.context.window_tokens': 3000,
    'clubhouse.context.used_tokens': 1000,
    'clubhouse.context.fill_ratio_bp': 3333,
    'clubhouse.context.input_tokens': 15,
    'clubhouse.context.cached_input_tokens': 0,
    'clubhouse.orchestrator': 'codex-cli',
    'clubhouse.model.exact': 'gpt-5.5',
    'clubhouse.model.family': 'gpt-5',
  });
  for (const attr of attrs ?? []) expect(getAttributeSpec(attr.key)?.kind).toBe(attr.kind);
});
