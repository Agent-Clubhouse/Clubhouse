import { describe, expect, it } from 'vitest';
import { WAKE_TOOL } from '../../shared/connection-grants';
import { guardedGroupAgentCallEnvelope, parseBody, parseHeldMessageQuery, receiptOf } from './annex-agent-call-body';
import { AGENT_CALL_MAX_BYTES, AGENT_CALL_VERSION } from './annex-agent-call-peers';

const EPOCH = { sender: 'a'.repeat(64), receiver: 'b'.repeat(64) };
const ISSUED = '2026-12-23T10:00:00.000Z';
const HELD_ID = `held_${Date.parse(ISSUED).toString(36)}_01234567-89ab-cdef-0123-456789abcdef`;
const HOST_FINGERPRINT = Array(16).fill('aa').join(':');
const call = (over: Record<string, unknown> = {}) => ({
  v: AGENT_CALL_VERSION, callId: 'call-1', from: { agentId: 'a1', name: 'Ada' }, to: 'b1', tool: 'get_status', args: {} as Record<string, unknown>, ...over,
});
const group = (over: Record<string, unknown> = {}) => call({
  group: { version: 1, id: 'grp_1', createdAt: ISSUED, host: HOST_FINGERPRINT }, groupIssuedAt: ISSUED, ...over,
});
const wake = (over: Record<string, unknown> = {}) => call({ tool: WAKE_TOOL, epoch: EPOCH, wake: { version: 1, issuedAt: ISSUED }, ...over });
const held = (over: Record<string, unknown> = {}) => call({
  callId: HELD_ID, tool: 'send_message', args: { message: 'hi', hold_if_sleeping: true }, epoch: EPOCH, heldMessage: { version: 1, issuedAt: ISSUED }, ...over,
});

describe('reading an agent call from another computer', () => {
  it('copies the fields a call has, and drops ones it does not know', () => {
    expect(parseBody(call({ later: 1, from: { agentId: 'a1', name: 'Ada', role: 'admin' } }))).toEqual(call());
  });

  it('accepts exact boundary lengths for ids, tool, context depth, and issued timestamps', () => {
    const exact100Issued = `Wed, 23 Dec 2026 10:00:00 GMT (${'a'.repeat(68)})`;
    expect(parseBody(call({
      callId: 'c', to: 't'.repeat(200), tool: 'x', from: { agentId: 'a', name: 'n'.repeat(200) },
      context: { rootId: 'r', depth: 0 },
    }))).not.toBeNull();
    expect(parseBody(call({ callId: 'c'.repeat(200), tool: 'x'.repeat(100) }))).not.toBeNull();
    expect(parseBody(group({ groupIssuedAt: '1' }))).not.toBeNull();
    expect(parseBody(group({ groupIssuedAt: exact100Issued }))).not.toBeNull();
  });

  it.each([
    ['another version', { v: 99 }], ['no caller name', { from: { agentId: 'a1' } }], ['a caller that names a machine', { from: { agentId: 'a1@m', name: 'Ada' } }],
    ['an empty caller id', { from: { agentId: '', name: 'Ada' } }], ['an oversized caller id', { from: { agentId: 'a'.repeat(201), name: 'Ada' } }],
    ['an empty callId', { callId: '' }], ['an oversized callId', { callId: 'c'.repeat(201) }],
    ['an empty tool name', { tool: '' }], ['an oversized tool name', { tool: 't'.repeat(101) }],
    ['arguments that are a list', { args: [] }], ['an epoch with one end', { epoch: { sender: 'x' } }], ['a negative depth', { context: { rootId: 'r', depth: -1 } }],
    ['an answer to an approval nobody asked for', { groupApproval: ['r1'] }], ['a groupIssuedAt without a group', { groupIssuedAt: ISSUED }],
    ['a wake answer without a wake', { wakeApproval: ['r1'] }],
    ['the hold argument without a held message', { tool: 'send_message', args: { hold_if_sleeping: true } }],
  ])('refuses %s', (_label, over) => {
    expect(parseBody(call(over))).toBeNull();
  });

  it('reads a group call only with its issued timestamp, exact fields, and strict sender fields', () => {
    expect(parseBody(group({ groupApproval: ['r1'] }))).toMatchObject({ group: { id: 'grp_1' }, groupIssuedAt: ISSUED, groupApproval: ['r1'] });
    const over100Issued = `Wed, 23 Dec 2026 10:00:00 GMT (${'a'.repeat(69)})`;
    for (const over of [
      { groupIssuedAt: undefined }, { groupIssuedAt: 'not-a-date' }, { groupIssuedAt: 2026 }, { groupIssuedAt: over100Issued },
      { later: 1 }, { wake: { version: 1, issuedAt: ISSUED } }, { from: { agentId: 'a1', name: 'Ada', role: 'admin' } },
    ]) {
      expect(parseBody(group(over))).toBeNull();
    }
  });

  it('reads a wake, and only with its own tool, pairing and fields', () => {
    expect(parseBody(wake({ wakeApproval: ['r1', 'r2'] }))).toMatchObject({ wake: { version: 1 }, wakeApproval: ['r1', 'r2'] });
    for (const over of [{ tool: 'send_message' }, { epoch: undefined }, { wake: { version: 1, issuedAt: 'not-a-date' } },
      { wakeApproval: [] }, { wakeApproval: ['1', '2', '3'] }, { later: 1 }]) {
      expect(parseBody(wake(over))).toBeNull();
    }
  });

  it('reads a held message, whose id must carry the time it was sent', () => {
    expect(parseBody(held())).toMatchObject({ callId: HELD_ID, heldMessage: { issuedAt: ISSUED } });
    for (const over of [
      { callId: 'call-1' }, { callId: `x${HELD_ID}` }, { callId: `${HELD_ID}x` },
      { heldMessage: { version: 1, issuedAt: '2026-12-23T10:00:01.000Z' } }, { tool: 'send_file' }, { args: { message: 'hi' } },
      { epoch: { sender: 'legacy', receiver: 'b'.repeat(64) } }, { later: 1 },
      { from: { agentId: 'a1', name: 'Ada', role: 'admin' } },
    ]) expect(parseBody(held(over))).toBeNull();
  });

  it('gives a group, wake or held call of its own, which later changes to the received one do not reach', () => {
    for (const raw of [group({ args: { message: 'hi' } }), wake({ args: { message: 'hi' } }), held()]) {
      const read = parseBody(raw)!;
      raw.args.message = 'changed';
      expect(read.args.message).toBe('hi');
    }
  });
});

describe('which answers may be kept for a repeated request', () => {
  it('keeps none for a group call, a wake, a held message, oversized UTF-8 payloads, or anything it cannot read', () => {
    expect(guardedGroupAgentCallEnvelope(JSON.stringify(call()))).toBe(false);

    // Exact AGENT_CALL_MAX_BYTES boundary: fits at max bytes, guarded at +1 byte.
    const shell = JSON.stringify(call({ args: { message: '' } }));
    const pad = AGENT_CALL_MAX_BYTES - Buffer.byteLength(shell);
    expect(guardedGroupAgentCallEnvelope(JSON.stringify(call({ args: { message: 'a'.repeat(pad) } })))).toBe(false);
    expect(guardedGroupAgentCallEnvelope(JSON.stringify(call({ args: { message: 'a'.repeat(pad + 1) } })))).toBe(true);

    // Multi-byte UTF-8 body: shorter than AGENT_CALL_MAX_BYTES in UTF-16 code units, but exceeds max in bytes.
    const multiByteCount = Math.floor(pad / 3) + 1;
    const multiByteBody = JSON.stringify(call({ args: { message: '€'.repeat(multiByteCount) } }));
    expect(multiByteBody.length).toBeLessThan(AGENT_CALL_MAX_BYTES);
    expect(Buffer.byteLength(multiByteBody)).toBeGreaterThan(AGENT_CALL_MAX_BYTES);
    expect(guardedGroupAgentCallEnvelope(multiByteBody)).toBe(true);

    for (const body of [
      undefined, 'not json', '[]', JSON.stringify(group()), JSON.stringify(call({ group: null })),
      JSON.stringify(wake()), JSON.stringify(held()), JSON.stringify(call({ v: 99 })),
      JSON.stringify(call({ args: { message: 'x'.repeat(AGENT_CALL_MAX_BYTES) } })),
    ]) expect(guardedGroupAgentCallEnvelope(body)).toBe(true);
  });
});

describe('the receipt in an answer', () => {
  const receipt = { callId: 'call-1', state: 'delivered', receiptAt: ISSUED };
  it('is read only for this call, in a known state, with a time once it is final', () => {
    expect(receiptOf({ delivery: receipt }, 'call-1')).toEqual(receipt);
    expect(receiptOf({ delivery: { callId: 'call-1', state: 'refused', receiptAt: ISSUED, reason: 'x'.repeat(200) } }, 'call-1')).toEqual({
      callId: 'call-1', state: 'refused', receiptAt: ISSUED, reason: 'x'.repeat(200),
    });
    expect(receiptOf({ delivery: { callId: 'call-1', state: 'retry_later' } }, 'call-1')).toEqual({ callId: 'call-1', state: 'retry_later' });
    expect(receiptOf({ delivery: { callId: 'call-1', state: 'indeterminate' } }, 'call-1')).toEqual({ callId: 'call-1', state: 'indeterminate' });
    expect(receiptOf({ delivery: receipt }, 'call-2')).toBeUndefined();
    for (const over of [
      { state: 'done' }, { receiptAt: undefined }, { state: 'refused', receiptAt: 'soon' },
      { reason: 'x'.repeat(201) }, { reason: 123 },
    ]) {
      expect(receiptOf({ delivery: { ...receipt, ...over } }, 'call-1')).toBeUndefined();
    }
    const fnWithDelivery = Object.assign(() => {}, { delivery: receipt });
    for (const raw of [null, 'delivered', {}, fnWithDelivery]) expect(receiptOf(raw, 'call-1')).toBeUndefined();
  });
});

describe('asking about a held message', () => {
  it('takes exactly the five fields, clones the query, and accepts agents by local ids and direct epochs only', () => {
    const query = { callId: HELD_ID, callerId: 'a1', targetId: 'b1', payloadHash: 'c'.repeat(64), epoch: { ...EPOCH } };
    const parsed = parseHeldMessageQuery(query)!;
    expect(parsed).toEqual(query);
    query.epoch.sender = 'mutated';
    expect(parsed.epoch.sender).toBe(EPOCH.sender);
    for (const over of [
      { callerId: 'a1@m' }, { callerId: '' }, { callerId: 'a'.repeat(201) },
      { payloadHash: 'C'.repeat(64) }, { payloadHash: `x${'c'.repeat(64)}` }, { payloadHash: `${'c'.repeat(64)}x` },
      { later: 1 }, { epoch: { ...EPOCH, later: 1 } }, { epoch: { sender: 'legacy', receiver: EPOCH.receiver } },
      { callId: 'x@m' },
    ]) {
      expect(parseHeldMessageQuery({ ...query, epoch: { ...EPOCH }, ...over })).toBeNull();
    }
  });
});
