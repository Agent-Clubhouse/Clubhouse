import { expect, it } from 'vitest';
import { AGENT_PROVIDER_SKILLS_LIMITS, isAgentProviderSkillsText, isAgentProviderSkillsChange, isAgentProviderSkillsTarget,
  isAgentProviderSkillsView, isAgentProviderSkillsAdmission, isAgentProviderSkillsReceipt, isAgentProviderSkillsInventory } from './remote-agent-provider-skills';

it('accepts the complete UTF8 byte boundary and refuses a larger multibyte string without truncation', () => {
  expect(isAgentProviderSkillsText('🙂'.repeat(8192))).toBe(true);
  expect(isAgentProviderSkillsText('🙂'.repeat(8193))).toBe(false);
  expect(isAgentProviderSkillsText('x'.repeat(AGENT_PROVIDER_SKILLS_LIMITS.textBytes))).toBe(true);
  expect(isAgentProviderSkillsText('x'.repeat(AGENT_PROVIDER_SKILLS_LIMITS.textBytes + 1))).toBe(false);
});

const target = { projectId: 'project', agentId: 'selected', name: 'review' }, revision = 'a'.repeat(64);
const view = { version: 1, target, revision, provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'shared-project-root', editable: true, content: '\uFEFFComplete🙂' };
const change = { target, revision, content: 'Full proposed text' };
const operation = 'a'.repeat(36), admission = { operation, admission: revision, summary: { provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'agent-worktree', content: change.content } };
it('accepts only a named ordinary registered target, full text, and a narrow change shape', () => {
  expect(isAgentProviderSkillsTarget(target)).toBe(true); expect(isAgentProviderSkillsChange(change)).toBe(true);
  for (const bad of [{ ...target, projectId: 'dispatcher' }, { ...target, path: '/host' }, { ...target, agentId: '../agent' }, { ...target, name: 'foo.' }, { ...target, name: 'foo ' }]) expect(isAgentProviderSkillsTarget(bad)).toBe(false);
  for (const bad of [{ ...change, provider: 'claude-code' }, { ...change, revision: 'bad' }, { target, revision }, { ...change, content: '\uD800' }]) expect(isAgentProviderSkillsChange(bad)).toBe(false);
});
it('keeps full views bounded and target-specific without accepting prefixes or authority fields', () => {
  expect(isAgentProviderSkillsView(view, target)).toBe(true);
  for (const bad of [{ ...view, truncated: true }, { ...view, owner: 'private' }, { ...view, target: { ...target, agentId: 'other' } }, { ...view, content: 'a'.repeat(32769) },
    { ...view, relative: '/absolute' }, { ...view, relative: '../AGENTS.md' }, { ...view, relative: 'C:\\AGENTS.md' }, { ...view, reason: 'agent_running' }]) expect(isAgentProviderSkillsView(bad, target)).toBe(false);
  expect(isAgentProviderSkillsView({ ...view, editable: false, reason: 'agent_running' }, target)).toBe(true);
});
it('validates the complete exact proposed text in the review, never just a prefix or digest', () => {
  expect(isAgentProviderSkillsAdmission(admission, change)).toBe(true);
  expect(isAgentProviderSkillsAdmission({ ...admission, summary: { ...admission.summary, content: 'Different' } }, change)).toBe(false);
  expect(isAgentProviderSkillsAdmission({ ...admission, summary: { ...admission.summary, truncated: true } }, change)).toBe(false);
});
it('keeps submit/status receipts free of instruction text and validates the typed success result', () => {
  const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
  expect(isAgentProviderSkillsReceipt(receipt, target, operation)).toBe(true);
  expect(isAgentProviderSkillsReceipt({ ...receipt, applied: null }, target, operation)).toBe(false);
  expect(isAgentProviderSkillsReceipt({ ...receipt, result: { saved: true, content: 'private' } }, target, operation)).toBe(false);
  expect(isAgentProviderSkillsReceipt({ ...receipt, subject: { ...target, agentId: 'replacement' } }, target, operation)).toBe(false);
  expect(isAgentProviderSkillsReceipt({ operation, subject: target, state: 'pending', applied: null }, target, operation)).toBe(true);
  expect(isAgentProviderSkillsReceipt({ ...receipt, state: 'pending' }, target, operation)).toBe(false);
});
it('fits even maximally escaped complete text in the explicit encoded-body ceiling', () => {
  const content = '\u0000'.repeat(AGENT_PROVIDER_SKILLS_LIMITS.textBytes);
  expect(isAgentProviderSkillsText(content)).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify({ ...change, content })).length).toBeLessThan(AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes);
  expect(new TextEncoder().encode(JSON.stringify({ ...admission, summary: { ...admission.summary, content } })).length).toBeLessThan(AGENT_PROVIDER_SKILLS_LIMITS.encodedBytes);
});
it('preserves valid BOM and replacement characters but refuses lossy unpaired surrogates', () => {
  expect(isAgentProviderSkillsText('\uFEFFCustom text\n\uFFFD')).toBe(true);
  expect(isAgentProviderSkillsText('\uD800')).toBe(false);
  expect(isAgentProviderSkillsText('\uDC00')).toBe(false);
});
it('keeps the full-text predicate narrow without coercing objects or prefixes', () => {
  expect(isAgentProviderSkillsText('')).toBe(true);
  expect(isAgentProviderSkillsText({ text: 'partial', truncated: true })).toBe(false);
  expect(isAgentProviderSkillsText(null)).toBe(false);
});
it('admits only bounded selected disk names, with exact counts and no paths or loaded claims', () => {
  const selected = { projectId: target.projectId, agentId: target.agentId };
  const inventory = { version: 1, target: selected, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree', rows: [{ name: 'review', managed: false }], total: 1, omitted: 0 };
  expect(isAgentProviderSkillsInventory(inventory, selected)).toBe(true);
  for (const value of [{ ...inventory, rows: [{ name: '../escape', managed: false }] }, { ...inventory, target: { ...selected, agentId: 'other' } },
    { ...inventory, rows: [...inventory.rows, ...inventory.rows], total: 2 }, { ...inventory, total: 0, omitted: -1 }, { ...inventory, total: 4097, omitted: 4096 },
    { ...inventory, rows: [{ ...inventory.rows[0], path: '/private' }] }, { ...inventory, loaded: true }, { ...inventory, omitted: 1 }]) expect(isAgentProviderSkillsInventory(value, selected)).toBe(false);
});
