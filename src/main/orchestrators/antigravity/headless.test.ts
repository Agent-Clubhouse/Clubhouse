import { describe, expect, it } from 'vitest';
import type { StreamJsonEvent } from '../../services/jsonl-parser';
import { createAntigravityHeadlessNormalizer } from './headless';
const event = (value: unknown) => value as StreamJsonEvent;
const initialized = () => {
  const normalize = createAntigravityHeadlessNormalizer();
  normalize(event({ event: 'init', init: { permission_mode: 'always-proceed' } }));
  return normalize;
};
describe('Antigravity print protocol', () => {
  it('maps initialization, text and final metadata from the documented event envelopes', () => {
    const normalize = createAntigravityHeadlessNormalizer();
    expect(normalize(event({ event: 'init', conversation_id: 'c1', init: { permission_mode: 'always-proceed', tools: ['mcp_clubhouse_status'] } }))).toEqual([{ type: 'system', subtype: 'init', session_id: 'c1', tools: ['mcp_clubhouse_status'] }]);
    expect(normalize(event({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'hello' } }))[0].type).toBe('assistant');
    expect(normalize(event({ event: 'result', result: { status: 'SUCCESS', response: 'hello', conversation_id: 'c1', duration_seconds: 1.5, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 4 } } }))).toEqual([{ type: 'result', subtype: 'success', is_error: false, result: 'hello', session_id: 'c1', duration_ms: 1500, message: { usage: { input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 2, cached_input_tokens: 4 } } }]);
  });
  it.each(['ERROR', 'INVALID', 'WAITING', 'RUNNING', 'FUTURE', undefined])('refuses terminal status %s', (status) => {
    expect(initialized()(event({ event: 'result', result: { status, response: 'partial' } }))[0]).toMatchObject({ type: 'result', is_error: true });
  });
  it.each(['CANCELED', 'INTERRUPTED'])('maps %s to interruption', (status) => {
    expect(initialized()(event({ event: 'result', result: { status } }))[0]).toMatchObject({ subtype: 'cancelled', is_error: true });
  });
  it('requires the effective Full access initialization, not a successful process exit alone', () => {
    const normalize = createAntigravityHeadlessNormalizer();
    normalize(event({ event: 'init', init: { permission_mode: 'request-review' } }));
    expect(normalize(event({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }))[0]).toMatchObject({ is_error: true, result: expect.stringContaining('did not confirm Full access') });
  });
  it('records tool calls once and refuses a soft-denied approval even when agy returns SUCCESS', () => {
    const normalize = initialized();
    const step = { step_index: 4, step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'inert' } } };
    expect(normalize(event({ event: 'step_update', step_update: { ...step, state: 'ACTIVE' } }))).toHaveLength(1);
    const end = normalize(event({ event: 'step_update', step_update: { ...step, state: 'DONE', tool_info: { ...step.tool_info, error: { type: 'permission_denied', message: 'approval unavailable' } } } }));
    expect(end).toHaveLength(1);
    expect(normalize(event({ event: 'result', result: { status: 'SUCCESS', response: 'not done' } }))[0]).toMatchObject({ is_error: true, result: expect.stringContaining('required approval') });
    expect(initialized()(event({ event: 'result', result: { status: 'SUCCESS', response: 'independent' } }))[0].is_error).toBe(false);
  });
  it('ignores unknown events', () => expect(initialized()(event({ event: 'future' }))).toEqual([]));
});
