import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEDERATED_REQUEST_LIMITS } from '../../shared/dispatcher-federation-requests';
import { publishChatEvent } from './agent-runtime/chat-event-bus';
import { HOOK_TURN_STALE_MS, publishAppEvent, publishFromHookEvent, resetAppEventBus } from './app-event-bus';
import {
  _resetRemoteTurnProvenanceForTesting,
  hasDirectRemoteWireInput as hasInput,
  prepareDirectRemoteWireInput as prepare,
} from './remote-turn-provenance';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const agentId = 'local';
let seq = 0;
function stamp(turnId: string, sessionId: string) {
  return { v: 2 as const, agentId, sessionId, turnId, seq: ++seq, ts: Date.now() };
}
function start(turnId: string, trigger: 'prompt' | 'system' = 'prompt', sessionId = 'session') {
  publishChatEvent({ ...stamp(turnId, sessionId), type: 'turn_started', data: { trigger } });
}
function end(turnId: string, sessionId = 'session') {
  publishChatEvent({ ...stamp(turnId, sessionId), type: 'turn_ended', data: { stopReason: 'end_turn' } });
}

// Subscribe before the local turn starts without leaving a remote reservation.
function startLocal(turnId: string, trigger: 'prompt' | 'system' = 'prompt') {
  prepare(agentId).notSubmitted();
  start(turnId, trigger);
}

beforeEach(() => {
  seq = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  _resetRemoteTurnProvenanceForTesting();
  resetAppEventBus();
  vi.useRealTimers();
});

describe('direct remote wire input', () => {
  it('attributes the next turn to the target only and ignores unrelated turn ends', () => {
    prepare(agentId).accepted('woke');
    expect(hasInput(agentId)).toBe(true);
    expect(hasInput('other')).toBe(false);
    start('first');
    end('older');
    expect(hasInput(agentId)).toBe(true);
    end('first');
    expect(hasInput(agentId)).toBe(false);
    start('local');
    expect(hasInput(agentId)).toBe(false);
  });

  it('moves a provisional prompt to the next turn when the driver reports queued', () => {
    startLocal('local');
    expect(hasInput(agentId)).toBe(false);
    const input = prepare(agentId);
    expect(hasInput(agentId)).toBe(true);
    input.accepted('queued');
    expect(hasInput(agentId)).toBe(false);
    end('local');
    expect(hasInput(agentId)).toBe(true);
    start('next');
    expect(hasInput(agentId)).toBe(true);
    end('next');
    expect(hasInput(agentId)).toBe(false);
  });

  it('keeps pending work separate from provider-initiated turns', () => {
    prepare(agentId, 'queued');
    start('provider', 'system');
    expect(hasInput(agentId)).toBe(false);
    prepare(agentId, 'steer').accepted('steer');
    expect(hasInput(agentId)).toBe(true);
    end('provider');
    start('user');
    expect(hasInput(agentId)).toBe(true);
  });

  it.each(['prompt', 'system'] as const)('withdraws only the failed steer in a %s turn', (trigger) => {
    startLocal('current', trigger);
    const first = prepare(agentId, 'steer');
    const second = prepare(agentId, 'steer');
    first.notSubmitted();
    expect(hasInput(agentId)).toBe(true);
    second.notSubmitted();
    expect(hasInput(agentId)).toBe(false);
  });

  it('consumes a queued reservation reclassified as steer without carrying it into idle time', () => {
    startLocal('current');
    const input = prepare(agentId, 'queued');
    expect(hasInput(agentId)).toBe(false);
    input.accepted('steer');
    expect(hasInput(agentId)).toBe(true);
    end('current');
    expect(hasInput(agentId)).toBe(false);
  });

  it('does not requeue a late receipt after the reserved turn has started', () => {
    const input = prepare(agentId);
    start('first');
    input.accepted('queued');
    expect(hasInput(agentId)).toBe(true);
    end('first');
    expect(hasInput(agentId)).toBe(false);
  });

  it('allows a steer prepared while idle to reach the first system turn only', () => {
    const input = prepare(agentId);
    start('first', 'system');
    input.accepted('steer');
    expect(hasInput(agentId)).toBe(true);
    const late = prepare(agentId, 'steer');
    start('second', 'system');
    expect(hasInput(agentId)).toBe(false);
    late.accepted('steer');
    expect(hasInput(agentId)).toBe(false);
    end('second');
    expect(hasInput(agentId)).toBe(false);
  });

  it('defers an input reclassified as queued even during system work', () => {
    startLocal('background', 'system');
    const input = prepare(agentId);
    expect(hasInput(agentId)).toBe(true);
    input.accepted('queued');
    expect(hasInput(agentId)).toBe(false);
    end('background');
    expect(hasInput(agentId)).toBe(true);
  });

  it('discards work on session replacement and ignores receipts from before sleep', () => {
    prepare(agentId);
    start('old');
    prepare(agentId, 'queued');
    start('new', 'prompt', 'replacement');
    expect(hasInput(agentId)).toBe(false);
    const beforeSleep = prepare(agentId);
    publishAppEvent({ type: 'agent.asleep', agentId });
    beforeSleep.accepted('queued');
    expect(hasInput(agentId)).toBe(false);
  });

  it('starts fresh tracking when an agent ID is reused after deletion', () => {
    prepare(agentId);
    publishAppEvent({ type: 'agent.deleted', agentId, projectPath: '/project' });
    expect(hasInput(agentId)).toBe(false);
    prepare(agentId);
    start('new');
    end('new');
    expect(hasInput(agentId)).toBe(false);
  });

  it.each(['idle', 'prompt', 'system'] as const)('expires %s inputs at the original deadline', (state) => {
    if (state !== 'idle') startLocal('current', state);
    const input = prepare(agentId);
    vi.advanceTimersByTime(FEDERATED_REQUEST_LIMITS.ttl - 1);
    input.accepted('prompt');
    expect(hasInput(agentId)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(hasInput(agentId)).toBe(false);
  });

  it('keeps exactly the pending limit, evicting the oldest on overflow', () => {
    const inputs = Array.from({ length: FEDERATED_REQUEST_LIMITS.queued }, () => prepare(agentId));
    for (const input of inputs.slice(1)) input.notSubmitted();
    expect(hasInput(agentId)).toBe(true);
    const newer = Array.from({ length: FEDERATED_REQUEST_LIMITS.queued }, () => prepare(agentId));
    for (const input of newer) input.notSubmitted();
    expect(hasInput(agentId)).toBe(false);
  });

  it('enforces the same bound when a driver moves active input back to the queue', () => {
    startLocal('running');
    const current = prepare(agentId);
    vi.advanceTimersByTime(1);
    const waiting = Array.from({ length: FEDERATED_REQUEST_LIMITS.queued }, () => prepare(agentId, 'queued'));
    current.accepted('queued');
    end('running');
    for (const input of waiting.slice(1)) input.notSubmitted();
    expect(hasInput(agentId)).toBe(true);
    // Only the requeued input should remain. It expires just before the waiting batch.
    vi.advanceTimersByTime(FEDERATED_REQUEST_LIMITS.ttl - 1);
    expect(hasInput(agentId)).toBe(false);
  });

  it('preserves attribution across hook continuations but resets it at a fresh prompt', () => {
    prepare(agentId);
    publishAppEvent({ type: 'turn.started', via: 'hook', agentId, prompt: true });
    publishAppEvent({ type: 'turn.started', via: 'hook', agentId, continuation: true });
    expect(hasInput(agentId)).toBe(true);
    publishAppEvent({ type: 'turn.started', via: 'hook', agentId, prompt: true });
    expect(hasInput(agentId)).toBe(false);
  });

  it('measures terminal inactivity from the last tool hook', () => {
    prepare(agentId);
    publishFromHookEvent(agentId, { kind: 'pre_tool' });
    vi.advanceTimersByTime(HOOK_TURN_STALE_MS - 1);
    publishFromHookEvent(agentId, { kind: 'post_tool' });
    vi.advanceTimersByTime(HOOK_TURN_STALE_MS - 1);
    expect(hasInput(agentId)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(hasInput(agentId)).toBe(false);
  });
});
