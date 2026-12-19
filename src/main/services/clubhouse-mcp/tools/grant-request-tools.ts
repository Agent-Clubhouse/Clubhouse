/**
 * request_grant (#2970, part of #2921, extended in #5889): an agent asks for or
 * requests changes to its own Clubhouse permissions (never / off, ask first /
 * ask, always / allow), with its reason.
 *
 * Governed by two self permissions (`grant.request@self` and
 * `grant.self.write@self`):
 * - Either `off` -> refused (`no_grant`) and unlisted.
 * - Default (`grant.request = allow`, `grant.self.write = ask`) -> single
 *   Needs You approval request with exact `GrantChangeReview` (`before → after`).
 * - Both `allow` -> auto-applies immediately ONLY when all local-origin and
 *   hard-exclusion invariants pass, stamping `by: 'self'`, `person: false`,
 *   recording audit + lossless undo history, and notifying the user.
 */

import * as path from 'path';
import { evaluateGrant, GRANT_ACTIONS, GRANT_REFUSAL_MESSAGES, widerOrSame, type GrantAction, type GrantTarget } from '../../../../shared/agent-grants';
import { isQuestionStatus } from '../../../../shared/chat-agent-status';
import {
  GRANT_ACTION_LABELS, connectionReadScope, grantKey, grantTargetLabel,
  isExplicitDefaultGrantChoice, isFixedGrant, normalizeGrantChanges,
  type GrantChangeMode,
} from '../../../../shared/agent-grant-changes';
import {
  GRANT_MODE_LABELS, GRANT_REQUEST_REASON_MAX,
  type GrantChangeDirection, type GrantChangeReview, type GrantRequest,
} from '../../../../shared/grant-requests';
import { IPC } from '../../../../shared/ipc-channels';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { getDurableConfig } from '../../agent-config';
import * as agentGrantsService from '../../agent-grants-service';
import { getAgentGrantRevision } from '../../agent-grants-store';
import { agentRegistry } from '../../agent-registry';
import { currentRemoteCaller } from '../../annex-agent-calls';
import { listPending as listPendingCliPermissions } from '../../annex-permission-queue';
import type { PendingPermissionRequest } from '../../agent-runtime/chat-runtime';
import { isDispatcherAgentId, resolveDispatcherIdentity } from '../../dispatcher/dispatcher-service';
import { federationAncestryKnown, federationTurnInputs, hasFederationInputScope } from '../../dispatcher-federation-context';
import * as localCausalWork from '../../dispatcher-federation-local-work';
import { listGrantRequests, recordGrantRequest, type CallApprovalScope } from '../../grant-requests';
import { grantRequestPlaces } from '../../grant-request-places';
import { appLog } from '../../log-service';
import { grantRequestShown, type GrantRequestPlaces } from '../../mobile-grant-requests';
import * as projectStore from '../../project-store';
import { captureRemoteManagementAuthority } from '../../remote-management-authority';
import { hasDirectRemoteWireInput } from '../../remote-turn-provenance';
import { agentNameOf } from '../ask-first';
import { remoteAskOrigin } from '../ask-origin';
import { isTrackedDispatcherChat } from '../dispatcher-gate';
import { callerGrants, connectionReadEvidence } from '../grant-check';
import { isMcpCallerScribe } from '../mcp-call-gate';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { cachedComputers } from './remote-snapshots';

const text = (t: string, isError = false): McpToolResult => ({ content: [{ type: 'text', text: t }], ...(isError && { isError: true }) });

const MODE_RANK: Readonly<Record<GrantChangeMode, number>> = { off: 0, ask: 1, allow: 2 };
const GROUP_PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function optionalExport<T extends object, K extends keyof T>(mod: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(mod, key) ? mod[key] : undefined;
}

/** Main-only TOCTOU snapshot attached to `kind: 'grant'` Needs You requests. */
export interface GrantChangeApprovalSnapshot {
  readonly kind: 'grant_change';
  readonly action: GrantAction;
  readonly target: GrantTarget;
  readonly expectedBeforeMode: GrantChangeMode;
  readonly afterMode: GrantChangeMode;
  readonly expectedGrantRevision: string;
}

/** The targets an agent can name, as the tool takes them. Never accepts raw filesystem paths. */
export const REQUEST_GRANT_TARGETS = [
  'self', 'parent', 'my_helpers', 'created_by_me', 'connected', 'remote_dispatcher',
  'group_members', 'group_project', 'own_project', 'any_project', 'app', 'any', 'action',
] as const;
type RequestTarget = (typeof REQUEST_GRANT_TARGETS)[number];

const GROUP_PROJECT_ACTIONS: ReadonlySet<GrantAction> = new Set([
  'group_project.read', 'group_project.post', 'group_project.lead', 'group_project.admin', 'connection.manage',
]);

const GROUP_MEMBERS_ACTIONS: ReadonlySet<GrantAction> = new Set([
  'agent.read', 'agent.observe', 'agent.message', 'agent.wake', 'agent.sleep',
  'agent.reset', 'agent.restart', 'agent.display', 'agent.configure', 'agent.dispose',
  'agent.grant', 'connection.read', 'connection.manage',
]);

function targetOf(name: RequestTarget, actionId: unknown, groupProjectId: unknown): GrantTarget | string {
  switch (name) {
    case 'own_project': return { kind: 'project', project: 'own' };
    case 'any_project': return { kind: 'project', project: 'any' };
    case 'group_project':
      return typeof groupProjectId === 'string' && GROUP_PROJECT_ID_PATTERN.test(groupProjectId)
        ? { kind: 'group_project', id: groupProjectId }
        : 'target "group_project" needs group_project_id (1-128 letters, digits, _ or -).';
    case 'action':
      return typeof actionId === 'string' && actionId.trim() && actionId.trim().length <= 200
        ? { kind: 'action', id: actionId.trim() }
        : 'target "action" needs action_id: the Action\'s id.';
    default: return { kind: name };
  }
}

/** Whether any federated or direct cross-machine turn provenance is active (fails closed to remote/ask). */
function isTriggeredByRemote(agentId: string): boolean {
  if (hasFederationInputScope()) return true;
  if (!federationAncestryKnown(agentId)) return true;
  if (federationTurnInputs(agentId).length > 0) return true;
  if (hasDirectRemoteWireInput(agentId)) return true;
  try {
    const getLocalCallInputs = optionalExport(localCausalWork, 'localCallInputs');
    if (typeof getLocalCallInputs !== 'function' || getLocalCallInputs().length > 0) return true;
    const checkActiveLocalWork = optionalExport(localCausalWork, 'hasActiveLocalCausalInput');
    if (typeof checkActiveLocalWork !== 'function' || checkActiveLocalWork(agentId)) return true;
  } catch {
    // telemetry-exempt: unknown causal ancestry or unreadable local causal work fails closed to human approval
    return true;
  }
  return false;
}

export const PENDING_DETAIL_MAX = 500;

/** Safe read-only projection for a live CLI permission prompt (never command text, arguments, or prompt body). */
export type PendingCliApprovalRow = {
  kind: 'cli_permission';
  agentId: string;
  agentName: string;
  toolName?: string;
  createdAt: string;
};

interface ChatRuntimeWithPermissions {
  agentId: string;
  isRunning(): boolean;
  listPendingPermissions?: () => PendingPermissionRequest[];
}

interface KnownAgentVisibility {
  projectPath?: string;
  targetProjectPath?: string;
  controllerHelper?: true;
  name?: string;
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** Matches Needs you visibility for an agent's CLI permission prompt. */
function isCliAgentShown(places: GrantRequestPlaces, agentId: string, known: KnownAgentVisibility | undefined): boolean {
  if (places.dispatcher?.askingIds.includes(agentId)) return true;
  if (known?.controllerHelper === true) {
    if (known.targetProjectPath && places.projects.some((p) => samePath(p.path, known.targetProjectPath))) return true;
    return places.dispatcher !== null;
  }
  const projectPath = agentRegistry.get(agentId)?.projectPath ?? known?.targetProjectPath ?? known?.projectPath;
  if (!projectPath) return false;
  if (places.dispatcher?.paths.some((p) => samePath(p, projectPath))) return true;
  return places.projects.some((p) => samePath(p.path, projectPath));
}

async function resolveCliAgentName(
  places: GrantRequestPlaces,
  agentId: string,
  known: KnownAgentVisibility | undefined,
  peekName: ((id: string) => string | undefined) | undefined,
): Promise<string> {
  const cached = known?.name ?? peekName?.(agentId);
  if (typeof cached === 'string' && cached.trim().length > 0) return cached.trim();
  const projectPath = agentRegistry.get(agentId)?.projectPath ?? known?.targetProjectPath ?? known?.projectPath;
  const fromConfig = await agentNameOf(agentId, projectPath);
  if (fromConfig && fromConfig !== agentId) return fromConfig;
  if (places.dispatcher?.askingIds.includes(agentId)) return 'Dispatcher';
  return fromConfig || agentId;
}

function safeToolName(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

/**
 * Collect live local CLI permission prompts from chat runtimes and the terminal
 * permission queue, deduplicating mirrored chat prompts so each prompt appears
 * once, applying Needs you visibility, dropping expired/stopped prompts, and
 * emitting only safe read-only fields (never command text, tool arguments, or
 * prompt body).
 */
async function collectCliPermissionApprovals(
  places: GrantRequestPlaces,
  now: number,
): Promise<Array<{ createdAtMs: number; row: PendingCliApprovalRow }>> {
  let chatRuntimes: ChatRuntimeWithPermissions[] = [];
  let getRuntime: ((agentId: string) => { isRunning(): boolean } | undefined) | undefined;
  let hasChat: ((agentId: string) => boolean) | undefined;
  try {
    const runtimeMod = await import('../../agent-runtime');
    chatRuntimes = runtimeMod.listChatRuntimes() as ChatRuntimeWithPermissions[];
    getRuntime = runtimeMod.getAgentRuntime;
    hasChat = runtimeMod.hasChatRuntime;
  } catch {
    // telemetry-exempt: isolated tests without full agent-runtime dependencies fall back to queue/grant reads
  }

  let getKnownAgent: ((agentId: string) => KnownAgentVisibility | undefined) | undefined;
  let peekName: ((agentId: string) => string | undefined) | undefined;
  try {
    const sourcesMod = await import('../../app-event-sources');
    getKnownAgent = sourcesMod.knownAgent;
    peekName = sourcesMod.peekKnownAgentName;
  } catch {
    // telemetry-exempt: isolated tests with partial agent-config mocks fall back to agentRegistry and agentNameOf
  }

  const out: Array<{ createdAtMs: number; row: PendingCliApprovalRow }> = [];
  const seenChatRequests = new Set<string>();
  const chatAgentIds = new Set<string>();

  // 1. Live chat runtimes are authoritative for chat agents' CLI prompts.
  for (const runtime of chatRuntimes) {
    chatAgentIds.add(runtime.agentId);
    if (!runtime.isRunning() || typeof runtime.listPendingPermissions !== 'function') continue;
    const known = getKnownAgent?.(runtime.agentId);
    if (!isCliAgentShown(places, runtime.agentId, known)) continue;
    const pending = runtime.listPendingPermissions();
    if (pending.length === 0) continue;
    const agentName = await resolveCliAgentName(places, runtime.agentId, known, peekName);
    for (const req of pending) {
      if (!req.requestId) continue;
      if (isQuestionStatus({ state: 'needs_permission', toolName: req.toolName, message: '' })) continue;
      const dedupeKey = `${runtime.agentId}\0${req.requestId}`;
      if (seenChatRequests.has(dedupeKey)) continue;
      seenChatRequests.add(dedupeKey);
      const toolName = safeToolName(req.toolName);
      const createdAtMs = Number.isFinite(req.createdAt) ? req.createdAt : now;
      out.push({
        createdAtMs,
        row: {
          kind: 'cli_permission',
          agentId: runtime.agentId,
          agentName,
          ...(toolName !== undefined && { toolName }),
          createdAt: new Date(createdAtMs).toISOString(),
        },
      });
    }
  }

  // 2. Terminal permission queue (skip mirrored chat prompts and stopped/invisible agents).
  const seenQueueRequests = new Set<string>();
  for (const perm of listPendingCliPermissions()) {
    if (!perm.requestId || !perm.agentId) continue;
    if (Number.isFinite(perm.createdAt) && Number.isFinite(perm.timeoutMs) && perm.createdAt + perm.timeoutMs <= now) continue;
    if (perm.chatRequestId) continue;
    if (chatAgentIds.has(perm.agentId) || hasChat?.(perm.agentId)) continue;
    const queueKey = `${perm.agentId}\0${perm.requestId}`;
    if (seenQueueRequests.has(queueKey)) continue;
    seenQueueRequests.add(queueKey);
    if (isQuestionStatus({ state: 'needs_permission', toolName: perm.toolName, message: perm.message ?? '' })) continue;
    if (getRuntime) {
      const runtime = getRuntime(perm.agentId);
      if (!runtime || !runtime.isRunning()) continue;
    }
    const known = getKnownAgent?.(perm.agentId);
    if (!isCliAgentShown(places, perm.agentId, known)) continue;
    const agentName = await resolveCliAgentName(places, perm.agentId, known, peekName);
    const toolName = safeToolName(perm.toolName);
    const createdAtMs = Number.isFinite(perm.createdAt) ? perm.createdAt : now;
    out.push({
      createdAtMs,
      row: {
        kind: 'cli_permission',
        agentId: perm.agentId,
        agentName,
        ...(toolName !== undefined && { toolName }),
        createdAt: new Date(createdAtMs).toISOString(),
      },
    });
  }

  return out;
}

/** What Needs you shows, without arguments, reasons, caller context or reviews. Answering stays with a person. */
export function pendingApprovalRow(request: GrantRequest): Record<string, unknown> {
  return {
    requestId: request.requestId, kind: request.kind, agentName: request.agentName, where: request.where, actions: [...request.actions],
    ...(request.toolName !== undefined && { toolName: request.toolName }),
    ...(request.detail !== undefined && { detail: request.detail.length > PENDING_DETAIL_MAX ? `${request.detail.slice(0, PENDING_DETAIL_MAX)}…` : request.detail }),
    createdAt: request.createdAt, expiresAt: request.expiresAt,
  };
}

/** Each other computer's Needs you from its last snapshot (#4011): read only, labelled with the computer and its age. */
function otherComputersApprovals(now = Date.now()): Array<Record<string, unknown>> {
  return cachedComputers(now).map(({ machine, freshness, data }) => ({
    machine, ...freshness,
    approvals: data?.grantRequests === undefined ? null : data.grantRequests
      .filter((row) => Date.parse(row.expiresAt) > now)
      .map((row) => ({
        requestId: row.requestId, kind: row.kind, agentName: row.agent.name, where: row.where, actions: [...row.actions],
        ...(row.toolName && { toolName: row.toolName }),
        ...(row.detail && { detail: row.detail.length > PENDING_DETAIL_MAX ? `${row.detail.slice(0, PENDING_DETAIL_MAX)}…` : row.detail }),
        createdAt: row.requestedAt, expiresAt: row.expiresAt,
      })),
  }));
}

export function registerGrantRequestTools(): void {
  registerGlobalTool(
    'request_grant',
    {
      description:
        'Request a change to one of your own Clubhouse permissions (never / "off", ask first / "ask", or always / "allow"), with your reason. '
        + 'By default (Change own permissions = Ask first), it goes to the user\'s Needs you list with your reason and exact before → after change; nothing changes until they allow it, and Clubhouse messages you when they answer. '
        + 'If the user explicitly enabled Change own permissions = Allow, local requests apply immediately with audit history and one-click undo (meta-permissions, raising agent.dispose, and remote/federated turns still require or block approval). '
        + 'Ask only for what the task needs. You can\'t change permissions for other agents.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...GRANT_ACTIONS], description: 'The permission, as a refusal names it (for example settings.app.write).' },
          target: {
            type: 'string',
            enum: [...REQUEST_GRANT_TARGETS],
            description: 'Where: self, parent (your orchestrator), my_helpers, created_by_me (only for connection.bootstrap), connected (agents you are connected to), remote_dispatcher (another computer’s Dispatcher), group_members, group_project (with group_project_id), own_project, any_project, app, any, or action (with action_id).',
          },
          mode: {
            type: 'string',
            enum: ['off', 'ask', 'allow'],
            description: 'Desired mode: "off" (never), "ask" (ask first), or "allow" (always). Defaults to "allow".',
          },
          action_id: { type: 'string', description: 'With target "action": the Action\'s id.' },
          group_project_id: { type: 'string', description: 'With target "group_project": the group project\'s id.' },
          reason: { type: 'string', description: 'Why you need this change, in a sentence or two. The user sees this.' },
        },
        required: ['action', 'target', 'reason'],
      },
    },
    async (agentId, args) => {
      // Hard remote-caller / remote-management block: never accept request_grant from a remote origin.
      if (currentRemoteCaller() || remoteAskOrigin() || captureRemoteManagementAuthority()) {
        return text('Permission changes cannot be requested from a remote caller or remote management context.', true);
      }
      if (isMcpCallerScribe(agentId)) {
        return text('Scribes are observe-only and cannot request or change permissions.', true);
      }
      if (isTrackedDispatcherChat(agentId)) {
        return text('Dispatcher chat cannot request or change permissions.', true);
      }

      const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, GRANT_REQUEST_REASON_MAX) : '';
      if (!reason) return text('reason is required: say why you need it.', true);

      const rawMode = args.mode === undefined ? 'allow' : args.mode;
      if (rawMode !== 'off' && rawMode !== 'ask' && rawMode !== 'allow') {
        return text('mode must be "off" (never), "ask" (ask first), or "allow" (always).', true);
      }
      const afterMode: GrantChangeMode = rawMode;

      if (!REQUEST_GRANT_TARGETS.includes(args.target as RequestTarget)) {
        return text(`target must be one of ${REQUEST_GRANT_TARGETS.join(', ')}.`, true);
      }
      const target = targetOf(args.target as RequestTarget, args.action_id, args.group_project_id);
      if (typeof target === 'string') return text(target, true);

      const checked = normalizeGrantChanges({ changes: [{ action: args.action, target, mode: afterMode }] })?.changes[0];
      if (!checked) return text('Not a Clubhouse permission. action must be one of the listed actions.', true);

      const action = checked.action as GrantAction;
      if (target.kind === 'group_project' && !GROUP_PROJECT_ACTIONS.has(action)) {
        return text(`target "group_project" is not valid for ${action}.`, true);
      }
      if (target.kind === 'group_members' && !GROUP_MEMBERS_ACTIONS.has(action)) {
        return text(`target "group_members" is not valid for ${action}.`, true);
      }
      if (target.kind === 'created_by_me' && action !== 'connection.bootstrap') {
        return text('target "created_by_me" is only valid for connection.bootstrap.', true);
      }
      if (action === 'project.add' && target.kind === 'project' && target.project === 'own') {
        return text('project.add cannot target own_project. Use target="any_project" instead.', true);
      }
      if (isFixedGrant(checked)) return text('That permission is fixed and can\'t be changed.', true);
      if (action === 'agent.grant' && target.kind === 'self') {
        return text('You can\'t change agent.grant on yourself (fixed rule 1).', true);
      }
      if ((action === 'grant.self.write' || action === 'grant.request') && target.kind !== 'self') {
        return text(`${action} can only target "self".`, true);
      }

      // Defense-in-depth check on both governing self permissions.
      const grants = callerGrants(agentId);
      const selfCallTarget = { kind: 'agent' as const, agentId, relations: ['self' as const] };
      const caller = { kind: 'agent' as const, agentId };
      const reqDecision = evaluateGrant({ caller, action: 'grant.request', target: selfCallTarget }, grants);
      const selfWriteDecision = evaluateGrant({ caller, action: 'grant.self.write', target: selfCallTarget }, grants);
      if (reqDecision.outcome === 'refuse' || selfWriteDecision.outcome === 'refuse') {
        return text(GRANT_REFUSAL_MESSAGES.no_grant, true);
      }

      const regProjectPath = agentRegistry.get(agentId)?.projectPath;
      const resolved = regProjectPath ? resolveDispatcherIdentity(regProjectPath, agentId) : null;
      const projectPath = resolved?.projectPath;
      const canonicalAgentId = resolved?.agentId ?? agentId;
      const config = projectPath ? await getDurableConfig(projectPath, canonicalAgentId).catch((): null => null) : null;
      if (!projectPath || !config) {
        return text('Only agents with saved settings have Clubhouse permissions to change. Ask the user directly.', true);
      }
      if (config.scribe === true) {
        return text('Scribes are observe-only and cannot request or change permissions.', true);
      }

      const evidence = connectionReadEvidence(agentId);
      const isDispatcher = isDispatcherAgentId(canonicalAgentId) || evidence.dispatcher === true;
      if (!isDispatcher && (action === 'agent.create' || action === 'agent.dispose')) {
        // Starting and removing agents/helpers follow the orchestrator's approval setting, which only the user changes.
        return text('Starting and removing agents follow your approval setting, which only the user changes. Ask them in your reply.', true);
      }

      const key = grantKey(checked);
      const inspectRow = optionalExport(agentGrantsService, 'inspectAgentGrantRow');
      const inspected = typeof inspectRow === 'function'
        ? await inspectRow(projectPath, canonicalAgentId, checked)
        : undefined;
      const explicitConnReads = [...(evidence.saved?.template ?? []), ...(evidence.saved?.changes ?? [])]
        .filter((c) => c.action === 'connection.read');
      const hasExplicitConnRead = explicitConnReads.some((c) => grantKey(c) === key);
      const followsConnections = inspected
        ? inspected.followsConnections === true
        : (action === 'connection.read' && !hasExplicitConnRead);

      const beforeMode: GrantChangeMode = inspected
        ? inspected.mode
        : action === 'connection.read'
          ? connectionReadScope(evidence, checked.target)
          : (grants.find((g) => grantKey(g) === key)?.mode ?? 'off');

      // No meta-escalation: never raise grant.self.write or grant.request via request_grant.
      if ((action === 'grant.self.write' || action === 'grant.request') && MODE_RANK[afterMode] > MODE_RANK[beforeMode]) {
        return text('You can\'t raise grant.self.write or grant.request through request_grant. Only the user can raise self-permission controls on the Clubhouse permissions page.', true);
      }

      // Check wider covering rows (Allow locks this row; Ask adds a disclosure when setting to Off).
      let coveredByLabel: string | undefined;
      let widerAskLabel: string | undefined;
      if (inspected) {
        if (inspected.coveredBy) coveredByLabel = inspected.coveredByLabel ?? inspected.coveredBy;
        if (afterMode === 'off' && inspected.askedByLabel) widerAskLabel = inspected.askedByLabel;
      } else {
        const widerRows = action === 'connection.read'
          ? explicitConnReads.map((c) => ({ action: c.action, target: c.target, mode: c.mode }))
          : grants.filter((g) => g.action === action).map((g) => ({ action: g.action, target: g.target, mode: g.mode as GrantChangeMode }));
        const widerAllow = widerRows.find((other) => other.mode === 'allow'
          && grantKey(other) !== key
          && widerOrSame(other.target, checked.target)
          && !widerOrSame(checked.target, other.target));
        if (widerAllow) coveredByLabel = grantTargetLabel(widerAllow.target);
        const widerAsk = afterMode === 'off'
          ? widerRows.find((other) => other.mode === 'ask'
            && grantKey(other) !== key
            && widerOrSame(other.target, checked.target)
            && !widerOrSame(checked.target, other.target))
          : undefined;
        widerAskLabel = widerAsk ? grantTargetLabel(widerAsk.target) : undefined;
      }
      if (coveredByLabel) {
        return text(`A wider permission for ${action} (${coveredByLabel}) already allows this. Request a change on that wider scope instead.`, true);
      }

      // No-op check (preserving explicit connection.read pinning when mode is explicitly supplied, and explicit own-connection Ask pinning).
      const isConnectionReadPin = action === 'connection.read' && followsConnections && args.mode !== undefined;
      const isExplicitDefaultPin = isExplicitDefaultGrantChoice(checked)
        && !(evidence.saved?.changes ?? []).some((c) => grantKey(c) === key);
      if (beforeMode === afterMode && !isConnectionReadPin && !isExplicitDefaultPin) {
        if (afterMode === 'allow') {
          const remoteHint = action === 'agent.message' && checked.target.kind === 'connected'
            ? ' message_remote_dispatcher and send_file_to_remote_dispatcher need action="agent.message", target="remote_dispatcher"; connected does not cover that target.' : '';
          return text(`You already have ${action} on ${grantTargetLabel(checked.target)} (target="${args.target}").${remoteHint} If a call was still refused, request the exact action and target named in its refusal.`);
        }
        return text(`${action} on ${grantTargetLabel(checked.target)} is already set to ${GRANT_MODE_LABELS[afterMode]} (${afterMode}).`);
      }

      const direction: GrantChangeDirection = MODE_RANK[afterMode] > MODE_RANK[beforeMode]
        ? 'raise'
        : MODE_RANK[afterMode] < MODE_RANK[beforeMode]
          ? 'lower'
          : 'pin';
      const targetLabel = grantTargetLabel(checked.target);
      const agentName = await agentNameOf(canonicalAgentId, projectPath);
      const triggeredByRemote = isTriggeredByRemote(agentId) || (canonicalAgentId !== agentId && isTriggeredByRemote(canonicalAgentId));
      // Never silently auto-raise destructive agent disposal even when grant.self.write = allow.
      const destructiveDisposeRaise = action === 'agent.dispose' && direction === 'raise';
      const canAutoApply = reqDecision.outcome === 'allow'
        && selfWriteDecision.outcome === 'allow'
        && !triggeredByRemote
        && !destructiveDisposeRaise;

      if (canAutoApply) {
        try {
          const applied = await agentGrantsService.applySelfGrantChange(
            projectPath,
            canonicalAgentId,
            { action, target: checked.target, mode: afterMode },
            { reason, expectedBeforeMode: beforeMode, expectedGrantRevision: getAgentGrantRevision(canonicalAgentId) },
          );
          broadcastToAllWindows(IPC.APP.AGENT_ATTENTION, canonicalAgentId, {
            title: `${agentName} changed a Clubhouse permission`,
            message: `${GRANT_ACTION_LABELS[action]} on ${targetLabel}: ${GRANT_MODE_LABELS[applied.beforeMode]} → ${GRANT_MODE_LABELS[applied.afterMode]}. Review or undo in Clubhouse permissions.`,
          });
          appLog('core:mcp', 'info', 'Self permission change auto-applied', {
            meta: { agentId: canonicalAgentId, action, beforeMode: applied.beforeMode, afterMode: applied.afterMode, historyEntryId: applied.historyEntryId },
          });
          return text(
            `Changed ${GRANT_ACTION_LABELS[action]} (${action}) on ${targetLabel}: ${GRANT_MODE_LABELS[applied.beforeMode]} → ${GRANT_MODE_LABELS[applied.afterMode]}. `
            + 'The change is active now and was logged for the user with one-click undo.',
          );
        } catch (err) {
          // telemetry-exempt: refusal message is returned directly to the calling agent
          return text(err instanceof Error ? err.message : String(err), true);
        }
      }

      const grantChangeReview: GrantChangeReview = {
        action,
        actionLabel: GRANT_ACTION_LABELS[action],
        target: checked.target,
        targetLabel,
        beforeMode,
        afterMode,
        direction,
        ...(widerAskLabel && { widerAskLabel }),
        ...(triggeredByRemote && { triggeredByRemote: true as const }),
      };
      const expectedGrantRevision = getAgentGrantRevision(canonicalAgentId);
      const snapshot: GrantChangeApprovalSnapshot = {
        kind: 'grant_change',
        action,
        target: checked.target,
        expectedBeforeMode: beforeMode,
        afterMode,
        expectedGrantRevision,
      };
      const scope: CallApprovalScope = {
        context: `${key}:${beforeMode}->${afterMode}:${expectedGrantRevision}`,
        asks: [{ action, where: targetLabel }],
        snapshot,
      };

      const recorded = recordGrantRequest(`grant\0${canonicalAgentId}\0${key}`, {
        kind: 'grant',
        agentId: canonicalAgentId,
        agentName,
        projectPath,
        actions: [action],
        target: checked.target,
        where: targetLabel,
        reason,
        grantChangeReview,
      }, Date.now(), scope);
      if (recorded.ok === false) {
        return text(`You already have ${recorded.waiting} requests waiting for the user. Wait for an answer before asking again.`, true);
      }
      appLog('core:mcp', 'info', 'Permission request sent to the user', {
        meta: { agentId: canonicalAgentId, action, beforeMode, afterMode, triggeredByRemote, requestId: recorded.request.requestId, reused: recorded.reused },
      });
      return text(
        `Asked the user to change ${GRANT_ACTION_LABELS[action]} (${action}) on ${targetLabel} (${GRANT_MODE_LABELS[beforeMode]} → ${GRANT_MODE_LABELS[afterMode]})`
        + `${recorded.reused ? ' (you asked already)' : ''}. Nothing has changed yet. Clubhouse will message you when they answer.`,
      );
    },
    { grant: { actions: ['grant.request', 'grant.self.write'], target: 'self', askHandledByTool: true } },
  );
  registerGlobalTool(
    'list_pending_approvals',
    {
      description:
        'List the permission requests waiting for a person on this computer, oldest first: Clubhouse permission requests (kind "call" or "grant": request id, kind, agent, where, permissions, tool and its plain-words line, and when it expires) and live CLI permission prompts raised by local chat or terminal agents (kind "cli_permission": kind, agent id and name, tool name when known, and when it started waiting — never command text, tool arguments, or prompt body). '
        + 'Read-only: only a person answers them, in Needs you on any paired desktop or phone. '
        + 'Without machine, other_computers adds each other computer\'s Clubhouse permission requests from its last snapshot, with its age (other_computers does not include CLI prompts). '
        + 'With machine, that computer\'s Dispatcher lists its own, under its own permissions and approval (older computers may omit CLI prompts).',
      inputSchema: { type: 'object', properties: { machine: { type: 'string', description: 'Optional paired computer name or fingerprint from list_other_dispatchers. That computer\'s Dispatcher runs this read under its own permissions and approval; its own list is returned.' } } },
    },
    async () => {
      const now = Date.now();
      // Only the requests Needs you shows, by the same rule as devices.
      const places = grantRequestPlaces(await projectStore.list());
      const grantRows = listGrantRequests(now)
        .filter((request) => grantRequestShown(places, request))
        .map((request, index) => ({
          createdAtMs: Date.parse(request.createdAt) || 0,
          order: index,
          row: pendingApprovalRow(request),
        }));
      const cliRows = (await collectCliPermissionApprovals(places, now)).map((entry, index) => ({
        createdAtMs: entry.createdAtMs,
        order: grantRows.length + index,
        row: entry.row,
      }));
      const approvals = [...grantRows, ...cliRows]
        .sort((a, b) => (a.createdAtMs - b.createdAtMs) || (a.order - b.order))
        .map((entry) => entry.row);
      // Read for another computer's Dispatcher: only this computer's own requests (#4138).
      const others = currentRemoteCaller() ? [] : otherComputersApprovals(now);
      return text(JSON.stringify({
        approvals,
        ...(others.length > 0 && {
          other_computers: others,
          cli_prompts_note: 'CLI permission prompts (kind: "cli_permission") reflect this computer only; pass machine to query another computer directly.',
        }),
      }));
    },
    { group: 'dispatcher', grant: { actions: ['agent.read'], target: 'app' } },
  );
}
