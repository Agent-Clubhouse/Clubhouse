import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectMcp } from '../e2e/mcp-agent';
import { mcpCallDiagnostic } from './mcp-refusal-category';

const secret = 'PRIVATE_TASK_TOKEN_/private/path_secret';
const reply = (text: string, isError = true) => ({ result: { isError, content: [{ type: 'text', text }] } });
afterEach(() => vi.unstubAllGlobals());

describe('MCP refusal diagnostics', () => {
  it.each([
    ['ask_first', 'approval_required'], ['no_grant', 'permission_refused'], ['tool_denied', 'permission_refused'],
    ['caller_unknown', 'caller_unavailable'], ['unknown_tool', 'tool_unavailable'], ['invalid_args', 'invalid_request'],
    ['other_machine', 'target_unavailable'], [secret, 'unclassified_refusal'], ['constructor', 'unclassified_refusal'],
  ])('projects the code %s without any other error fields', (code, category) => {
    const diagnostic = mcpCallDiagnostic(reply(JSON.stringify({ code, message: secret, task: secret, path: secret, token: secret })));
    expect(diagnostic).toEqual({ isError: true, text: '', refusalCategory: category });
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
  });

  it.each([
    ["Not done yet: this needs the user's approval (" + secret, 'approval_required'],
    ["This call needs the user's approval, " + secret, 'approval_required'],
    ["You don't have the Clubhouse permission " + secret, 'permission_refused'],
    ['That computer is not a member of this Annex Network.', 'target_unavailable'],
    ['Handoff offer was refused or could not be persisted. Check the target, connection, permissions and secret-free metadata.', 'handoff_refused'],
    [secret, 'unclassified_refusal'],
  ])('maps a plain reply to a fixed category (%#)', (text, category) => {
    const diagnostic = mcpCallDiagnostic(reply(text));
    expect(diagnostic).toEqual({ isError: true, text: '', refusalCategory: category });
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
  });

  it('does not parse unbounded error JSON or echo an RPC error', () => {
    expect(mcpCallDiagnostic(reply(JSON.stringify({ code: 'no_grant', message: secret.repeat(200) })))).toEqual({
      isError: true, text: '', refusalCategory: 'unclassified_refusal',
    });
    expect(mcpCallDiagnostic({ error: { code: secret, message: secret, data: { secret } } })).toEqual({
      isError: true, text: '', refusalCategory: 'rpc_error',
    });
  });

  it.each([null, {}, { result: {} }, { result: { content: [] } }, { result: { content: [{ type: 'image', text: secret }] } }])('keeps malformed replies private (%#)', value => {
    expect(mcpCallDiagnostic(value)).toEqual({ isError: true, text: '', refusalCategory: 'malformed_response' });
  });

  it('preserves the successful text needed for the existing agreement assertions', () => {
    const text = JSON.stringify({ state: 'offered', id: 'fixture' });
    expect(mcpCallDiagnostic(reply(text, false))).toEqual({ isError: false, text, refusalCategory: 'none' });
  });

  it('adds diagnostics at the MCP boundary without changing ordinary callText', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: {} })))
      .mockResolvedValueOnce(new Response(JSON.stringify(reply(secret))))
      .mockResolvedValueOnce(new Response(JSON.stringify(reply(secret)))));
    const client = await connectMcp({ CLUBHOUSE_MCP_PORT: '1', CLUBHOUSE_AGENT_ID: 'fixture' });
    expect(await client.callText('offer_handoff', { task: secret })).toEqual({ isError: true, text: secret });
    expect(await client.callTextWithRefusalCategory('offer_handoff', { task: secret })).toEqual({
      isError: true, text: '', refusalCategory: 'unclassified_refusal',
    });
  });

  it.each([
    [new Error(secret), 'transport_error'],
    [new SyntaxError(secret), 'malformed_response'],
  ])('never reflects a client exception (%#)', async (error, category) => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: {} })))
      .mockRejectedValueOnce(error));
    const client = await connectMcp({ CLUBHOUSE_MCP_PORT: '1', CLUBHOUSE_AGENT_ID: 'fixture' });
    expect(await client.callTextWithRefusalCategory('offer_handoff')).toEqual({ isError: true, text: '', refusalCategory: category });
  });
});
