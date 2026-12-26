/** Foreign MCP Actions inventory. Human management catalogs are deliberately separate. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { formatAgentAddress, isMachineFingerprint } from '../../shared/agent-address';
import { currentRemoteCaller, type AuthorizedProjectCatalog, type ProjectCatalogReadContext } from './annex-agent-calls';
import { callerGrants, decideGrant } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision } from './agent-grants-store';
import { lazyService } from '../util/lazy-service';
import { ActionsReadApprovalStore } from './annex-actions-read-approval';
import { authorizeRemoteGrant } from './remote-grant-approval';
import { getIdentity } from './annex-identity';
import type { ProjectReadApprovalHandle } from './annex-project-read-approval';
import { compactResult, errorResult } from './clubhouse-mcp/tool-result';

const approvals = new ActionsReadApprovalStore(authorizeRemoteGrant);
// A static reader import pulls the whole Actions engine ahead of startActions.
const loadReader = lazyService(() => import(/* webpackChunkName: "actions" */ './clubhouse-mcp/tools/action-reader'));
/** Retains original admission/policy, not an individual response or any catalog data. */
function approvalAuthority(address: string, identity: string, operationCurrent: () => void): () => void {
  const policy = JSON.stringify(callerGrants(address)), revision = getAgentGrantRevision(address);
  const original = AsyncLocalStorage.snapshot();
  return () => original(() => {
    operationCurrent();
    if (getIdentity()?.fingerprint.toLowerCase() !== identity || getAgentGrantRevision(address) !== revision || JSON.stringify(callerGrants(address)) !== policy) throw new Error('actions_read_operation_retired');
  });
}

/** The caller is installed by authenticated read dispatch, never by an MCP argument. */
export async function readActionsForRemoteCaller(assertAuthorized: () => void, context?: ProjectCatalogReadContext): Promise<AuthorizedProjectCatalog> {
  const refused = (): AuthorizedProjectCatalog => ({ result: errorResult('The original Actions reader is unavailable. No catalog was returned.'), assertCurrent: assertAuthorized });
  try {
    assertAuthorized();
    const caller = currentRemoteCaller(), identity = getIdentity()?.fingerprint.toLowerCase();
    if (!identity || !caller || typeof caller.machineId !== 'string' || !isMachineFingerprint(caller.machineId) || typeof caller.agentId !== 'string' || !caller.agentId || caller.agentId.includes('@') || caller.agentId.length > 200) return refused();
    const address = formatAgentAddress({ agentId: caller.agentId, machine: caller.machineId });
    const policy = JSON.stringify(callerGrants(address)), revision = getAgentGrantRevision(address);
    const current = () => {
      assertAuthorized();
      if (getIdentity()?.fingerprint.toLowerCase() !== identity || currentRemoteCaller() !== caller || getAgentGrantRevision(address) !== revision || JSON.stringify(callerGrants(address)) !== policy) throw new Error('actions_reader_retired');
    };
    const decision = decideGrant(address, 'action.read', { kind: 'app' });
    current();
    let approved = false, approvalCurrent = () => {};
    const pending: ProjectReadApprovalHandle[] = [];
    const input = context && { machine: caller.machineId, callerId: caller.agentId, epoch: context.epoch };
    if (context?.followUp && input) {
      const resumed = await approvals.resume({ ...input, assertAuthorized: current }, context.followUp);
      current(); approvalCurrent = resumed.assertCurrent;
      if (resumed.pending) pending.push(resumed.pending);
      else if (resumed.allowed) approved = true;
      else return refused();
    } else if (decision.outcome === 'ask' && context && input) {
      const handle = await approvals.begin({ ...input, assertAuthorized: approvalAuthority(address, identity, context.assertOperationCurrent), assertRequestCurrent: current });
      current(); if (handle) pending.push(handle);
    }
    if (!approved && decision.outcome !== 'allow') return {
      result: errorResult(JSON.stringify({ machine: { fingerprint: identity }, access: {
        outcome: decision.outcome === 'ask' ? 'ask' : 'denied', approvalRequested: pending.length > 0, approvals: pending,
        ...(context?.followUp && { followUp: { ...context.followUp, status: 'needs_approval' } }),
      } })), assertCurrent: () => { current(); approvalCurrent(); },
    };
    const assertRead = () => {
      current(); approvalCurrent();
      if (!approved && decideGrant(address, 'action.read', { kind: 'app' }).outcome !== 'allow') throw new Error('actions_catalog_changed');
    };
    let service = loadReader();
    if (service instanceof Promise) {
      service = await service;
      // Only the module is shared. Each request must still own its grant or approval.
      assertRead();
    }
    const { readActionCatalogForReader } = service;
    const reader = { kind: 'agent' as const, agentId: address };
    const catalog = readActionCatalogForReader(reader);
    current(); approvalCurrent();
    const projection = JSON.stringify(catalog);
    const assertCurrent = () => {
      assertRead();
      if (JSON.stringify(readActionCatalogForReader(reader)) !== projection) throw new Error('actions_catalog_changed');
      current();
    };
    assertCurrent();
    return { result: compactResult({ ...catalog, machine: { fingerprint: identity },
      access: { approvals: [], ...(context?.followUp && { followUp: { ...context.followUp, status: 'consumed' } }) } }), assertCurrent };
  } catch {
    // telemetry-exempt: no action, source, history, or grant details on retirement/unavailable state.
    return refused();
  }
}
