import type { MobileHandoffCommand } from '../../shared/mobile-control';
import { callTool } from './clubhouse-mcp/tool-registry';
import { withHandoffControlAuthority } from './handoff-control-authority';

/** Use the original agent's normal grants, Ask and host-owned handoff preparation.
 * An Ask is returned as a tool refusal; only a separate human grant.answer can
 * answer it. After approval submit a new command ID with the same arguments.
 */
export async function runMobileHandoff(command: MobileHandoffCommand, assertAuthorized: () => void) {
  const { type, agentId, ...args } = command;
  // The command envelope is not part of the exact call's approval key.
  const { version: _version, epoch: _epoch, commandId: _commandId, ...intent } = args as typeof args & { version?: number; epoch?: string; commandId?: string };
  return withHandoffControlAuthority(assertAuthorized, async () => {
    assertAuthorized();
    const result = await callTool(agentId, type === 'handoff.offer' ? 'offer_handoff' : type === 'handoff.respond' ? 'respond_to_handoff' : 'cancel_handoff', intent);
    assertAuthorized();
    return result;
  });
}
