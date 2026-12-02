import { expect, it } from 'vitest';
import { isPermissionRules, permissionRulesFromLines } from './permission-rules';
import { isAgentPermissionsView, isAgentPermissionsChange, isAgentPermissionsAdmission, isAgentPermissionsReceipt, permissionsMessageFits } from './remote-agent-permissions';
const target = { projectId: 'project', agentId: 'selected' }, revision = 'a'.repeat(64), operation = '11111111-1111-4111-8111-111111111111';
const source = { provider: 'claude-code', relative: '.claude/settings.local.json', scope: 'agent-worktree', missing: true };
const content = '{"allow":["Read(**)"]}', change = { target, revision, content };
it('accepts complete empty/missing rules but refuses unavailable or malformed views', () => {
  const view = { version: 1, target, revision, ...source, content: '{}', editable: true };
  expect(isAgentPermissionsView(view, target)).toBe(true);
  for (const content of ['null', '[]', 'PRIVATE_ERROR', '{"allow":[1]}']) expect(isAgentPermissionsView({ ...view, content }, target)).toBe(false);
  expect(isAgentPermissionsView({ ...view, target: { ...target, agentId: 'other' } }, target)).toBe(false);
  expect(isAgentPermissionsView({ ...view, path: '/private' }, target)).toBe(false);
});
it('shares string-array validation and the local line conversion without imposing rule syntax', () => {
  expect(permissionRulesFromLines('  Read(**)  \n\nBash(git:*) ', ' WebFetch ')).toEqual({ allow: ['Read(**)', 'Bash(git:*)'], deny: ['WebFetch'] });
  expect(isPermissionRules({ allow: ['provider custom syntax', ''], deny: [] })).toBe(true);
  for (const input of [null, [], { allow: [1] }, { deny: 'Read' }]) expect(isPermissionRules(input)).toBe(false);
});
it('keeps proofs off the wire and binds admission content exactly', () => {
  expect(isAgentPermissionsChange(change)).toBe(true); expect(isAgentPermissionsChange({ ...change, readProof: revision })).toBe(false);
  const admission = { operation, admission: revision, summary: { ...source, content } };
  expect(isAgentPermissionsAdmission(admission, change)).toBe(true);
  expect(isAgentPermissionsAdmission({ ...admission, summary: { ...source, content: '{}' } }, change)).toBe(false);
});
it('bounds the complete encoded envelope and accepts only a confirmed saved result', () => {
  expect(permissionsMessageFits({ content: '"'.repeat(140 * 1024) })).toBe(false);
  const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
  expect(isAgentPermissionsReceipt(receipt, target, operation)).toBe(true);
  expect(isAgentPermissionsReceipt({ ...receipt, applied: null }, target, operation)).toBe(false);
  expect(isAgentPermissionsReceipt({ ...receipt, result: { saved: true, content: 'PRIVATE' } }, target, operation)).toBe(false);
});
