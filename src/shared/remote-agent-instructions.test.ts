import { expect, it } from 'vitest';
import { AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_LIMITS } from './remote-agent-instructions';

it('accepts the complete UTF8 byte boundary and refuses a larger multibyte string without truncation', () => {
  expect(AGENT_INSTRUCTIONS.isText('🙂'.repeat(8192))).toBe(true);
  expect(AGENT_INSTRUCTIONS.isText('🙂'.repeat(8193))).toBe(false);
  expect(AGENT_INSTRUCTIONS.isText('x'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes))).toBe(true);
  expect(AGENT_INSTRUCTIONS.isText('x'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes + 1))).toBe(false);
});

const target = { projectId: 'project', agentId: 'selected' }, revision = 'a'.repeat(64);
const view = { version: 1, target, revision, provider: 'codex-cli', relative: 'AGENTS.md', scope: 'shared-project-root', editable: true, content: '\uFEFFComplete🙂' };
const change = { target, revision, content: 'Full proposed text' };
const operation = 'a'.repeat(36), admission = { operation, admission: revision, summary: { provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree', content: change.content } };
it('accepts only a named ordinary registered target, full text, and a narrow change shape', () => {
  expect(AGENT_INSTRUCTIONS.isTarget(target)).toBe(true); expect(AGENT_INSTRUCTIONS.isChange(change)).toBe(true);
  for (const bad of [{ ...target, projectId: 'dispatcher' }, { ...target, path: '/host' }, { ...target, agentId: '../agent' }]) expect(AGENT_INSTRUCTIONS.isTarget(bad)).toBe(false);
  for (const bad of [{ ...change, provider: 'claude-code' }, { ...change, revision: 'bad' }, { target, revision }, { ...change, content: '\uD800' }]) expect(AGENT_INSTRUCTIONS.isChange(bad)).toBe(false);
});
it('keeps full views bounded and target-specific without accepting prefixes or authority fields', () => {
  expect(AGENT_INSTRUCTIONS.isView(view, target)).toBe(true);
  for (const bad of [{ ...view, truncated: true }, { ...view, owner: 'private' }, { ...view, target: { ...target, agentId: 'other' } }, { ...view, content: 'a'.repeat(32769) },
    { ...view, relative: '/absolute' }, { ...view, relative: '../AGENTS.md' }, { ...view, relative: 'C:\\AGENTS.md' }, { ...view, reason: 'agent_running' }]) expect(AGENT_INSTRUCTIONS.isView(bad, target)).toBe(false);
  expect(AGENT_INSTRUCTIONS.isView({ ...view, editable: false, reason: 'agent_running' }, target)).toBe(true);
});
it('validates the complete exact proposed text in the review, never just a prefix or digest', () => {
  expect(AGENT_INSTRUCTIONS.isAdmission(admission, change)).toBe(true);
  expect(AGENT_INSTRUCTIONS.isAdmission({ ...admission, summary: { ...admission.summary, content: 'Different' } }, change)).toBe(false);
  expect(AGENT_INSTRUCTIONS.isAdmission({ ...admission, summary: { ...admission.summary, truncated: true } }, change)).toBe(false);
});
it('keeps submit/status receipts free of instruction text and validates the typed success result', () => {
  const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
  expect(AGENT_INSTRUCTIONS.isReceipt(receipt, target, operation)).toBe(true);
  expect(AGENT_INSTRUCTIONS.isReceipt({ ...receipt, applied: null }, target, operation)).toBe(false);
  expect(AGENT_INSTRUCTIONS.isReceipt({ ...receipt, result: { saved: true, content: 'private' } }, target, operation)).toBe(false);
  expect(AGENT_INSTRUCTIONS.isReceipt({ ...receipt, subject: { ...target, agentId: 'replacement' } }, target, operation)).toBe(false);
  expect(AGENT_INSTRUCTIONS.isReceipt({ operation, subject: target, state: 'pending', applied: null }, target, operation)).toBe(true);
  expect(AGENT_INSTRUCTIONS.isReceipt({ ...receipt, state: 'pending' }, target, operation)).toBe(false);
});
it('fits even maximally escaped complete text in the explicit encoded-body ceiling', () => {
  const content = '\u0000'.repeat(AGENT_INSTRUCTIONS_LIMITS.textBytes);
  expect(AGENT_INSTRUCTIONS.isText(content)).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify({ ...change, content })).length).toBeLessThan(AGENT_INSTRUCTIONS_LIMITS.encodedBytes);
  expect(new TextEncoder().encode(JSON.stringify({ ...admission, summary: { ...admission.summary, content } })).length).toBeLessThan(AGENT_INSTRUCTIONS_LIMITS.encodedBytes);
});
it('preserves valid BOM and replacement characters but refuses lossy unpaired surrogates', () => {
  expect(AGENT_INSTRUCTIONS.isText('\uFEFFCustom text\n\uFFFD')).toBe(true);
  expect(AGENT_INSTRUCTIONS.isText('\uD800')).toBe(false);
  expect(AGENT_INSTRUCTIONS.isText('\uDC00')).toBe(false);
});
it('keeps the full-text predicate narrow without coercing objects or prefixes', () => {
  expect(AGENT_INSTRUCTIONS.isText('')).toBe(true);
  expect(AGENT_INSTRUCTIONS.isText({ text: 'partial', truncated: true })).toBe(false);
  expect(AGENT_INSTRUCTIONS.isText(null)).toBe(false);
});
