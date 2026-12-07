import { describe, it, expect } from 'vitest';
import { LIVE_EVENT_MAX_BYTES, LiveEventDeduper, isLiveId, parseLiveServerEvent } from './live-protocol';

const parse = (e: unknown) => parseLiveServerEvent(JSON.stringify(e));

describe('parseLiveServerEvent', () => {
  it('reads the documented session lifecycle events', () => {
    expect(parse({ type: 'session.started', event_id: 'e1', session: { id: 'live_123', expires_at: 1788307200, status: 'active' } }))
      .toEqual({ type: 'session.started', eventId: 'e1', sessionId: 'live_123', expiresAt: 1788307200 });
    expect(parse({ type: 'session.updated', event_id: 'e2', session: { instructions: 'x' } })).toEqual({ type: 'session.updated', eventId: 'e2' });
    expect(parse({ type: 'session.paused' })).toEqual({ type: 'session.paused', eventId: undefined });
    expect(parse({ type: 'session.resumed' })).toEqual({ type: 'session.resumed', eventId: undefined });
    expect(parse({ type: 'session.usage.updated', usage: { seconds: 12.5 } })).toEqual({ type: 'session.usage.updated', eventId: undefined, seconds: 12.5 });
  });

  it.each(['close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost'])('reads session.closed with reason %s', (reason) => {
    expect(parse({ type: 'session.closed', reason, usage: { seconds: 60 } })).toEqual({ type: 'session.closed', eventId: undefined, reason, seconds: 60 });
  });

  it('keeps an unknown or missing close reason as other', () => {
    expect(parse({ type: 'session.closed', reason: 'novel' })).toMatchObject({ reason: 'other' });
    expect(parse({ type: 'session.closed' })).toMatchObject({ reason: 'other' });
  });

  it('reads transcript deltas, and drops one without text', () => {
    expect(parse({ type: 'session.input_transcript.delta', event_id: 't1', delta: 'What is', start_ms: 1000, end_ms: 1200 }))
      .toEqual({ type: 'session.input_transcript.delta', eventId: 't1', delta: 'What is' });
    expect(parse({ type: 'session.output_transcript.delta', delta: '' })).toEqual({ type: 'session.output_transcript.delta', eventId: undefined, delta: '' });
    expect(parse({ type: 'session.output_transcript.delta', delta: 7 })).toEqual({ type: 'ignored', name: 'session.output_transcript.delta' });
  });

  it('reads a delegation by id and target, and drops one with an unsafe id', () => {
    expect(parse({ type: 'session.delegation.created', event_id: 'd1', offset_ms: 1000, delegation: { id: 'item_9tA2bF3h7K9m2P5q8R1s4', type: 'delegation', target: 'client' } }))
      .toEqual({ type: 'session.delegation.created', eventId: 'd1', delegationId: 'item_9tA2bF3h7K9m2P5q8R1s4', target: 'client' });
    expect(parse({ type: 'session.delegation.created', delegation: { id: 'r1', target: 'responses' } })).toMatchObject({ target: 'responses' });
    expect(parse({ type: 'session.delegation.created', delegation: { id: '../x', target: 'client' } })).toEqual({ type: 'ignored', name: 'session.delegation.created' });
  });

  it('reads an error by code and type only, never its message', () => {
    const event = parse({
      type: 'error', event_id: 'event_error',
      error: { type: 'invalid_request_error', code: 'immutable_field_update', message: 'secret sk-test-should-not-survive', param: 'session.delegation.type', client_event_id: 'event_update' },
    });
    expect(event).toEqual({ type: 'error', eventId: 'event_error', code: 'immutable_field_update', errorType: 'invalid_request_error', clientEventId: 'event_update' });
    expect(JSON.stringify(event)).not.toContain('sk-test');
  });

  it('reads commentary and thinking acknowledgements', () => {
    expect(parse({ type: 'session.commentary.appended', client_event_id: 'c1' })).toEqual({ type: 'session.commentary.appended', eventId: undefined, clientEventId: 'c1' });
    expect(parse({ type: 'session.thinking.appended' })).toEqual({ type: 'session.thinking.appended', eventId: undefined, clientEventId: undefined });
  });

  it.each([
    ['reflected input audio', { type: 'session.input_audio.append', audio: 'AAAA' }],
    ['reflected output audio', { type: 'session.output_audio.delta', delta: 'AAAA', start_ms: 0, end_ms: 20 }],
    ['a nested Responses event', { type: 'response.event', delegation_id: 'd', event: {} }],
    ['an event this build does not know', { type: 'session.brand_new' }],
  ])('ignores %s', (_n, e) => {
    expect(parse(e)).toMatchObject({ type: 'ignored' });
  });

  it.each([
    ['not JSON', 'not json'],
    ['a JSON array', '[1,2]'],
    ['no type', '{"event_id":"x"}'],
    ['a type with odd characters', '{"type":"session.closed<script>"}'],
    ['null', 'null'],
  ])('ignores %s without throwing', (_n, raw) => {
    expect(parseLiveServerEvent(raw)).toEqual({ type: 'ignored' });
  });

  it('drops an oversized frame unread', () => {
    const big = JSON.stringify({ type: 'session.closed', reason: 'expired', pad: 'x'.repeat(LIVE_EVENT_MAX_BYTES) });
    expect(parseLiveServerEvent(big)).toEqual({ type: 'ignored' });
    expect(parseLiveServerEvent(Buffer.from(big))).toEqual({ type: 'ignored' });
  });

  it('reads Buffer and fragmented frames', () => {
    const json = JSON.stringify({ type: 'session.paused', event_id: 'b1' });
    expect(parseLiveServerEvent(Buffer.from(json))).toEqual({ type: 'session.paused', eventId: 'b1' });
    expect(parseLiveServerEvent([Buffer.from(json.slice(0, 5)), Buffer.from(json.slice(5))])).toEqual({ type: 'session.paused', eventId: 'b1' });
  });

  it('drops an event id that is not a plain token', () => {
    expect(parse({ type: 'session.paused', event_id: 'a b' })).toEqual({ type: 'session.paused', eventId: undefined });
  });
});

describe('isLiveId', () => {
  it('accepts plain tokens only', () => {
    expect(isLiveId('live_123')).toBe(true);
    for (const bad of ['', '../x', 'a/b', 'a?b', 'x'.repeat(129), 5, null]) expect(isLiveId(bad)).toBe(false);
  });
});

describe('LiveEventDeduper', () => {
  it('passes an id once, always passes events without one, and forgets the oldest past its bound', () => {
    const d = new LiveEventDeduper(2);
    expect(d.first('a')).toBe(true);
    expect(d.first('a')).toBe(false);
    expect(d.first(undefined)).toBe(true);
    expect(d.first(undefined)).toBe(true);
    d.first('b');
    d.first('c');
    expect(d.first('a')).toBe(true);
  });
});
