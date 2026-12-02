import { expect, it } from 'vitest';
import { MAX_BLOCK_BYTES } from '../main/services/asset-catalog/validation';
import { MANAGED_PARTS_LIMITS, isManagedPartTarget, isManagedPartView, isManagedPartChange, isManagedPartAdmission, isManagedPartReceipt } from './remote-managed-parts';
const target = { projectId: 'p', agentId: 'a', partId: 'block' }, revision = 'a'.repeat(64), operation = 'a'.repeat(36);
const draft = { name: 'Human block', description: 'Description', content: 'Literal\r\ntext\0🙂' };
const change = { target, revision, action: 'update', draft };
it('retains the full local block cap, including worst-case control-character JSON escaping', () => {
  expect(MANAGED_PARTS_LIMITS.blockBytes).toBe(MAX_BLOCK_BYTES);
  const largest = { ...draft, content: '\0'.repeat(MAX_BLOCK_BYTES) };
  expect(isManagedPartChange({ ...change, draft: largest })).toBe(true);
  const request = { v: 1, type: 'request', id: 'original', method: 'POST', path: '/reviews', body: JSON.stringify({ revision, action: 'update', draft: largest }) };
  expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(8 * 1024 * 1024);
  expect(isManagedPartChange({ ...change, draft: { ...draft, content: '🙂'.repeat(MAX_BLOCK_BYTES / 4 + 1) } })).toBe(false);
});
it.each([{ ...target, path: '/host' }, { ...target, partId: '../block' }, { ...target, projectId: 'dispatcher' }])('refuses unsupported target %j', v => expect(isManagedPartTarget(v)).toBe(false));
it('binds actions to new or existing blocks and forbids actor, policy and arbitrary setup fields', () => {
  expect(isManagedPartChange(change)).toBe(true);
  expect(isManagedPartChange({ ...change, action: 'create' })).toBe(false);
  expect(isManagedPartChange({ ...change, actor: 'Human' })).toBe(false);
  expect(isManagedPartChange({ ...change, draft: { ...draft, access: 'full' } })).toBe(false);
  expect(isManagedPartChange({ target, revision, action: 'fork' })).toBe(true);
  expect(isManagedPartChange({ target, revision, action: 'fork', draft })).toBe(false);
});
it('requires complete literal read data, matching target and exact reviewed edits', () => {
  const part = { ...draft, id: 'block', revision: 1, builtin: false };
  const view = { version: 1, target, revision, part, selected: true, consumers: [], templates: [] };
  expect(isManagedPartView(view, target)).toBe(true); expect(isManagedPartView(view, { ...target, partId: 'other' })).toBe(false);
  expect(isManagedPartView({ ...view, part: { ...part, extra: 'private' } }, target)).toBe(false);
  const admission = { operation, admission: revision, summary: { action: 'update', draft, shared: true } };
  expect(isManagedPartAdmission(admission, change as never)).toBe(true);
  expect(isManagedPartAdmission({ ...admission, summary: { ...admission.summary, draft: { ...draft, content: 'Changed' } } }, change as never)).toBe(false);
});
it('keeps partial receipts honest and binds status to the original operation and selected subject', () => {
  const receipt = { operation, subject: target, state: 'settled', applied: true, result: { partId: 'block', complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' } };
  expect(isManagedPartReceipt(receipt, target, operation)).toBe(true);
  expect(isManagedPartReceipt({ ...receipt, result: { ...receipt.result, complete: true } }, target, operation)).toBe(false);
  expect(isManagedPartReceipt(receipt, { ...target, partId: 'other' }, operation)).toBe(false);
  expect(isManagedPartReceipt({ ...receipt, applied: false }, target, operation)).toBe(false);
});
