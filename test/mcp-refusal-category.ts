/** E2E-only projection: an error reply contributes a fixed category, never its contents. */
export type McpRefusalCategory = 'none' | 'approval_required' | 'permission_refused' | 'caller_unavailable'
  | 'tool_unavailable' | 'invalid_request' | 'target_unavailable' | 'handoff_refused'
  | 'unclassified_refusal' | 'rpc_error' | 'transport_error' | 'malformed_response';

export interface McpCallDiagnostic {
  isError: boolean;
  /** Successful tool text only. Error replies are discarded. */
  text: string;
  refusalCategory: McpRefusalCategory;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function category(text: string): McpRefusalCategory {
  // These are protocol code names, not arbitrary strings copied into a log.
  const codes: Readonly<Record<string, McpRefusalCategory>> = {
    ask_first: 'approval_required', no_grant: 'permission_refused', tool_denied: 'permission_refused', group_off: 'permission_refused',
    caller_unknown: 'caller_unavailable', unknown_tool: 'tool_unavailable', unparseable: 'tool_unavailable', no_binding: 'tool_unavailable',
    invalid_args: 'invalid_request', other_machine: 'target_unavailable',
  };
  if (text.length <= 4096) {
    try {
      const code = object(JSON.parse(text))?.code;
      if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(codes, code)) return codes[code];
    } catch { /* Plain text refusals are also part of the existing MCP contract. */ }
  }
  if (text.startsWith("Not done yet: this needs the user's approval (")
    || text.startsWith("This call needs the user's approval")) return 'approval_required';
  if (text.startsWith("You don't have the Clubhouse permission ")
    || text === "You don't have a Clubhouse permission for this. Ask the user if you need it.") return 'permission_refused';
  if (text === 'That computer is not a member of this Annex Network.'
    || text === 'That computer name is ambiguous. Use its full fingerprint from list_other_dispatchers.') return 'target_unavailable';
  if (text === 'Handoff offer was refused or could not be persisted. Check the target, connection, permissions and secret-free metadata.') return 'handoff_refused';
  return 'unclassified_refusal';
}

export const mcpCallFailure = (refusalCategory: 'transport_error' | 'malformed_response'): McpCallDiagnostic =>
  ({ isError: true, text: '', refusalCategory });

/** JSON-RPC error bodies, unknown codes and tool error text are never returned. */
export function mcpCallDiagnostic(reply: unknown): McpCallDiagnostic {
  const envelope = object(reply);
  if (!envelope) return mcpCallFailure('malformed_response');
  if (envelope.error !== undefined) return { isError: true, text: '', refusalCategory: 'rpc_error' };
  const result = object(envelope.result);
  if (!result || !Array.isArray(result.content)) return mcpCallFailure('malformed_response');
  const first = object(result.content[0]);
  const text = first?.text;
  if (first?.type !== 'text' || typeof text !== 'string') return mcpCallFailure('malformed_response');
  return result.isError
    ? { isError: true, text: '', refusalCategory: category(text) }
    : { isError: false, text, refusalCategory: 'none' };
}
