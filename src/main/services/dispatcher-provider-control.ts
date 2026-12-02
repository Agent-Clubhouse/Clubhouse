import * as projectStore from './project-store';
/** Provider control uses the existing Dispatcher/connected-target authority.
 * hands-off and ask-before-start permit saving; ask-everything requires the
 * manual settings surface. This never starts an agent or grants helper control.
 */
import { previewAgentProvider, changeAgentProvider } from './agent-provider-control';
import { agentRegistry } from './agent-registry';
import { isDispatcherAgent } from './clubhouse-mcp/dispatcher-gate';
import { mcpCallAccess } from './clubhouse-mcp/mcp-call-gate';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { isBindingRemovedByUser } from './persisted-bindings';
import { readAgentCensus, isConnectedOrchestrator } from './dispatcher-connections';
import { auditString, recordDispatcherControl } from '../telemetry/dispatcher-telemetry';
import { MobileControlError } from './mobile-control';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import type { RecipientDispatcherControl } from './annex-recipient-control';
import { canonical } from '../../shared/canonical';
import type { DurableAgentConfig } from '../../shared/types';

export async function dispatcherProviderControl(callerId: string, targetId: string, change: boolean, args: Record<string, unknown>, recipient?: RecipientDispatcherControl) {
  const suffix = change ? 'change_provider' : 'preview_provider';
  const refuse = (code: string): never => { throw new MobileControlError(code, 403); };
  // This wire alone, not the app-wide binding version: any wire anywhere changing bumps
  // that, which made a preview's token stale for unrelated reasons (#3109).
  const wireOf = () => bindingManager.getBindingsForAgent(callerId).find((b) => b.targetId === targetId && b.targetKind === 'agent');
  const signatureOf = (wire: ReturnType<typeof wireOf>) => (wire ? JSON.stringify([...(wire.disabledTools ?? [])].sort()) : '');
  const signature = signatureOf(wireOf());
  let projectPath = '';
  let recipientConfig: string | undefined;
  const assertAuthorized = async () => {
    const syncCheck = () => {
      if (recipient) recipient.assertAuthorized();
      // A recipient control from another computer replaces the local checks. This computer's own Dispatcher
      // acting for another computer (#4011) passes both: its token fence and every local check below.
      if (recipient && !recipient.ownDispatcher) return;
      if (!isDispatcherAgent(callerId) || mcpCallAccess(callerId, agentRegistry.get(callerId)?.projectPath) !== 'open') refuse('not_dispatcher');
      if (callerId === targetId) refuse('self_target');
      const wire = wireOf();
      if (!wire || isBindingRemovedByUser(callerId, targetId)) refuse('permission_revoked');
      // A denied sleep control cannot be bypassed by the new saved-provider control.
      if (wire!.disabledTools?.some((tool) => [suffix, 'sleep_agent'].includes(tool))) refuse('tool_denied');
      if (signatureOf(wire) !== signature) refuse('permission_revoked');
    };
    syncCheck();
    const census = recipient ? await readAgentCensus({ strict: true }) : await readAgentCensus();
    const entry = census.agents.get(targetId);
    syncCheck();
    if (recipient && (!entry || !census.registered.has(entry.projectPath) || census.unreadable.has(entry.projectPath))) refuse('stale_state');
    if (!entry || !isConnectedOrchestrator(entry.agent, entry.policy)) refuse('not_connected_orchestrator');
    if (entry!.policy.control === 'ask-everything') refuse('control_requires_user');
    if (projectPath && projectPath !== entry!.projectPath) refuse('stale_state');
    if (recipient) {
      const current = canonical(entry!.agent);
      if (recipientConfig !== undefined && recipientConfig !== current) refuse('stale_state');
      recipientConfig = current;
    }
    projectPath = entry!.projectPath;
  };
  try {
    if (Object.keys(args).some((key) => !['provider', ...(change ? ['expectedState'] : [])].includes(key))
      || typeof args.provider !== 'string' || !args.provider || args.provider.length > 128
      || (change && (typeof args.expectedState !== 'string' || !args.expectedState))) refuse('invalid_args');
    await assertAuthorized();
    const actor = { key: recipient?.key ?? `dispatcher:${callerId}:${targetId}:${signature}`, assertAuthorized,
      ...(recipient && { assertLegacyCommitAuthorized: (agent: DurableAgentConfig | null) => {
        recipient.assertAuthorized();
        if (!agent || canonical(agent) !== recipientConfig) refuse('stale_state');
      } }) };
    const result = change
      ? await changeAgentProvider(projectPath, targetId, args.provider as string, args.expectedState as string, actor)
      : await previewAgentProvider(projectPath, targetId, args.provider as string, actor);
    const audited = recordDispatcherControl({ tool: suffix, actorId: callerId, targets: [targetId], requested: { provider: auditString(args.provider) }, outcome: 'ok' });
    if (change) {
      const project = (await projectStore.list()).find((p) => p.path === projectPath);
      if (project) broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
    }
    return { ...result, ...(!audited && { audit_warning: 'Local telemetry recording is off, so this is not in the audit record.' }) };
  } catch (err) {
    const code = err instanceof MobileControlError ? err.code : 'provider_control_failed';
    recordDispatcherControl({ tool: suffix, actorId: callerId, targets: [auditString(targetId)], outcome: 'refused', code });
    throw err;
  }
}
