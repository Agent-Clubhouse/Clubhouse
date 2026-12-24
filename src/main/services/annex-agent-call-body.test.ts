import { describe, expect, it } from 'vitest';
import { WAKE_TOOL } from '../../shared/connection-grants';
import { guardedGroupAgentCallEnvelope, parseBody, parseHeldMessageQuery, receiptOf } from './annex-agent-call-body';
import { AGENT_CALL_MAX_BYTES, AGENT_CALL_VERSION } from './annex-agent-call-peers';

const EPOCH = { sender: 'a'.repeat(64), receiver: 'b'.repeat(64) };
const ISSUED = '2026-12-23T10:00:00.000Z';
const HELD_ID = `held_${Date.parse(ISSUED).toString(36)}_01234567-89ab-cdef-0123-456789abcdef`;
const call = (over: Record<string, unknown> = {}) => ({
  v: AGENT_CALL_VERSION, callId: 'call-1', from: { agentId: 'a1', name: 'Ada' }, to: 'b1', tool: 'get_status', args: {} as Record<string, unknown>, ...over,
});
const wake = (over: Record<string, unknown> = {}) => call({ tool: WAKE_TOOL, epoch: EPOCH, wake: { version: 1, issuedAt: ISSUED }, ...over });
const held = (over: Record<string, unknown> = {}) => call({
  callId: HELD_ID, tool: 'send_message', args: { message: 'hi', hold_if_sleeping: true }, epoch: EPOCH, heldMessage: { version: 1, issuedAt: ISSUED }, ...over,
});

describe('reading an agent call from another computer', () => {
  it('copies the fields a call has, and drops ones it does not know', () => {
    expect(parseBody(call({ later: 1, from: { agentId: 'a1', name: 'Ada', role: 'admin' } }))).toEqual(call());
  });

  it.each([
    ['another version', { v: 99 }], ['no caller name', { from: { agentId: 'a1' } }], ['a caller that names a machine', { from: { agentId: 'a1@m', name: 'Ada' } }],
    ['arguments that are a list', { args: [] }], ['an epoch with one end', { epoch: { sender: 'x' } }], ['a negative depth', { context: { rootId: 'r', depth: -1 } }],
    ['an answer to an approval nobody asked for', { groupApproval: ['r1'] }], ['a wake answer without a wake', { wakeApproval: ['r1'] }],
    ['the hold argument without a held message', { tool: 'send_message', args: { hold_if_sleeping: true } }],
  ])('refuses %s', (_label, over) => {
    expect(parseBody(call(over))).toBeNull();
  });

  it('reads a wake, and only with its own tool, pairing and fields', () => {
    expect(parseBody(wake({ wakeApproval: ['r1', 'r2'] }))).toMatchObject({ wake: { version: 1 }, wakeApproval: ['r1', 'r2'] });
    for (const over of [{ tool: 'send_message' }, { epoch: undefined }, { wakeApproval: [] }, { wakeApproval: ['1', '2', '3'] }, { later: 1 }]) {
      expect(parseBody(wake(over))).toBeNull();
    }
  });

  it('reads a held message, whose id must carry the time it was sent', () => {
    expect(parseBody(held())).toMatchObject({ callId: HELD_ID, heldMessage: { issuedAt: ISSUED } });
    for (const over of [{ callId: 'call-1' }, { heldMessage: { version: 1, issuedAt: '2026-12-23T10:00:01.000Z' } }, { tool: 'send_file' }, { args: { message: 'hi' } },
      { from: { agentId: 'a1', name: 'Ada', role: 'admin' } }]) expect(parseBody(held(over))).toBeNull();
  });

  it('gives a wake or held call of its own, which later changes to the received one do not reach', () => {
    const raw = held(); const read = parseBody(raw)!;
    raw.args.message = 'changed';
    expect(read.args.message).toBe('hi');
  });
});

describe('which answers may be kept for a repeated request', () => {
  it('keeps none for a group call, a wake, a held message, or anything it cannot read', () => {
    expect(guardedGroupAgentCallEnvelope(JSON.stringify(call()))).toBe(false);
    for (const body of [undefined, 'not json', '[]', JSON.stringify(call({ group: null })), JSON.stringify(wake()), JSON.stringify(held()), JSON.stringify(call({ v: 99 })),
      JSON.stringify(call({ args: { message: 'x'.repeat(AGENT_CALL_MAX_BYTES) } }))]) expect(guardedGroupAgentCallEnvelope(body)).toBe(true);
  });
});

describe('the receipt in an answer', () => {
  const receipt = { callId: 'call-1', state: 'delivered', receiptAt: ISSUED };
  it('is read only for this call, in a known state, with a time once it is final', () => {
    expect(receiptOf({ delivery: receipt }, 'call-1')).toEqual(receipt);
    expect(receiptOf({ delivery: { callId: 'call-1', state: 'retry_later' } }, 'call-1')).toEqual({ callId: 'call-1', state: 'retry_later' });
    expect(receiptOf({ delivery: receipt }, 'call-2')).toBeUndefined();
    for (const over of [{ state: 'done' }, { receiptAt: undefined }, { state: 'refused', receiptAt: 'soon' }, { reason: 'x'.repeat(201) }]) {
      expect(receiptOf({ delivery: { ...receipt, ...over } }, 'call-1')).toBeUndefined();
    }
    for (const raw of [null, 'delivered', {}]) expect(receiptOf(raw, 'call-1')).toBeUndefined();
  });
});

describe('asking about a held message', () => {
  it('takes exactly the five fields, and agents by their own ids only', () => {
    const query = { callId: HELD_ID, callerId: 'a1', targetId: 'b1', payloadHash: 'c'.repeat(64), epoch: EPOCH };
    expect(parseHeldMessageQuery(query)).toEqual(query);
    for (const over of [{ callerId: 'a1@m' }, { payloadHash: 'C'.repeat(64) }, { later: 1 }, { epoch: { ...EPOCH, later: 1 } }, { callId: 'x@m' }]) {
      expect(parseHeldMessageQuery({ ...query, ...over })).toBeNull();
    }
  });
});
