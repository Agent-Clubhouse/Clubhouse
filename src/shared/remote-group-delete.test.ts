import { describe, expect, it } from 'vitest';
import { isGroupDeleteView, isGroupDeleteChange, isGroupDeleteAdmission, isGroupDeleteReceipt, GROUP_DELETE_STAGES } from './remote-group-delete';
const target = { groupProjectId: 'gp' }, operation = '00000000-0000-4000-8000-000000000000';
const summary = { version: 1, target, members: [{ address: 'ada', name: 'Ada' }], impact: { members: ['Ada (ada)'], exclusions: [], canvases: [], actions: [], grants: [], messages: 1, topics: 1, machines: [], incompleteWindows: false } };
describe('bounded group delete protocol', () => {
  it('never accepts paths, native revisions, extra keys or mismatched member identities', () => {
    const view = { ...summary, revision: 'a'.repeat(64) };
    expect(isGroupDeleteView(view, target)).toBe(true);
    for (const changed of [{ ...view, token: 'native' }, { ...view, impact: { ...summary.impact, revisions: ['private'] } }, { ...view, members: [{ address: 'other', name: 'Ada' }] }, { ...view, members: [...summary.members, ...summary.members] }]) expect(isGroupDeleteView(changed, target)).toBe(false);
    expect(isGroupDeleteChange({ target, revision: view.revision })).toBe(true);
    expect(isGroupDeleteChange({ target, revision: view.revision, force: true })).toBe(false);
    expect(isGroupDeleteAdmission({ operation, admission: view.revision, summary }, { target, revision: view.revision })).toBe(true);
  });
  it('requires complete stage and original member evidence for success and rejects a false success', () => {
    const receipt = { operation, subject: target, state: 'settled', applied: true, result: { stages: GROUP_DELETE_STAGES.map(stage => ({ stage, state: 'completed' })), members: [{ address: 'ada', binding: 'observed_unbound' }] } };
    expect(isGroupDeleteReceipt(receipt, target, operation, summary)).toBe(true);
    expect(isGroupDeleteReceipt({ ...receipt, applied: false }, target, operation, summary)).toBe(false);
    expect(isGroupDeleteReceipt({ ...receipt, result: { ...receipt.result, members: [] } }, target, operation, summary)).toBe(false);
    expect(isGroupDeleteReceipt({ ...receipt, result: { ...receipt.result, members: [{ address: 'ada', binding: 'unresolved' }] } }, target, operation, summary)).toBe(false);
  });
});
