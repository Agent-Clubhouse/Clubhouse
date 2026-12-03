import { expect, it } from 'vitest';
import { encodeManagedMcpDraft, parseManagedMcpDraft, parseManagedMcpRevision } from './managed-mcp-payload';
import { MANAGED_PAYLOAD_LIMITS } from '../../shared/remote-managed-payloads';
const draft = { name: 'Literal MCP', description: 'Human description', content: { serverKey: 'literal-mcp', transport: 'stdio' as const, command: 'node', args: ['--literal', 'Human\r\n🙂\u0000\ud800'] } };
it('counts JSON escaping before allocation and preserves literal supported strings at native validation', () => {
  const { args: _args, ...content } = draft.content;
  const value = { ...draft, content: { ...content, args: ['Human\r\n🙂\u0001\ud800'] } };
  expect(encodeManagedMcpDraft(value)).toEqual(Buffer.from(JSON.stringify(value)));
  expect(parseManagedMcpDraft(encodeManagedMcpDraft(value))).toEqual(value);
});
it('admits native-sized long commands/argument/env lists, without skill or remote MCP limits', () => {
  const value = { ...draft, content: { ...draft.content, args: Array.from({ length: 4096 }, (_, i) => `argument-${i}`), envVars: Array.from({ length: 4096 }, (_, i) => `VAR_${i}`) } };
  expect(parseManagedMcpDraft(encodeManagedMcpDraft(value))).toEqual(value);
});
it('refuses transfer capacity before making an escaped oversized envelope, never as invalid MCP', () => {
  expect(() => encodeManagedMcpDraft({ ...draft, content: { ...draft.content, command: 'x'.repeat(MANAGED_PAYLOAD_LIMITS.payloadBytes + 1) } })).toThrow('managed_mcps_staging_busy');
});
it.each([
  '{"name":"MCP","description":"","content":{"serverKey":"s","transport":"stdio","command":"node","args":[[]]}}',
  '{"name":"MCP","description":"","content":{"serverKey":"s","transport":"stdio","command":"node","env":{"TOKEN":"private"}}}',
  '{"name":"MCP","description":"","content":{"serverKey":"s","transport":"stdio","command":"node","command":"other"}}',
  '{"name":"MCP","description":"","content":{"serverKey":"s","transport":"stdio","command":"node","auth":"external"}}',
])('refuses non-native draft shapes or host-only fields before a native effect', text => {
  expect(() => parseManagedMcpDraft(Buffer.from(text))).toThrow('managed_mcps_invalid_payload');
});
it('retains immutable host-only saved fields solely for hash binding, not in the draft grammar', () => {
  const payload = { serverKey: 's', transport: 'stdio', command: 'node', env: { MODE: 'development' }, auth: 'external', upstream: { package: 'vendor', version: '1' } };
  expect(parseManagedMcpRevision(Buffer.from(JSON.stringify({ assetId: 'a', kind: 'mcp', revision: 1, contentHash: 'h', payload })))).toEqual({ assetId: 'a', revision: 1, payload });
});
