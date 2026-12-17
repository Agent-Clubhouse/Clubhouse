import * as projectStore from './project-store';
/** Provider control uses the existing Dispatcher/connected-target authority.
 * hands-off and ask-before-start permit saving; ask-everything requires the
 * manual settings surface. This never starts an agent or grants helper control.
 */
import { previewAgentProvider, changeAgentProvider, type ProviderMoveCommitOptions, type ProviderMoveHandoffOptions } from './agent-provider-control';
import { chatTranscriptHead } from './agent-runtime/chat-transcript';
import { agentRegistry } from './agent-registry';
import { isDispatcherAgent } from './clubhouse-mcp/dispatcher-gate';
import { mcpCallAccess } from './clubhouse-mcp/mcp-call-gate';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { isBindingRemovedByUser } from './persisted-bindings';
import { readAgentCensus, isLinkableAgent } from './dispatcher-connections';
import { auditString, recordDispatcherControl, type AuditValue } from '../telemetry/dispatcher-telemetry';
import { MobileControlError } from './mobile-control';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { IPC } from '../../shared/ipc-channels';
import type { RecipientDispatcherControl } from './annex-recipient-control';
import { canonical } from '../../shared/canonical';
import { hasAsciiControl } from '../../shared/ascii-control';
import type { DurableAgentConfig } from '../../shared/types';
import type { ProviderSelection } from '../../shared/mobile-control';

const PROVIDER_CONTROL_FIELDS = ['provider', 'contractVersion', 'model', 'effort', 'requireHandoff', 'handoffId'] as const;
const CHANGE_PROVIDER_CONTROL_FIELDS = [...PROVIDER_CONTROL_FIELDS, 'expectedState', 'reason', 'resetsAt', 'bootstrap'] as const;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
    && !hasAsciiControl(value) && ISO_TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value));
}

export function isValidDispatcherProviderArgs(change: boolean, args: Record<string, unknown>): boolean {
  const allowed: readonly string[] = change ? CHANGE_PROVIDER_CONTROL_FIELDS : PROVIDER_CONTROL_FIELDS;
  if (Object.keys(args).some((key) => !allowed.includes(key))) return false;
  if (typeof args.provider !== 'string' || !args.provider || args.provider.length > 128 || hasAsciiControl(args.provider)) return false;
  if (change && (typeof args.expectedState !== 'string' || !args.expectedState)) return false;
  if (args.contractVersion !== undefined && args.contractVersion !== 2) return false;
  if (args.model !== undefined && args.model !== null
    && (typeof args.model !== 'string' || !args.model || args.model.length > 256 || args.model === 'default' || hasAsciiControl(args.model))) return false;
  if (args.effort !== undefined && args.effort !== null
    && (typeof args.effort !== 'string' || !args.effort || args.effort.length > 64 || hasAsciiControl(args.effort))) return false;
  if (args.requireHandoff !== undefined && typeof args.requireHandoff !== 'boolean') return false;
  if (args.handoffId !== undefined
    && (typeof args.handoffId !== 'string' || !args.handoffId || args.handoffId.length > 128 || hasAsciiControl(args.handoffId))) return false;
  if (change) {
    if (args.reason !== undefined && (typeof args.reason !== 'string' || !args.reason || args.reason.length > 128 || hasAsciiControl(args.reason))) return false;
    if (args.resetsAt !== undefined && !isValidIsoTimestamp(args.resetsAt)) return false;
    if (args.bootstrap !== undefined && typeof args.bootstrap !== 'boolean') return false;
  }
  return true;
}

function selectionFromArgs(args: Record<string, unknown>): ProviderSelection | undefined {
  if (args.contractVersion === undefined && args.model === undefined && args.effort === undefined) return undefined;
  return {
    contractVersion: 2,
    ...(args.model !== undefined && {
      model: args.model === null ? { kind: 'provider_default' as const } : { kind: 'selected' as const, id: args.model as string },
    }),
    ...(args.effort !== undefined && { effort: args.effort as string | null }),
  };
}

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
  const assertAuthorized = async () => {
    syncCheck();
    const census = recipient ? await readAgentCensus({ strict: true }) : await readAgentCensus();
    const entry = census.agents.get(targetId);
    syncCheck();
    if (recipient && (!entry || !census.registered.has(entry.projectPath) || census.unreadable.has(entry.projectPath))) refuse('stale_state');
    if (!entry || !isLinkableAgent(entry.agent, entry.policy)) refuse('not_connected_to_dispatcher');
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
    if (!isValidDispatcherProviderArgs(change, args)) refuse('invalid_args');
    const selection = selectionFromArgs(args);
    await assertAuthorized();
    const actor = {
      key: recipient?.key ?? `dispatcher:${callerId}:${targetId}:${signature}`,
      assertAuthorized,
      assertCommitAuthorized: syncCheck,
      ...(recipient && {
        assertLegacyCommitAuthorized: (agent: DurableAgentConfig | null) => {
          recipient.assertAuthorized();
          if (!agent || canonical(agent) !== recipientConfig) refuse('stale_state');
        },
        onCommitted: (agent: DurableAgentConfig) => {
          recipientConfig = canonical(agent);
        },
      }),
    };
    const handoffOptions: ProviderMoveHandoffOptions | undefined =
      typeof args.requireHandoff === 'boolean' || typeof args.handoffId === 'string'
        ? {
            ...(typeof args.requireHandoff === 'boolean' && { requireHandoff: args.requireHandoff }),
            ...(typeof args.handoffId === 'string' && { handoffId: args.handoffId }),
          }
        : undefined;
    let moveOptions: ProviderMoveCommitOptions | undefined;
    if (change) {
      let transcriptSessionId: string | undefined;
      try { transcriptSessionId = (await chatTranscriptHead(targetId)).sessionId ?? undefined; }
      catch { /* telemetry-exempt: missing transcript index does not block provider change. */ }
      moveOptions = {
        ...(typeof args.reason === 'string' && { reason: args.reason }),
        ...(typeof args.resetsAt === 'string' && { resetsAt: args.resetsAt }),
        bootstrap: args.bootstrap !== false,
        ...(transcriptSessionId && { transcriptSessionId }),
        ...handoffOptions,
      };
    }
    const result = change
      ? await changeAgentProvider(projectPath, targetId, args.provider as string, args.expectedState as string, actor, selection, moveOptions)
      : handoffOptions
        ? await previewAgentProvider(projectPath, targetId, args.provider as string, actor, undefined, selection, undefined, handoffOptions)
        : await previewAgentProvider(projectPath, targetId, args.provider as string, actor, undefined, selection);
    const requested: Record<string, AuditValue> = {
      provider: auditString(args.provider),
      ...(selection && { contractVersion: 2 }),
      ...(args.model !== undefined && { model: args.model === null ? null : auditString(args.model) }),
      ...(args.effort !== undefined && { effort: args.effort === null ? null : auditString(args.effort) }),
      ...(typeof args.requireHandoff === 'boolean' && { requireHandoff: args.requireHandoff }),
      ...(typeof args.handoffId === 'string' && { handoffId: auditString(args.handoffId) }),
      ...(typeof args.reason === 'string' && { reason: auditString(args.reason) }),
      ...(typeof args.resetsAt === 'string' && { resetsAt: auditString(args.resetsAt) }),
      ...(typeof args.bootstrap === 'boolean' && { bootstrap: args.bootstrap }),
    };
    const move = 'providerMove' in result && result.providerMove ? result.providerMove : undefined;
    const audited = recordDispatcherControl({
      tool: suffix,
      actorId: callerId,
      targets: [targetId],
      requested,
      ...(change && move && { before: { provider: move.previousProvider }, after: { provider: move.targetProvider } }),
      outcome: 'ok',
    });
    if (change) {
      const project = (await projectStore.list()).find((p) => p.path === projectPath);
      if (project) broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
    }
    return {
      ...result,
      moveHandoff: result.moveHandoff ?? { present: false as const },
      ...(!audited && { audit_warning: 'Local telemetry recording is off, so this is not in the audit record.' }),
    };
  } catch (err) {
    const code = err instanceof MobileControlError ? err.code : 'provider_control_failed';
    const refusedRequested: Record<string, AuditValue> = {
      ...(typeof args.provider === 'string' && { provider: auditString(args.provider) }),
      ...(typeof args.reason === 'string' && { reason: auditString(args.reason) }),
    };
    recordDispatcherControl({
      tool: suffix,
      actorId: callerId,
      targets: [auditString(targetId)],
      ...(Object.keys(refusedRequested).length > 0 && { requested: refusedRequested }),
      outcome: 'refused',
      code,
    });
    throw err;
  }
}
