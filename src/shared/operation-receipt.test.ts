import { describe, expect, it } from 'vitest';
import {
  isOperationOutcome,
  isOperationReceipt,
  OPERATION_CAPABILITIES_PATH,
  OPERATION_RECEIPT_FIELD,
  OPERATION_RECEIPT_PATH,
  OPERATION_REFUSAL_HEADER,
  type OperationReply,
  operationRefusalProof,
} from './operation-receipt';

const claim = { version: 1, epoch: '17', intentId: '28' } as const;
const intentHash = '39';
const attempt = { ...claim, intentHash };
const reference = { id: 'job', host: 'remote', state: 'pending', lookup: 'available' };
const outcome = { ok: false, message: 'Retry later', operationReceipt: reference };
const pending = { ...attempt, state: 'pending' };
const proof = { ...attempt, notDispatched: true };

it('uses the operation protocol paths, receipt field and refusal header', () => {
  expect(OPERATION_CAPABILITIES_PATH).toBe('/api/v1/operations/capabilities');
  expect(OPERATION_RECEIPT_PATH).toBe('/api/v1/operations/receipt');
  expect(OPERATION_RECEIPT_FIELD).toBe('_operationReceipt');
  expect(OPERATION_REFUSAL_HEADER).toBe('x-clubhouse-operation-refusal');
});

it('rejects non-objects, even callables carrying the required fields', () => {
  for (const value of [null, undefined, true, 1, 'receipt', Object.assign(() => 1, outcome, pending, proof)]) {
    expect(isOperationOutcome(value)).toBe(false);
    expect(isOperationReceipt(value, claim, intentHash)).toBe(false);
    expect(operationRefusalProof(value, claim, intentHash)).toBe(false);
  }
});

describe('isOperationOutcome', () => {
  it.each(['not-sent', 'pending', 'unknown'])('accepts %s with either lookup mode', (state) => {
    for (const lookup of ['available', 'unavailable']) {
      expect(isOperationOutcome({ ...outcome, operationReceipt: { ...reference, state, lookup } })).toBe(true);
    }
  });

  it('requires a literal false, a string message and a receipt reference', () => {
    for (const ok of [true, 0, null, undefined]) {
      expect(isOperationOutcome({ ...outcome, ok })).toBe(false);
    }
    expect(isOperationOutcome({ ...outcome, message: 42 })).toBe(false);
    expect(isOperationOutcome({ ok: false, message: 'failed' })).toBe(false);
    expect(isOperationOutcome({ ...outcome, operationReceipt: null })).toBe(false);
  });

  it.each([
    ['id', 42], ['host', true], ['state', 'completed'], ['lookup', 'pending'],
  ] as const)('rejects an invalid reference %s', (key, value) => {
    expect(isOperationOutcome({ ...outcome, operationReceipt: { ...reference, [key]: value } })).toBe(false);
  });
});

describe('receipt and refusal identity', () => {
  it.each([
    ['version', 2], ['version', '1'], ['epoch', 'old'], ['epoch', 17],
    ['intentId', 'other'], ['intentId', 28], ['intentHash', 'different'], ['intentHash', 39],
  ] as const)('rejects a mismatched %s of %j in either document', (key, value) => {
    expect(isOperationReceipt({ ...pending, [key]: value }, claim, intentHash)).toBe(false);
    expect(operationRefusalProof({ ...proof, [key]: value }, claim, intentHash)).toBe(false);
  });

  it.each(['version', 'epoch', 'intentId', 'intentHash'] as const)('requires %s in both documents', (key) => {
    const { [key]: _missing, ...rest } = attempt;
    expect(isOperationReceipt({ ...rest, state: 'pending' }, claim, intentHash)).toBe(false);
    expect(operationRefusalProof({ ...rest, notDispatched: true }, claim, intentHash)).toBe(false);
  });
});

describe('isOperationReceipt', () => {
  it.each(['pending', 'unknown'])('allows missing or arbitrary responses for %s', (state) => {
    expect(isOperationReceipt({ ...attempt, state }, claim, intentHash)).toBe(true);
    expect(isOperationReceipt({ ...attempt, state, response: 'unavailable' }, claim, intentHash)).toBe(true);
  });

  it('rejects missing or outcome-only states even with a valid reply', () => {
    expect(isOperationReceipt(attempt, claim, intentHash)).toBe(false);
    expect(isOperationReceipt({ ...attempt, state: 'not-sent', response: { status: 200, body: 'ok' } },
      claim, intentHash)).toBe(false);
  });

  const completed = { ...attempt, state: 'completed' };

  it('requires a response with a body property, even when the body is undefined', () => {
    expect(isOperationReceipt(completed, claim, intentHash)).toBe(false);
    expect(isOperationReceipt({ ...completed, response: null }, claim, intentHash)).toBe(false);
    expect(isOperationReceipt({ ...completed, response: { status: 204 } }, claim, intentHash)).toBe(false);
    const response: OperationReply = { status: 204, body: undefined };
    expect(isOperationReceipt({ ...completed, response }, claim, intentHash)).toBe(true);
  });

  it.each([
    [199, false], [200, true], [599, true], [600, false], [200.5, false], [NaN, false], ['200', false],
  ] as const)('checks completed reply status %o (accepted=%s)', (status, accepted) => {
    const response = { status, body: 'reply' };
    expect(isOperationReceipt({ ...completed, response }, claim, intentHash)).toBe(accepted);
  });
});

describe('operationRefusalProof', () => {
  it('accepts only an explicit boolean true for the matching attempt', () => {
    expect(operationRefusalProof(proof, claim, intentHash)).toBe(true);
    expect(operationRefusalProof(attempt, claim, intentHash)).toBe(false);
    for (const notDispatched of [false, 'true', 1, undefined, null]) {
      expect(operationRefusalProof({ ...attempt, notDispatched }, claim, intentHash)).toBe(false);
    }
  });
});
