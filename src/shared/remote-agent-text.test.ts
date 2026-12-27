import { describe, expect, it } from 'vitest';
import type { AgentFileSource, AgentFileTarget, agentFileContract } from './remote-agent-file';
import { AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_LIMITS } from './remote-agent-instructions';
import { AGENT_PROVIDER_SKILLS, AGENT_PROVIDER_SKILLS_LIMITS, isAgentProviderSkillsInventory } from './remote-agent-provider-skills';

const selected = { projectId: 'project', agentId: 'selected' };
const skill = { ...selected, name: 'review' };
const revision = 'a'.repeat(64), operation = 'a'.repeat(36);

function textFileCases<T extends AgentFileTarget>(
  file: ReturnType<typeof agentFileContract<T, AgentFileSource, 'agent_running', { saved: true }>>,
  limits: { textBytes: number; encodedBytes: number }, target: T, relative: string,
) {
  const view = { version: 1, target, revision, provider: 'codex-cli', relative, scope: 'shared-project-root', editable: true, content: '\uFEFFComplete🙂' };
  const change = { target, revision, content: 'Full proposed text' };
  const admission = { operation, admission: revision, summary: { provider: 'codex-cli', relative, scope: 'agent-worktree', content: change.content } };

  it('accepts the complete UTF8 byte boundary and refuses a larger multibyte string without truncation', () => {
    expect(file.isText('🙂'.repeat(8192))).toBe(true);
    expect(file.isText('🙂'.repeat(8193))).toBe(false);
    expect(file.isText('x'.repeat(limits.textBytes))).toBe(true);
    expect(file.isText('x'.repeat(limits.textBytes + 1))).toBe(false);
  });

  it('accepts only a named ordinary registered target, full text, and a narrow change shape', () => {
    expect(file.isTarget(target)).toBe(true);
    expect(file.isChange(change)).toBe(true);
    for (const bad of [{ ...target, projectId: 'dispatcher' }, { ...target, path: '/host' }, { ...target, agentId: '../agent' }]) expect(file.isTarget(bad)).toBe(false);
    for (const bad of [{ ...change, provider: 'claude-code' }, { ...change, revision: 'bad' }, { target, revision }, { ...change, content: '\uD800' }]) expect(file.isChange(bad)).toBe(false);
  });

  it('keeps full views bounded and target-specific without accepting prefixes or authority fields', () => {
    expect(file.isView(view, target)).toBe(true);
    for (const bad of [{ ...view, truncated: true }, { ...view, owner: 'private' }, { ...view, target: { ...target, agentId: 'other' } }, { ...view, content: 'a'.repeat(32769) },
      { ...view, relative: '/absolute' }, { ...view, relative: '../AGENTS.md' }, { ...view, relative: 'C:\\AGENTS.md' }, { ...view, reason: 'agent_running' }]) expect(file.isView(bad, target)).toBe(false);
    expect(file.isView({ ...view, editable: false, reason: 'agent_running' }, target)).toBe(true);
  });

  it('validates the complete exact proposed text in the review, never just a prefix or digest', () => {
    expect(file.isAdmission(admission, change)).toBe(true);
    expect(file.isAdmission({ ...admission, summary: { ...admission.summary, content: 'Different' } }, change)).toBe(false);
    expect(file.isAdmission({ ...admission, summary: { ...admission.summary, truncated: true } }, change)).toBe(false);
  });

  it('keeps submit/status receipts free of instruction text and validates the typed success result', () => {
    const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
    expect(file.isReceipt(receipt, target, operation)).toBe(true);
    expect(file.isReceipt({ ...receipt, applied: null }, target, operation)).toBe(false);
    expect(file.isReceipt({ ...receipt, result: { saved: true, content: 'private' } }, target, operation)).toBe(false);
    expect(file.isReceipt({ ...receipt, subject: { ...target, agentId: 'replacement' } }, target, operation)).toBe(false);
    expect(file.isReceipt({ operation, subject: target, state: 'pending', applied: null }, target, operation)).toBe(true);
    expect(file.isReceipt({ ...receipt, state: 'pending' }, target, operation)).toBe(false);
  });

  it('fits even maximally escaped complete text in the explicit encoded-body ceiling', () => {
    const content = '\u0000'.repeat(limits.textBytes);
    expect(file.isText(content)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify({ ...change, content })).length).toBeLessThan(limits.encodedBytes);
    expect(new TextEncoder().encode(JSON.stringify({ ...admission, summary: { ...admission.summary, content } })).length).toBeLessThan(limits.encodedBytes);
  });

  it('preserves valid BOM and replacement characters but refuses lossy unpaired surrogates', () => {
    expect(file.isText('\uFEFFCustom text\n\uFFFD')).toBe(true);
    expect(file.isText('\uD800')).toBe(false);
    expect(file.isText('\uDC00')).toBe(false);
  });

  it('keeps the full-text predicate narrow without coercing objects or prefixes', () => {
    expect(file.isText('')).toBe(true);
    expect(file.isText({ text: 'partial', truncated: true })).toBe(false);
    expect(file.isText(null)).toBe(false);
  });
}

describe('instructions', () => textFileCases(AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_LIMITS, selected, 'AGENTS.md'));
describe('skills', () => textFileCases(AGENT_PROVIDER_SKILLS, AGENT_PROVIDER_SKILLS_LIMITS, skill, '.agents/skills/review/SKILL.md'));

it('requires a named skill and the matching SKILL.md for both a read and a review', () => {
  const file = AGENT_PROVIDER_SKILLS;
  for (const name of ['foo.', 'foo ']) expect(file.isTarget({ ...skill, name })).toBe(false);
  expect(file.isTarget(selected)).toBe(false);
  expect(AGENT_INSTRUCTIONS.isTarget(skill)).toBe(false);
  const change = { target: skill, revision, content: 'Full proposed text' };
  const summary = { provider: 'codex-cli', relative: '.agents/skills/other/SKILL.md', scope: 'agent-worktree', content: change.content };
  expect(file.isView({ ...summary, ...change, version: 1, editable: true }, skill)).toBe(false);
  expect(file.isAdmission({ operation, admission: revision, summary }, change)).toBe(false);
});

it('admits only bounded selected disk names, with exact counts and no paths or loaded claims', () => {
  const inventory = { version: 1, target: selected, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree', rows: [{ name: 'review', managed: false }], total: 1, omitted: 0 };
  expect(isAgentProviderSkillsInventory(inventory, selected)).toBe(true);
  for (const value of [{ ...inventory, rows: [{ name: '../escape', managed: false }] }, { ...inventory, target: { ...selected, agentId: 'other' } },
    { ...inventory, rows: [...inventory.rows, ...inventory.rows], total: 2 }, { ...inventory, total: 0, omitted: -1 }, { ...inventory, total: 4097, omitted: 4096 },
    { ...inventory, rows: [{ ...inventory.rows[0], path: '/private' }] }, { ...inventory, loaded: true }, { ...inventory, omitted: 1 }]) expect(isAgentProviderSkillsInventory(value, selected)).toBe(false);
});
