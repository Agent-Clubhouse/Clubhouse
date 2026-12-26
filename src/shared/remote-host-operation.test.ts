import { describe, expect, it } from 'vitest';
import {
  HOST_OPERATION_LIMITS, hostOperationRoutes, isHostOperationAdmission, isHostOperationCommit,
  isHostOperationReceipt, isOperationId, isRevision, type HostOperationReceipt,
} from './remote-host-operation';

const operation = '01234567-89ab-cdef-0123-456789abcdef';
const admission = 'abcdef0123456789'.repeat(4);
const commit = { operation, admission };
const review = { ...commit, summary: 42 };
const receipt = { operation, subject: 'avatar', state: 'settled', applied: true };
const isSummary = (value: unknown): value is number => typeof value === 'number';
const isSubject = (value: unknown): value is 'avatar' => value === 'avatar';
const accepts = <T = never>(value: unknown, result?: (r: unknown) => r is T) =>
  isHostOperationReceipt(value, operation, 'icon', isSubject, result);

describe('host operation bounds', () => {
  it('limits retention, per-owner use, lifetimes and reply size', () => {
    expect(HOST_OPERATION_LIMITS).toEqual({
      records: 64, perOwner: 8, admissionMs: 300_000, receiptMs: 900_000, responseBytes: 65_536,
    });
  });

  it('requires exactly 64 lowercase hex characters for a revision', () => {
    expect(isRevision(admission)).toBe(true);
    for (const invalid of [
      admission.slice(1), admission + '0', admission.toUpperCase(), 'g' + admission.slice(1),
      '-' + admission.slice(1), [admission],
    ]) expect(isRevision(invalid), JSON.stringify(invalid)).toBe(false);
  });

  it('allows only lowercase hex and hyphens in a 36-character operation ID', () => {
    expect(isOperationId(operation)).toBe(true);
    expect(isOperationId('a'.repeat(36))).toBe(true);
    for (const invalid of [
      operation.slice(1), operation + '0', operation.toUpperCase(), 'g' + operation.slice(1), [operation],
    ]) expect(isOperationId(invalid), JSON.stringify(invalid)).toBe(false);
  });
});

describe('review and submit bodies', () => {
  it('accepts only the token and operation on submit, and requires the validated summary on review', () => {
    expect(isHostOperationCommit(commit)).toBe(true);
    expect(isHostOperationCommit(review)).toBe(false);
    expect(isHostOperationAdmission(review, isSummary)).toBe(true);
    expect(isHostOperationAdmission(commit, isSummary)).toBe(false);
    expect(isHostOperationAdmission({ ...review, summary: '42' }, isSummary)).toBe(false);
    expect(isHostOperationAdmission({ ...review, applied: true }, isSummary)).toBe(false);
  });

  it.each([{ operation: 'short' }, { admission: admission.toUpperCase() }])('checks both tokens with %o', patch => {
    expect(isHostOperationCommit({ ...commit, ...patch })).toBe(false);
    expect(isHostOperationAdmission({ ...review, ...patch }, isSummary)).toBe(false);
  });

  it('rejects null and arrays even if the array has all the named fields', () => {
    for (const value of [null, Object.assign([], commit)]) expect(isHostOperationCommit(value)).toBe(false);
    for (const value of [null, Object.assign([], review)]) expect(isHostOperationAdmission(value, isSummary)).toBe(false);
    for (const value of [null, Object.assign([], receipt)]) expect(accepts(value)).toBe(false);
  });
});

describe('host operation receipts', () => {
  it('allows settled success, refusal or an unknown outcome', () => {
    for (const applied of [true, false, null]) expect(accepts({ ...receipt, applied })).toBe(true);
    expect(accepts({ ...receipt, error: 'icon_invalid', result: 0 }, isSummary)).toBe(true);
  });

  it.each([
    { admission }, { operation: 'a'.repeat(36) }, { operation: [operation] }, { subject: 'folder' }, { state: 'done' },
    { applied: undefined }, { applied: 1 },
  ])('rejects an extra key, wrong binding or invalid outcome %o', patch => {
    expect(accepts({ ...receipt, ...patch })).toBe(false);
  });

  it('requires a matching guard whenever the result key is present, even for undefined', () => {
    for (const result of [undefined, 0]) expect(accepts({ ...receipt, result })).toBe(false);
    for (const result of [undefined, '42']) expect(accepts({ ...receipt, result }, isSummary)).toBe(false);
    expect(accepts(receipt, isSummary)).toBe(true);
  });

  it('allows no outcome, error or defined result while pending', () => {
    const pending: HostOperationReceipt<string> = { ...receipt, state: 'pending', applied: null };
    expect(accepts(pending)).toBe(true);
    expect(accepts({ ...pending, applied: true })).toBe(false);
    expect(accepts({ ...pending, applied: false })).toBe(false);
    expect(accepts({ ...pending, error: 'icon_failed' })).toBe(false);
    const isNull = (value: unknown): value is null => value === null;
    expect(accepts({ ...receipt, result: null }, isNull)).toBe(true);
    expect(accepts({ ...pending, result: null }, isNull)).toBe(false);
  });

  it('bounds the whole error code to 100 lowercase letters or underscores in the requested family', () => {
    const limit = 'icon_' + 'x'.repeat(95);
    expect(accepts({ ...receipt, error: limit })).toBe(true);
    for (const error of [
      limit + 'x', 'folder_invalid', 'iconic_error', 'other_icon_error', 'icon_Bad', 'icon_bad1',
      'icon_bad-request', '', null, 42,
    ]) expect(accepts({ ...receipt, error }), String(error)).toBe(false);
  });
});

describe('hostOperationRoutes', () => {
  const routes = hostOperationRoutes('agent.icons+', ['/agents/{id}/a.b+/{file}', '/defaults']);
  it('pairs every view with a review, then offers a single submit and GET recovery', () => {
    expect(routes.map(({ method, action }) => [method, action])).toEqual([
      ['GET', 'view'], ['POST', 'review'], ['GET', 'view'], ['POST', 'review'], ['POST', 'submit'], ['GET', 'status'],
    ]);
    const paths = [
      '/agents/a/a.b+/f', '/agents/a/a.b+/f/reviews', '/defaults', '/defaults/reviews',
      '/api/v1/agent.icons+/operations', `/api/v1/agent.icons+/operations/${operation}`,
    ];
    routes.forEach(({ pattern }, index) => {
      expect(paths.filter(p => pattern.test(p))).toEqual([paths[index]]);
      expect(pattern.test('prefix' + paths[index])).toBe(false);
      expect(pattern.test(paths[index] + '/extra')).toBe(false);
    });
    expect(routes[5].pattern.exec(paths[5])?.slice(1)).toEqual([operation]);
  });

  it('captures one nonempty segment per placeholder and matches static metacharacters literally', () => {
    const { pattern } = routes[0];
    expect(pattern.exec('/agents/a-1/a.b+/f%20g')?.slice(1)).toEqual(['a-1', 'f%20g']);
    for (const path of ['/agents//a.b+/f', '/agents/a/b/a.b+/f', '/agents/a/a.b+/f?q', '/agents/a/axb+/f', '/agents/a/a.bb/f']) {
      expect(pattern.test(path), path).toBe(false);
    }
    const [literal] = hostOperationRoutes('test', ['/v(1)/[files]{2}']);
    expect(literal.pattern.test('/v(1)/[files]{2}')).toBe(true);
    expect(literal.pattern.test('/v(1)/anything')).toBe(false);
  });
});
