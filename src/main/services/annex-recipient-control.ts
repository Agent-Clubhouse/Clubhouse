/** Main-only group admission for native Dispatcher controls received from a peer. */
import { formatAgentAddress } from '../../shared/agent-address';
import { canonical } from '../../shared/canonical';
import { activeAgentLinks } from '../../shared/connection-grants';
import { captureRemoteCallAdmission, currentRemoteCaller, isNetworkComputer } from './annex-agent-calls';
import { agentRegistry } from './agent-registry';
import { getConnectionDirection } from './connection-grants-store';
import { remoteFederationController } from './dispatcher-federation';
import { takeOwnDispatcherControl } from './federation-own-control';
import { MobileControlError } from './mobile-control';
import { projectRegistryMutationState } from './project-store';

export type RecipientDispatcherTool = 'sleep_agent' | 'preview_provider' | 'change_provider';
export interface RecipientDispatcherControl {
  /** Stable across preview/apply, bound to this host's original connection. */
  key: string;
  assertAuthorized(): void;
  /**
   * #4011: this computer's own Dispatcher acting through its own bound wire. The tool still runs every check
   * it runs for a local call by that Dispatcher, in addition to assertAuthorized.
   */
  ownDispatcher?: true;
}

/**
 * This supplies a native tool group, never a grant. The recipient's original
 * admission must already cover this exact target/tool/args and current rights.
 * No caller role, connection or permission assertion is accepted from arguments.
 */
export function captureRecipientDispatcherControl(callerId: string, targetId: string,
  tool: RecipientDispatcherTool, args: Record<string, unknown>): RecipientDispatcherControl | undefined {
  const caller = currentRemoteCaller();
  // A purely local call gets undefined and the tool runs its own local checks. A remote caller never does.
  if (!caller) return undefined;
  // #4011: this computer's own Dispatcher running its own bound sleep_agent, preview_provider or change_provider
  // for the other computer's Dispatcher. Only inside the federation receiver's one-use token for exactly this
  // tool, Dispatcher and target. Everything else is denied below; a remote caller never gets undefined.
  const own = takeOwnDispatcherControl(callerId, targetId, tool);
  if (own) {
    const assertOwn = () => {
      const current = currentRemoteCaller();
      if (!own.open() || current?.machineId !== own.machine || current.agentId !== own.callerAgentId
        || caller.machineId !== own.machine || caller.agentId !== own.callerAgentId) throw new MobileControlError('permission_revoked', 403);
    };
    assertOwn();
    // Preview and change share one key, so a preview's expectedState is good for the matching change only.
    const action = tool === 'sleep_agent' ? 'federation-own-sleep' : 'federation-own-provider';
    return { key: canonical([action, own.machine, own.callerAgentId, own.dispatcherId, own.targetId]), assertAuthorized: assertOwn, ownDispatcher: true };
  }
  const address = formatAgentAddress({ agentId: caller.agentId, machine: caller.machineId });
  const admission = captureRemoteCallAdmission(targetId, tool, args);
  const controller = () => remoteFederationController(caller.machineId);
  const role = () => {
    const current = controller();
    return current?.enabled === true && current.agentId === caller.agentId;
  };
  const direction = () => getConnectionDirection({ agentId: caller.agentId, machineId: caller.machineId }, { agentId: targetId });
  const originalDirection = canonical(direction());
  const target = agentRegistry.get(targetId);
  const originalNonce = target?.nonce;
  const registration = { ...projectRegistryMutationState() };
  const assertAuthorized = () => {
    if (callerId !== address || !isNetworkComputer(caller.machineId) || !role() || !admission?.()) {
      throw new MobileControlError('permission_revoked', 403);
    }
    const current = direction();
    if (!current || current.removedByUser || !(current.link || current.cardLink || activeAgentLinks(current).length)
      || canonical(current) !== originalDirection || current.disabledTools.includes(tool)
      || (tool !== 'sleep_agent' && current.disabledTools.includes('sleep_agent'))
      || agentRegistry.get(targetId) !== target || target?.nonce !== originalNonce
      || registration.pending || projectRegistryMutationState().pending
      || projectRegistryMutationState().generation !== registration.generation) {
      throw new MobileControlError('permission_revoked', 403);
    }
  };
  assertAuthorized();
  return { key: canonical(['recipient-dispatcher', address, targetId, originalDirection]), assertAuthorized };
}
