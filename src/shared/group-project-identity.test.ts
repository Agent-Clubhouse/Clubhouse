import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_INCARNATION_PATTERN, LOCAL_MACHINE_ID_PATTERN, POST_ID_PATTERN,
  deliveryHold, isValidBoardIncarnation, isValidLocalMachineId, isValidPostId,
} from './group-project-identity';

const hex = '0123456789abcdef'.repeat(2);

describe.each([
  { name: 'board incarnation', pattern: BOARD_INCARNATION_PATTERN, valid: isValidBoardIncarnation },
  { name: 'local machine ID', pattern: LOCAL_MACHINE_ID_PATTERN, valid: isValidLocalMachineId },
])('$name', ({ pattern, valid }) => {
  it('requires exactly 32 lowercase hex digits', () => {
    for (const id of [hex, '0'.repeat(32), 'f'.repeat(32)]) {
      expect(pattern.test(id)).toBe(true);
      expect(valid(id)).toBe(true);
    }
    for (const id of ['', hex.slice(1), hex + '0', hex.toUpperCase(), 'g' + hex.slice(1), '-' + hex.slice(1)]) {
      expect(pattern.test(id), id).toBe(false);
      expect(valid(id), id).toBe(false);
    }
  });
});

describe('post ID', () => {
  it('accepts mixed case, digits and all four separators from one to 128 characters', () => {
    for (const id of ['A', 'aZ09_.:-', 'p'.repeat(128)]) {
      expect(POST_ID_PATTERN.test(id)).toBe(true);
      expect(isValidPostId(id)).toBe(true);
    }
  });

  it('refuses empty, oversized and non-identifier text', () => {
    for (const id of ['', 'p'.repeat(129), 'a b', 'a/b', 'a\\b', 'a@b', 'café', 'a\0b']) {
      expect(POST_ID_PATTERN.test(id), id).toBe(false);
      expect(isValidPostId(id), id).toBe(false);
    }
  });
});

describe.each([
  { name: 'board', pattern: BOARD_INCARNATION_PATTERN, valid: isValidBoardIncarnation, id: hex },
  { name: 'machine', pattern: LOCAL_MACHINE_ID_PATTERN, valid: isValidLocalMachineId, id: hex },
  { name: 'post', pattern: POST_ID_PATTERN, valid: isValidPostId, id: 'Post-1' },
])('$name identity input', ({ pattern, valid, id }) => {
  it('rejects leading and trailing whitespace without trimming', () => {
    for (const padded of [' ' + id, id + ' ', '\n' + id, id + '\n', id + '\r\n']) {
      expect(pattern.test(padded)).toBe(false);
      expect(valid(padded)).toBe(false);
    }
  });

  it('refuses non-strings even when they would coerce to valid IDs', () => {
    for (const value of [undefined, null, true, 42, [id], { toString: () => id }, Symbol(id)]) {
      expect(valid(value)).toBe(false);
    }
  });
});

describe('deliveryHold', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('records the supplied status and the UTC time each hold starts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-03-04T01:02:03.456+02:00'));
    expect(deliveryHold('board_rollback', 'Board is older than our copy')).toStrictEqual({
      code: 'board_rollback', reason: 'Board is older than our copy', since: '2025-03-03T23:02:03.456Z',
    });
    vi.advanceTimersByTime(1000);
    expect(deliveryHold('invalid_post_id', 'No post ID')).toStrictEqual({
      code: 'invalid_post_id', reason: 'No post ID', since: '2025-03-03T23:02:04.456Z',
    });
  });
});
