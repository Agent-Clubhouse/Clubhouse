import { expect, it } from 'vitest';
import { AGENT_PROVIDER_MCP_LIMITS, MISSING_PROVIDER_MCP_JSON, isAgentProviderMcpText, providerMcpMessageFits, isAgentProviderMcpView, isAgentProviderMcpChange, isAgentProviderMcpChangeShape, isAgentProviderMcpAdmission, isAgentProviderMcpReceipt } from './remote-agent-provider-mcp';
const target = { projectId: 'registered', agentId: 'selected' }, revision = 'a'.repeat(64), operation = '11111111-1111-4111-8111-111111111111';
const source = { provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'agent-worktree' as const, missing: true };
it('allows complete text above 32 KiB while enforcing actual JSON encoding and UTF8, without truncation', () => {
  expect(isAgentProviderMcpText('x'.repeat(64 * 1024))).toBe(true);
  const escaped = '"'.repeat(140 * 1024); expect(escaped.length).toBeLessThan(AGENT_PROVIDER_MCP_LIMITS.encodedBytes); expect(isAgentProviderMcpText(escaped)).toBe(false);
  expect(isAgentProviderMcpText('\ud800')).toBe(false); expect(isAgentProviderMcpText('literal🙂')).toBe(true);
});
it('accounts for the complete view/admission envelope, including metadata, rather than a separate raw limit', () => {
  const content = 'x'.repeat(AGENT_PROVIDER_MCP_LIMITS.encodedBytes - 15);
  expect(isAgentProviderMcpText(content)).toBe(true);
  expect(providerMcpMessageFits({ version: 1, target, revision, ...source, content, editable: true })).toBe(false);
});
it('keeps a genuinely missing default distinct from existing malformed text that can be repaired', () => {
  const view = { version: 1, target, revision, ...source, content: MISSING_PROVIDER_MCP_JSON, editable: true };
  expect(isAgentProviderMcpView(view, target)).toBe(true); expect(isAgentProviderMcpView({ ...view, missing: false, content: '{broken original' }, target)).toBe(true);
  expect(isAgentProviderMcpView({ ...view, target: { ...target, agentId: 'other' } }, target)).toBe(false); expect(isAgentProviderMcpView({ ...view, path: '/controller/path' }, target)).toBe(false);
});
it('keeps document proof and native paths off the host change and binds the complete human review text', () => {
  const change = { target, revision, content: MISSING_PROVIDER_MCP_JSON };
  expect(isAgentProviderMcpChange(change)).toBe(true); expect(isAgentProviderMcpChange({ ...change, readProof: 'b'.repeat(64) })).toBe(false);
  const admission = { operation, admission: 'c'.repeat(64), summary: { ...source, content: change.content } };
  expect(isAgentProviderMcpAdmission(admission, change)).toBe(true); expect(isAgentProviderMcpAdmission({ ...admission, summary: { ...admission.summary, content: 'different' } }, change)).toBe(false);
});
it('never calls a known directory-only partial unapplied, or an ambiguous file write saved', () => {
  const receipt = { operation, subject: target, state: 'settled', applied: null, error: 'agent_provider_mcp_directory_created_file_unwritten', result: { saved: false, directoriesCreated: true, fileWritten: false, cleanupFailed: false } };
  expect(isAgentProviderMcpReceipt(receipt, target, operation)).toBe(true); expect(isAgentProviderMcpReceipt({ ...receipt, applied: false }, target, operation)).toBe(false);
  expect(isAgentProviderMcpReceipt({ ...receipt, applied: true }, target, operation)).toBe(false);
  expect(isAgentProviderMcpReceipt({ ...receipt, result: { ...receipt.result, directoriesCreated: false, fileWritten: null } }, target, operation)).toBe(true);
});
it('preserves cleanup flags on a determinate refusal without claiming a primary file change', () => {
  const receipt = { operation, subject: target, state: 'settled', applied: false, error: 'agent_provider_mcp_changed', result: { saved: false, directoriesCreated: false, fileWritten: false, cleanupFailed: true } };
  expect(isAgentProviderMcpReceipt(receipt, target, operation)).toBe(true);
  expect(isAgentProviderMcpReceipt({ ...receipt, result: { ...receipt.result, content: 'PRIVATE_VALUE' } }, target, operation)).toBe(false);
});

it('distinguishes oversized text from malformed change shape without accepting unknown host fields', () => {
  const large = { target, revision, content: 'PRIVATE_VALUE' + 'x'.repeat(AGENT_PROVIDER_MCP_LIMITS.encodedBytes) };
  expect(isAgentProviderMcpChangeShape(large)).toBe(true); expect(isAgentProviderMcpChange(large)).toBe(false);
  for (const value of [null, [], { ...large, content: 1 }, { ...large, revision: 'PRIVATE_INVALID_REVISION' }, { ...large, target: { projectId: 'p', agentId: '../host' } }, { ...large, path: '/PRIVATE_CONFIG' }]) expect(isAgentProviderMcpChangeShape(value)).toBe(false);
});
