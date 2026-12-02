import { describe, expect, it } from 'vitest';
import { isGroupScopeApplyView, isGroupScopeApplyAdmission, isGroupScopeApplyReceipt, isGroupScopeApplyChange } from './remote-group-scope-apply';
const target = { groupProjectId: 'gp_scope' }, scope = { level: 'app' as const, reach: 'local' as const };
const summary = { version: 1, target, scope, leaving: [{ address: 'a', name: 'Host name' }], returning: [{ address: 'b', name: 'Original name' }] };
const view = { ...summary, revision: 'a'.repeat(64), saved: { level: 'app', reach: 'network' }, projects: [{ id: 'p', name: 'Host project' }], options: { network: { available: true } } };
const operation = '00000000-0000-4000-8000-000000000000';
describe('bounded remote scope APPLY contract', () => {
  it('accepts only the exact target, scope, host options and non-overlapping named member lists', () => {
    expect(isGroupScopeApplyView(view, target, scope)).toBe(true);
    for (const changed of [{ ...view, extra: true }, { ...view, leaving: [...summary.leaving, ...summary.leaving] }, { ...view, returning: summary.leaving },
      { ...view, projects: [{ id: 'p', name: 'P', path: '/private' }] }, { ...view, projects: Array(501).fill({ id: 'p', name: 'P' }) },
      { ...view, target: { groupProjectId: 'gp_other' } }, { ...view, scope: { level: 'app', reach: 'network' } }]) expect(isGroupScopeApplyView(changed, target, scope)).toBe(false);
  });
  it('separates the view and revision review from the exact admission', () => {
    const change = { target, scope, revision: view.revision };
    expect(isGroupScopeApplyChange(change)).toBe(true);
    expect(isGroupScopeApplyChange({ ...change, admission: 'forged' })).toBe(false);
    expect(isGroupScopeApplyAdmission(view, change)).toBe(false);
    expect(isGroupScopeApplyAdmission({ operation, admission: 'b'.repeat(64), summary }, change)).toBe(true);
    expect(isGroupScopeApplyAdmission({ operation, admission: 'b'.repeat(64), summary: { ...summary, scope: { level: 'app', reach: 'network' } } }, change)).toBe(false);
  });
  it('carries independent member evidence on partial/unknown receipts without treating membership as an unbind', () => {
    const receipt = { operation, subject: target, state: 'settled', applied: null, error: 'group_scope_apply_outcome_unknown', result: { members: [
      { address: 'a', kind: 'leaving', membership: 'saved', binding: 'unresolved' },
      { address: 'b', kind: 'returning', membership: 'saved', binding: 'not_applicable' },
    ] } };
    expect(isGroupScopeApplyReceipt(receipt, target, operation)).toBe(true);
    expect(isGroupScopeApplyReceipt({ ...receipt, error: 'group_board_outcome_unknown' }, target, operation)).toBe(false);
    expect(isGroupScopeApplyReceipt({ ...receipt, state: 'pending' }, target, operation)).toBe(false);
    expect(isGroupScopeApplyReceipt({ ...receipt, result: { members: [{ address: 'a', kind: 'leaving', membership: 'saved', binding: 'joined' }] } }, target, operation)).toBe(false);
  });
});
