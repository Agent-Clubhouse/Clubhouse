/** Foreign MCP Actions inventory. Human management catalogs are deliberately separate. */
import { formatAgentAddress, isMachineFingerprint } from '../../shared/agent-address';
import type { McpToolResult } from './clubhouse-mcp/types';
import { currentRemoteCaller, type AuthorizedProjectCatalog } from './annex-agent-calls';
import { callerGrants, decideGrant } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision } from './agent-grants-store';
import { readActionCatalogForReader } from './clubhouse-mcp/tools/action-reader';

const error = (text: string): McpToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** The caller is installed by authenticated read dispatch, never by an MCP argument. */
export async function readActionsForRemoteCaller(assertAuthorized: () => void): Promise<AuthorizedProjectCatalog> {
  const refused = (): AuthorizedProjectCatalog => ({ result: error('The original Actions reader is unavailable. No catalog was returned.'), assertCurrent: assertAuthorized });
  try {
    assertAuthorized();
    const caller = currentRemoteCaller();
    if (!caller || typeof caller.machineId !== 'string' || !isMachineFingerprint(caller.machineId) || typeof caller.agentId !== 'string' || !caller.agentId || caller.agentId.includes('@') || caller.agentId.length > 200) return refused();
    const address = formatAgentAddress({ agentId: caller.agentId, machine: caller.machineId });
    const policy = JSON.stringify(callerGrants(address)), revision = getAgentGrantRevision(address);
    const current = () => {
      assertAuthorized();
      if (currentRemoteCaller() !== caller || getAgentGrantRevision(address) !== revision || JSON.stringify(callerGrants(address)) !== policy) throw new Error('actions_reader_retired');
    };
    const decision = decideGrant(address, 'action.read', { kind: 'app' });
    current();
    if (decision.outcome !== 'allow') return {
      // Interim adapter: no Ask is recorded until the landed exact-read continuation is composed.
      result: error(JSON.stringify({ access: decision.outcome === 'ask' ? 'ask' : 'denied', approvalRequested: false })), assertCurrent: current,
    };
    const reader = { kind: 'agent' as const, agentId: address };
    const catalog = readActionCatalogForReader(reader);
    current();
    const projection = JSON.stringify(catalog);
    const assertCurrent = () => {
      current();
      if (decideGrant(address, 'action.read', { kind: 'app' }).outcome !== 'allow' || JSON.stringify(readActionCatalogForReader(reader)) !== projection) throw new Error('actions_catalog_changed');
      current();
    };
    assertCurrent();
    return { result: { content: [{ type: 'text', text: projection }] }, assertCurrent };
  } catch {
    // telemetry-exempt: no action, source, history, or grant details on retirement/unavailable state.
    return refused();
  }
}
