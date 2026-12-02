import { describe, expect, it } from 'vitest';
import { normalizedManagedSetup, isManagedSetupTarget, isManagedSetupSelection, isManagedSetupView, isManagedSetupChange, isManagedSetupAdmission, isManagedSetupReceipt, MANAGED_SETUP_LIMITS } from './remote-managed-setup';
const target = { projectId: 'project', agentId: 'agent' }, setup = { blocks: ['block'], skills: [], mcps: ['builtin-mcp-clubhouse'] }, revision = 'a'.repeat(64);
const parts = [{ id: 'block', kind: 'block', name: '<script>Human text</script>', revision: 1, builtin: false }];
const change = { target, revision, setup }, operation = 'a'.repeat(36), admission = { operation, admission: revision, summary: { setup, parts } };
describe('remote managed setup contract', () => {
  it('accepts the selected host metadata and strict setup selection without caller authority fields', () => {
    expect(isManagedSetupTarget(target)).toBe(true); expect(isManagedSetupSelection(setup)).toBe(true);
    expect(isManagedSetupView({ version: 1, ...change, parts }, target)).toBe(true); expect(isManagedSetupChange(change)).toBe(true);
    expect(isManagedSetupAdmission(admission, change)).toBe(true);
  });
  it.each([{ ...target, projectId: 'dispatcher' }, { ...target, path: '/local' }, { ...target, agentId: '../agent' }])('refuses unsupported target %j', value => expect(isManagedSetupTarget(value)).toBe(false));
  it.each([{ ...setup, updatedBy: 'human' }, { ...setup, version: 1 }, { ...setup, skills: ['../x'] }, { ...setup, mcps: null }])('refuses bookkeeping/malformed selections', value => expect(isManagedSetupSelection(value)).toBe(false));
  it('binds view, admission and receipt to the exact requested target, proposal and operation', () => {
    expect(isManagedSetupView({ version: 1, ...change, parts }, { ...target, agentId: 'other' })).toBe(false);
    expect(isManagedSetupAdmission(admission, { ...change, setup: { ...setup, blocks: [] } })).toBe(false);
    const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true, persistence: 'unknown' } };
    expect(isManagedSetupReceipt(receipt, target, operation)).toBe(true);
    expect(isManagedSetupReceipt(receipt, { ...target, agentId: 'other' }, operation)).toBe(false);
    expect(isManagedSetupReceipt({ ...receipt, applied: false }, target, operation)).toBe(false);
    expect(isManagedSetupReceipt({ ...receipt, result: { saved: true, persistence: 'invented' } }, target, operation)).toBe(false);
  });
  it('refuses extra fields, duplicate metadata IDs and transport-overflow without truncation', () => {
    expect(isManagedSetupChange({ ...change, actor: 'person' })).toBe(false);
    expect(isManagedSetupView({ version: 1, ...change, parts: [...parts, ...parts] }, target)).toBe(false);
    expect(isManagedSetupChange({ ...change, setup: { ...setup, blocks: Array(MANAGED_SETUP_LIMITS.encodedBytes / 2).fill('a') } })).toBe(false);
  });
});

it('accepts the same duplicate/always-on normalization as the local setup writer', () => {
  const raw = { ...change, setup: { blocks: ['block', 'block'], skills: [], mcps: [] } };
  expect(isManagedSetupAdmission({ ...admission, summary: { setup: normalizedManagedSetup(raw.setup), parts } }, raw)).toBe(true);
});
