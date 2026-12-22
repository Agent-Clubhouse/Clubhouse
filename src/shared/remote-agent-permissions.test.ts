import { expect, it } from 'vitest';
import { isPermissionRules, permissionRulesFromLines } from './permission-rules';
import { AGENT_PERMISSIONS } from './remote-agent-permissions';
const target = { projectId: 'project', agentId: 'selected' }, revision = 'a'.repeat(64), operation = '11111111-1111-4111-8111-111111111111';
const source = { provider: 'claude-code', relative: '.claude/settings.local.json', scope: 'agent-worktree', missing: true };
const content = '{"allow":["Read(**)"]}', change = { target, revision, content };
it('accepts complete empty/missing rules but refuses unavailable or malformed views', () => {
  const view = { version: 1, target, revision, ...source, content: '{}', editable: true };
  expect(AGENT_PERMISSIONS.isView(view, target)).toBe(true);
  for (const content of ['null', '[]', 'PRIVATE_ERROR', '{"allow":[1]}']) expect(AGENT_PERMISSIONS.isView({ ...view, content }, target)).toBe(false);
  expect(AGENT_PERMISSIONS.isView({ ...view, target: { ...target, agentId: 'other' } }, target)).toBe(false);
  expect(AGENT_PERMISSIONS.isView({ ...view, path: '/private' }, target)).toBe(false);
});
it('shares string-array validation and the local line conversion without imposing rule syntax', () => {
  expect(permissionRulesFromLines('  Read(**)  \n\nBash(git:*) ', ' WebFetch ')).toEqual({ allow: ['Read(**)', 'Bash(git:*)'], deny: ['WebFetch'] });
  expect(isPermissionRules({ allow: ['provider custom syntax', ''], deny: [] })).toBe(true);
  for (const input of [null, [], { allow: [1] }, { deny: 'Read' }]) expect(isPermissionRules(input)).toBe(false);
});
it('keeps proofs off the wire and binds admission content exactly', () => {
  expect(AGENT_PERMISSIONS.isChange(change)).toBe(true); expect(AGENT_PERMISSIONS.isChange({ ...change, readProof: revision })).toBe(false);
  const admission = { operation, admission: revision, summary: { ...source, content } };
  expect(AGENT_PERMISSIONS.isAdmission(admission, change)).toBe(true);
  expect(AGENT_PERMISSIONS.isAdmission({ ...admission, summary: { ...source, content: '{}' } }, change)).toBe(false);
});
it('bounds the complete encoded envelope and accepts only a confirmed saved result', () => {
  expect(AGENT_PERMISSIONS.size!.fits({ content: '"'.repeat(140 * 1024) })).toBe(false);
  const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
  expect(AGENT_PERMISSIONS.isReceipt(receipt, target, operation)).toBe(true);
  expect(AGENT_PERMISSIONS.isReceipt({ ...receipt, applied: null }, target, operation)).toBe(false);
  expect(AGENT_PERMISSIONS.isReceipt({ ...receipt, result: { saved: true, content: 'PRIVATE' } }, target, operation)).toBe(false);
});
