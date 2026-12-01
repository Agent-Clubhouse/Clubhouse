import { afterEach, expect, it } from 'vitest';
import { DELETE_PATCH_SAVE_BUDGET, reserveDeletePatchSave } from './delete-patch-save-budget';
const releases: Array<() => void> = [];
const reserve = (key: object, bytes: number) => { const value = reserveDeletePatchSave(key, bytes); if (value) releases.push(value); return value; };
afterEach(() => { for (const release of releases.splice(0)) release(); });
it('reserves the original window once and an old release cannot free a newer reservation', () => {
  const key = {}, first = reserve(key, 1)!; expect(reserve(key, 1)).toBeUndefined(); first(); first();
  const next = reserve(key, 1)!; expect(next).toBeTypeOf('function'); first(); expect(reserve(key, 1)).toBeUndefined(); next(); expect(reserve(key, 1)).toBeTypeOf('function');
});
it('enforces eight windows, including reuse after one exits', () => {
  const keys = Array.from({ length: 9 }, () => ({})), held = keys.slice(0, 8).map(key => reserve(key, 1)!);
  expect(held.every(Boolean)).toBe(true); expect(reserve(keys[8], 1)).toBeUndefined(); held[0](); expect(reserve(keys[8], 1)).toBeTypeOf('function');
});
it('admits exactly 64 MiB across windows, refuses the next byte and reclaims the exact reserved amount', () => {
  const half = DELETE_PATCH_SAVE_BUDGET.bytes / 2, a = {}, b = {}, c = {};
  const first = reserve(a, half)!; expect(reserve(b, half)).toBeTypeOf('function'); expect(reserve(c, 1)).toBeUndefined();
  first(); expect(reserve(c, half)).toBeTypeOf('function'); expect(reserve({}, 1)).toBeUndefined();
});
it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.5, DELETE_PATCH_SAVE_BUDGET.bytes + 1])('refuses invalid bytes %s without consuming a slot', bytes => {
  const key = {}; expect(reserve(key, bytes)).toBeUndefined(); expect(reserve(key, DELETE_PATCH_SAVE_BUDGET.bytes)).toBeTypeOf('function');
});
