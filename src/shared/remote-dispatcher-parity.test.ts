import { describe, expect, it } from 'vitest';
import { ICON_DATA_URL_MAX_LENGTH } from './icon-limits';
import {
  DISPATCHER_PARITY_LIMITS, isSafeRemoteDispatcherId, isSafeRemoteDispatcherMachineId,
} from './remote-dispatcher-parity';

it('publishes byte budgets for each request and the separate list item and payload caps', () => {
  expect(DISPATCHER_PARITY_LIMITS).toStrictEqual({
    maxSmallBodyBytes: 4096,
    maxCardBodyBytes: 16384,
    maxLeadOutboxBodyBytes: 388096, // 64,000 fully JSON-escaped characters plus 4 KiB
    maxSetupBodyBytes: ICON_DATA_URL_MAX_LENGTH + 32768,
    maxListItems: 500,
    maxListPayloadBytes: 458752,
  });
});

describe.each([
  ['dispatcher', isSafeRemoteDispatcherId],
  ['machine', isSafeRemoteDispatcherMachineId],
] as const)('%s identifier', (_kind, valid) => {
  it('rejects non-strings without coercing them', () => {
    for (const value of [null, undefined, false, 123, ['ok'], { toString: () => 'ok' }]) {
      expect(valid(value)).toBe(false);
    }
  });

  it('accepts 1 through 200 characters and rejects empty or overlong IDs', () => {
    expect(valid('')).toBe(false);
    expect(valid('9')).toBe(true);
    expect(valid('A'.repeat(200))).toBe(true);
    expect(valid('A'.repeat(201))).toBe(false);
  });

  it('rejects address separators and embedded line or NUL delimiters', () => {
    for (const ch of ['@', '\r', '\n', '\0']) expect(valid('a' + ch + 'b')).toBe(false);
  });
});

describe('dispatcher identifier', () => {
  it('permits internal punctuation after an ASCII alphanumeric start', () => {
    expect(isSafeRemoteDispatcherId('Z9._:-example')).toBe(true);
    for (const prefix of ['.', '_', ':', '-']) expect(isSafeRemoteDispatcherId(prefix + 'name')).toBe(false);
  });

  it('rejects traversal, separators, whitespace, escapes and non-ASCII characters', () => {
    for (const id of ['a..b', 'a/b', 'a\\b', 'a b', 'a\tb', 'a%2fb', 'aé', 'a\u001f', ' name', 'name ']) {
      expect(isSafeRemoteDispatcherId(id), id).toBe(false);
    }
  });

  it('rejects reserved object keys by exact name', () => {
    for (const id of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(isSafeRemoteDispatcherId(id), id).toBe(false);
    }
    expect(isSafeRemoteDispatcherId('Constructor')).toBe(true);
    expect(isSafeRemoteDispatcherId('prototype2')).toBe(true);
  });
});

describe('machine identifier', () => {
  it('treats machine labels as opaque strings outside the address and line delimiters', () => {
    for (const label of ['constructor', 'a..b', 'a\tb', 'office/desk']) {
      expect(isSafeRemoteDispatcherMachineId(label), label).toBe(true);
    }
  });

  it('allows human-readable host names up to 200 UTF-16 code units', () => {
    expect(isSafeRemoteDispatcherMachineId('Élodie’s Mac (office)')).toBe(true);
    expect(isSafeRemoteDispatcherMachineId('💻'.repeat(100))).toBe(true);
    expect(isSafeRemoteDispatcherMachineId('💻'.repeat(100) + 'a')).toBe(false);
  });
});
