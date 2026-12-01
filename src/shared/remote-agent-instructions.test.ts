import { expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS_LIMITS, isAgentInstructionsText, isAgentInstructionsChange, isAgentInstructionsTarget,
  isAgentInstructionsView, isAgentInstructionsAdmission, isAgentInstructionsReceipt } from './remote-agent-instructions';

it('accepts the complete UTF8 byte boundary and refuses a larger multibyte string without truncation', () => {
  expect(isAgentInstructionsText('🙂'.repeat(8192))).toBe(true);
  expect(isAgentInstructionsText('🙂'.repeat(8193))).toBe(false);
  expect(isAgentInstructionsText('x'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes))).toBe(true);
  expect(isAgentInstructionsText('x'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes + 1))).toBe(false);
});

const target = { projectId: 'project', agentId: 'selected' }, revision = 'a'.repeat(64);
const view = { version: 1, target, revision, provider: 'codex-cli', relative: 'AGENTS.md', scope: 'shared-project-root', editable: true, content: '\uFEFFComplete🙂' };
const change = { target, revision, content: 'Full proposed text' };
const operation = 'a'.repeat(36), admission = { operation, admission: revision, summary: { provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree', content: change.content } };
it('accepts only a named ordinary registered target, full text, and a narrow change shape', () => {
  expect(isAgentInstructionsTarget(target)).toBe(true); expect(isAgentInstructionsChange(change)).toBe(true);
  for (const bad of [{ ...target, projectId: 'dispatcher' }, { ...target, path: '/host' }, { ...target, agentId: '../agent' }]) expect(isAgentInstructionsTarget(bad)).toBe(false);
  for (const bad of [{ ...change, provider: 'claude-code' }, { ...change, revision: 'bad' }, { target, revision }, { ...change, content: '\uD800' }]) expect(isAgentInstructionsChange(bad)).toBe(false);
});
it('keeps full views bounded and target-specific without accepting prefixes or authority fields', () => {
  expect(isAgentInstructionsView(view, target)).toBe(true);
  for (const bad of [{ ...view, truncated: true }, { ...view, owner: 'private' }, { ...view, target: { ...target, agentId: 'other' } }, { ...view, content: 'a'.repeat(32769) },
    { ...view, relative: '/absolute' }, { ...view, relative: '../AGENTS.md' }, { ...view, relative: 'C:\\AGENTS.md' }, { ...view, reason: 'agent_running' }]) expect(isAgentInstructionsView(bad, target)).toBe(false);
  expect(isAgentInstructionsView({ ...view, editable: false, reason: 'agent_running' }, target)).toBe(true);
});
it('validates the complete exact proposed text in the review, never just a prefix or digest', () => {
  expect(isAgentInstructionsAdmission(admission, change)).toBe(true);
  expect(isAgentInstructionsAdmission({ ...admission, summary: { ...admission.summary, content: 'Different' } }, change)).toBe(false);
  expect(isAgentInstructionsAdmission({ ...admission, summary: { ...admission.summary, truncated: true } }, change)).toBe(false);
});
it('keeps submit/status receipts free of instruction text and validates the typed success result', () => {
  const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
  expect(isAgentInstructionsReceipt(receipt, target, operation)).toBe(true);
  expect(isAgentInstructionsReceipt({ ...receipt, applied: null }, target, operation)).toBe(false);
  expect(isAgentInstructionsReceipt({ ...receipt, result: { saved: true, content: 'private' } }, target, operation)).toBe(false);
  expect(isAgentInstructionsReceipt({ ...receipt, subject: { ...target, agentId: 'replacement' } }, target, operation)).toBe(false);
  expect(isAgentInstructionsReceipt({ operation, subject: target, state: 'pending', applied: null }, target, operation)).toBe(true);
  expect(isAgentInstructionsReceipt({ ...receipt, state: 'pending' }, target, operation)).toBe(false);
});
it('fits even maximally escaped complete text in the explicit encoded-body ceiling', () => {
  const content = '\u0000'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes);
  expect(isAgentInstructionsText(content)).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify({ ...change, content })).length).toBeLessThan(AGENT_INSTRUCTIONS_LIMITS.encodedBytes);
  expect(new TextEncoder().encode(JSON.stringify({ ...admission, summary: { ...admission.summary, content } })).length).toBeLessThan(AGENT_INSTRUCTIONS_LIMITS.encodedBytes);
});
it('preserves valid BOM and replacement characters but refuses lossy unpaired surrogates', () => {
  expect(isAgentInstructionsText('\uFEFFCustom text\n\uFFFD')).toBe(true);
  expect(isAgentInstructionsText('\uD800')).toBe(false);
  expect(isAgentInstructionsText('\uDC00')).toBe(false);
});
it('keeps the full-text predicate narrow without coercing objects or prefixes', () => {
  expect(isAgentInstructionsText('')).toBe(true);
  expect(isAgentInstructionsText({ text: 'partial', truncated: true })).toBe(false);
  expect(isAgentInstructionsText(null)).toBe(false);
});
