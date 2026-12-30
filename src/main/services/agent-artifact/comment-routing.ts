import {
  AGENT_ARTIFACT_AGENT_WAITING,
  AGENT_ARTIFACT_COMMENT_CAPS as COMMENT_CAPS,
  type AgentArtifactCommentOptions,
  type AgentArtifactDeliveryOutcome,
  type AgentArtifactDeliveryStatus,
  type AgentArtifactMentionTarget,
} from '../../../shared/agent-artifact-types';
import { parseArtifactMentionsDetailed } from '../../../shared/agent-artifact-ordering';
import { parseAgentAddress } from '../../../shared/agent-address';
import { isDisposedAgent } from '../../../shared/agent-helpers';
import { DEFAULT_DISPATCHER_NAME } from '../../../shared/dispatcher-name';
import { isChatNonAdmissionError, type ContentBlock, type MessageReceipt, type RoutedMessagePart } from '../../../shared/chat';
import * as agentRuntime from '../agent-runtime';
import { discardStagedAttachment, resolveAttachments, stageAttachmentData } from '../agent-runtime/chat-attachments';
import { isAgentWaitingError, mayHaveLanded } from '../agent-runtime/terminal-input-guard';
import * as deliverRuntime from '../deliver-with-runtime';
import * as projectStore from '../project-store';
import type { prepareArtifactComment } from './comments';

const LOCAL_AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,256}$/;

export interface ResolvedCommentTarget {
  agentId: string;
  name: string;
  kind: 'agent' | 'dispatcher';
  remote?: boolean;
  refusalReason?: string;
}

export type ArtifactDeliveryStatus = AgentArtifactDeliveryStatus;
export type ArtifactDeliveryOutcome = AgentArtifactDeliveryOutcome;

export interface ResolvedCommentRouting {
  /** Unique delivery targets (deduplicated by agentId). Falls back to owner if no mentions/assign. */
  targets: ResolvedCommentTarget[];
  /** Valid local human-mentioned agentIds to persist on the comment/reply for bot thread authorization. */
  recordedMentions: string[];
  /** Duplicate normalized names found in text that were not explicitly disambiguated by an ID. */
  ambiguousNames: string[];
}

export interface CommentRoutingDeps {
  getRuntime: typeof agentRuntime.getAgentRuntime;
  deliverWithRuntime: typeof deliverRuntime.deliverWithRuntime;
  findDurableAgentConfig: typeof import('../clubhouse-mcp/tools/agent-lifecycle').findDurableAgentConfig;
  durableAgentIn: typeof import('../clubhouse-mcp/tools/agent-lifecycle').durableAgentIn;
  wakeWiredAgent: typeof import('../clubhouse-mcp/tools/agent-lifecycle').wakeWiredAgent;
  wakeDispatcher: typeof import('../clubhouse-mcp/tools/dispatcher-delivery').wakeDispatcher;
  isDispatcherEnabled: typeof import('../dispatcher/dispatcher-service').isDispatcherEnabled;
  isDispatcherAgentId: typeof import('../dispatcher/dispatcher-service').isDispatcherAgentId;
  isDispatcherChatAgentId: typeof import('../dispatcher/dispatcher-service').isDispatcherChatAgentId;
  isDispatcherIdentityAgentId: typeof import('../dispatcher/dispatcher-service').isDispatcherIdentityAgentId;
  getDispatcherChatPath: typeof import('../dispatcher/dispatcher-service').getDispatcherChatPath;
  getDispatcherChatAgentId: typeof import('../dispatcher/dispatcher-service').getDispatcherChatAgentId;
  getDispatcherAgentId: typeof import('../dispatcher/dispatcher-service').getDispatcherAgentId;
  dispatcherDisplayName: typeof import('../dispatcher/dispatcher-service').dispatcherDisplayName;
  listProjects: typeof projectStore.list;
  peekDurableConfigs: typeof import('../agent-config').peekDurableConfigs;
}

async function loadDispatcherModule() {
  return import('../dispatcher/dispatcher-service');
}

async function loadAgentConfigModule() {
  return import('../agent-config');
}

async function loadLifecycleModule() {
  return import('../clubhouse-mcp/tools/agent-lifecycle');
}

async function loadDispatcherDeliveryModule() {
  return import('../clubhouse-mcp/tools/dispatcher-delivery');
}

function isRemoteTargetId(agentId: string): boolean {
  if (agentId.includes('@')) return true;
  return !!parseAgentAddress(agentId).machine;
}

/** Lazy helper for reading the user's configured Dispatcher display name without eager dispatcher-service import. */
export async function getDispatcherDisplayName(deps: Partial<CommentRoutingDeps> = {}): Promise<string> {
  if (deps.dispatcherDisplayName) return deps.dispatcherDisplayName('chat');
  try {
    const dispatcher = await loadDispatcherModule();
    return dispatcher.dispatcherDisplayName('chat');
  } catch {
    // telemetry-exempt: fallback to default name when dispatcher module is unavailable.
    return DEFAULT_DISPATCHER_NAME;
  }
}

/** Enumerate local durable mention targets (Dispatcher chat/controller + local project durable agents). */
export async function listArtifactMentionTargets(deps: Partial<CommentRoutingDeps> = {}): Promise<AgentArtifactMentionTarget[]> {
  const getRuntime = deps.getRuntime ?? ((id: string) => agentRuntime.getAgentRuntime(id));
  const listProjects = deps.listProjects ?? (() => projectStore.list());
  const targets: AgentArtifactMentionTarget[] = [];
  const seen = new Set<string>();

  try {
    const dispatcher = (!deps.isDispatcherEnabled || !deps.getDispatcherChatAgentId || !deps.getDispatcherAgentId || !deps.dispatcherDisplayName)
      ? await loadDispatcherModule()
      : undefined;
    const enabled = (deps.isDispatcherEnabled ?? dispatcher!.isDispatcherEnabled)();
    if (enabled) {
      const dispatcherId = (deps.getDispatcherChatAgentId ?? dispatcher!.getDispatcherChatAgentId)()
        ?? (deps.getDispatcherAgentId ?? dispatcher!.getDispatcherAgentId)();
      if (dispatcherId && LOCAL_AGENT_ID_PATTERN.test(dispatcherId)) {
        seen.add(dispatcherId);
        targets.push({
          agentId: dispatcherId,
          name: (deps.dispatcherDisplayName ?? dispatcher!.dispatcherDisplayName)('chat'),
          kind: 'dispatcher',
          running: !!getRuntime(dispatcherId)?.isRunning(),
        });
      }
    }
  } catch {
    // telemetry-exempt: unavailable dispatcher state simply omits Dispatcher from mention targets.
  }

  try {
    const peekDurable = deps.peekDurableConfigs ?? (await loadAgentConfigModule()).peekDurableConfigs;
    const projects = await listProjects();
    for (const project of projects) {
      const durables = await peekDurable(project.path);
      for (const durable of durables) {
        if (!durable || isDisposedAgent(durable) || seen.has(durable.id) || !LOCAL_AGENT_ID_PATTERN.test(durable.id)) continue;
        const name = typeof durable.name === 'string' ? durable.name.trim() : '';
        if (!name) continue;
        seen.add(durable.id);
        targets.push({
          agentId: durable.id,
          name,
          kind: 'agent',
          projectId: project.id,
          projectName: project.displayName || project.name,
          running: !!getRuntime(durable.id)?.isRunning(),
        });
      }
    }
  } catch {
    // telemetry-exempt: return whatever local targets were safely enumerated.
  }

  return targets;
}

/** Resolve a bounded human-readable author name for an agent replying to a thread. */
export async function resolveAgentDisplayName(agentId: string, deps: Partial<CommentRoutingDeps> = {}): Promise<string> {
  try {
    const dispatcher = (!deps.isDispatcherIdentityAgentId || !deps.dispatcherDisplayName)
      ? await loadDispatcherModule()
      : undefined;
    if ((deps.isDispatcherIdentityAgentId ?? dispatcher!.isDispatcherIdentityAgentId)(agentId)) {
      return (deps.dispatcherDisplayName ?? dispatcher!.dispatcherDisplayName)('chat').slice(0, 256);
    }
  } catch {
    // telemetry-exempt: continue to durable project lookup.
  }
  try {
    const listProjects = deps.listProjects ?? (() => projectStore.list());
    const peekDurable = deps.peekDurableConfigs ?? (await loadAgentConfigModule()).peekDurableConfigs;
    const projects = await listProjects();
    for (const project of projects) {
      const durables = await peekDurable(project.path);
      const found = durables.find((item) => item.id === agentId);
      if (found?.name?.trim()) return found.name.trim().slice(0, 256);
    }
  } catch {
    // telemetry-exempt: fall back to agentId.
  }
  return agentId.slice(0, 256);
}

/**
 * Resolve comment/reply routing targets strictly from human-submitted text and explicit
 * human options (`mentions`, `assignToDispatcher`). NEVER accepts or inspects untrusted
 * artifact DOM fields (`anchor.selector`, `anchor.textQuote`).
 *
 * Duplicate normalized names across targets are NEVER guessed: `@Name` is reported as
 * ambiguous unless an explicit `options.mentions` ID (or `assignToDispatcher`) selects a
 * matching target, in which case only that explicitly selected target is routed.
 */
export function resolveCommentRouting(
  humanText: string,
  ownerAgentId: string,
  options: AgentArtifactCommentOptions | undefined,
  availableTargets: readonly AgentArtifactMentionTarget[],
  deps: Partial<CommentRoutingDeps> = {},
): ResolvedCommentRouting {
  const byId = new Map<string, AgentArtifactMentionTarget>();
  for (const target of availableTargets) {
    if (target?.agentId && !byId.has(target.agentId)) byId.set(target.agentId, target);
  }
  const isDispatcherId = (id: string) => byId.get(id)?.kind === 'dispatcher' || !!deps.isDispatcherIdentityAgentId?.(id);

  const parsed = parseArtifactMentionsDetailed(humanText, availableTargets);
  const explicitIds: string[] = [];
  const disambiguatedLowerNames = new Set<string>();
  if (options?.mentions) {
    for (const id of options.mentions) {
      if (typeof id === 'string' && id.trim()) {
        const trimmed = id.trim();
        explicitIds.push(trimmed);
        const target = byId.get(trimmed);
        if (target?.name?.trim()) disambiguatedLowerNames.add(target.name.trim().toLowerCase());
      }
    }
  }

  const dispatcherTarget = availableTargets.find((item) => item.kind === 'dispatcher');
  if (options?.assignToDispatcher && dispatcherTarget?.name?.trim()) {
    disambiguatedLowerNames.add(dispatcherTarget.name.trim().toLowerCase());
  }

  const targets: ResolvedCommentTarget[] = [];
  const recordedMentions: string[] = [];
  const unresolvedAmbiguousNames: string[] = [];
  const seen = new Set<string>();

  const pushMention = (agentId: string) => {
    if (seen.has(agentId)) return;
    seen.add(agentId);
    if (targets.length >= COMMENT_CAPS.mentionsPerMessage) {
      throw new Error('agent-artifact:comment-budget');
    }
    const known = byId.get(agentId);
    if (known?.remote || isRemoteTargetId(agentId)) {
      targets.push({
        agentId,
        name: known?.name ?? agentId,
        kind: known?.kind ?? 'agent',
        remote: true,
        refusalReason: 'remote_target_refused',
      });
      return;
    }
    if (!LOCAL_AGENT_ID_PATTERN.test(agentId)) {
      targets.push({
        agentId,
        name: known?.name ?? agentId,
        kind: known?.kind ?? 'agent',
        refusalReason: 'invalid_target_refused',
      });
      return;
    }
    targets.push({
      agentId,
      name: known?.name ?? agentId,
      kind: known?.kind ?? (isDispatcherId(agentId) ? 'dispatcher' : 'agent'),
    });
    recordedMentions.push(agentId);
  };

  for (const id of parsed.agentIds) {
    pushMention(id);
  }
  for (const id of explicitIds) {
    pushMention(id);
  }
  for (const ambiguousName of parsed.ambiguousNames) {
    const lower = ambiguousName.toLowerCase();
    if (disambiguatedLowerNames.has(lower)) continue;
    const key = `ambiguous:${lower}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (targets.length >= COMMENT_CAPS.mentionsPerMessage) {
      throw new Error('agent-artifact:comment-budget');
    }
    unresolvedAmbiguousNames.push(ambiguousName);
    targets.push({
      agentId: key,
      name: ambiguousName,
      kind: 'agent',
      refusalReason: 'ambiguous_mention',
    });
  }

  if (options?.assignToDispatcher) {
    const dispatcherId = dispatcherTarget?.agentId
      ?? (deps.isDispatcherEnabled?.() ? (deps.getDispatcherChatAgentId?.() ?? deps.getDispatcherAgentId?.()) : null);
    if (dispatcherId) {
      pushMention(dispatcherId);
    } else if (!seen.has('dispatcher')) {
      seen.add('dispatcher');
      targets.push({
        agentId: 'dispatcher',
        name: deps.dispatcherDisplayName?.('chat') ?? DEFAULT_DISPATCHER_NAME,
        kind: 'dispatcher',
        refusalReason: 'dispatcher_disabled',
      });
    }
  }

  if (targets.length > 0) {
    return { targets, recordedMentions, ambiguousNames: unresolvedAmbiguousNames };
  }

  // Default behavior: route to the artifact's owning agent without recording explicit collaborator mentions.
  const owner = byId.get(ownerAgentId);
  return {
    targets: [{
      agentId: ownerAgentId,
      name: owner?.name ?? ownerAgentId,
      kind: owner?.kind ?? (isDispatcherId(ownerAgentId) ? 'dispatcher' : 'agent'),
      ...(owner?.remote || isRemoteTargetId(ownerAgentId) ? { remote: true, refusalReason: 'remote_target_refused' } : {}),
    }],
    recordedMentions: [],
    ambiguousNames: [],
  };
}

/** True when at least one resolved target is a local non-refused agent eligible for delivery. */
export function hasDeliverableTarget(routing: ResolvedCommentRouting): boolean {
  return routing.targets.some((target) => !target.remote && !target.refusalReason && !isRemoteTargetId(target.agentId));
}

function parseWakeToolResult(result: { isError?: boolean; content: Array<{ type: string; text?: string }> }): { ok: boolean; woke: boolean; waiting?: boolean; reason?: string } {
  const text = result.content[0]?.type === 'text' ? result.content[0].text ?? '' : '';
  if (result.isError) {
    if (text.includes(AGENT_ARTIFACT_AGENT_WAITING) || text.toLowerCase().includes('waiting for an answer')) {
      return { ok: false, woke: false, waiting: true, reason: AGENT_ARTIFACT_AGENT_WAITING };
    }
    return { ok: false, woke: false, reason: 'wake_refused' };
  }
  try {
    const parsed = JSON.parse(text) as { status?: unknown; messageDelivered?: unknown };
    if ((parsed.status === 'running' || parsed.status === 'already_running') && parsed.messageDelivered === true) {
      return { ok: true, woke: parsed.status === 'running' };
    }
    return { ok: false, woke: false, reason: typeof parsed.status === 'string' ? parsed.status : 'wake_failed' };
  } catch {
    // telemetry-exempt: unreadable wake JSON is reported as a bounded refusal outcome.
    return { ok: false, woke: false, reason: 'wake_unreadable' };
  }
}

export interface ArtifactCommentDeliveryRequest {
  payload: string;
  comment?: Pick<ReturnType<typeof prepareArtifactComment>, 'display' | 'textOnlyPayload' | 'imageOmission'> & { picture?: Buffer };
  targets: readonly ResolvedCommentTarget[];
  beforeInput?: () => void;
  /** What became of the message each target was handed, now or later. A handoff alone is not receipt. */
  onReceipt?: (agentId: string, receipt: MessageReceipt) => void;
  deps?: Partial<CommentRoutingDeps>;
}

function commentDisplay(comment: ArtifactCommentDeliveryRequest['comment'], withPicture: boolean): RoutedMessagePart[] | undefined {
  if (!comment) return undefined;
  const { text, artifactComment } = comment.display;
  return [{ text, artifactComment: { ...artifactComment, ...(!withPicture && { imageOmission: comment.imageOmission }) } }];
}

export interface ArtifactCommentDeliveryResult {
  deliveredCount: number;
  unconfirmedCount: number;
  outcomes: ArtifactDeliveryOutcome[];
  /** Preserved original error when a single target failed directly (e.g., terminal waiting or stopping). */
  firstError?: unknown;
}

/**
 * Deliver an untrusted-framed artifact comment/reply to one or more resolved targets.
 * - Ambiguous mentions fail closed with `status: 'ambiguous'`.
 * - Remote targets always fail closed (`status: 'refused'`).
 * - Awake targets receive via `deliverWithRuntime` respecting `isAgentWaitingError`.
 * - Sleeping local durable targets wake ONLY via the guarded durable wake paths
 *   (`wakeWiredAgent` / `wakeDispatcher` / `findDurableAgentConfig`), preserving all
 *   existing access, execution-policy, waiting, and approval gates.
 */
export async function deliverArtifactComment(request: ArtifactCommentDeliveryRequest): Promise<ArtifactCommentDeliveryResult> {
  const deps = request.deps ?? {};
  const getRuntime = deps.getRuntime ?? ((id: string) => agentRuntime.getAgentRuntime(id));
  const deliver = deps.deliverWithRuntime ?? ((...args: Parameters<typeof deliverRuntime.deliverWithRuntime>) => deliverRuntime.deliverWithRuntime(...args));
  const outcomes: ArtifactDeliveryOutcome[] = [];
  let deliveredCount = 0;
  let unconfirmedCount = 0;
  let firstError: unknown;
  const textOnlyPayload = request.comment?.textOnlyPayload ?? request.payload;
  const textOnlyDisplay = commentDisplay(request.comment, false);

  for (const target of request.targets) {
    if (target.refusalReason === 'ambiguous_mention') {
      outcomes.push({
        agentId: target.agentId,
        name: target.name,
        status: 'ambiguous',
        reason: 'ambiguous_mention',
      });
      continue;
    }
    if (target.remote || target.refusalReason || isRemoteTargetId(target.agentId)) {
      outcomes.push({
        agentId: target.agentId,
        name: target.name,
        status: 'refused',
        reason: target.refusalReason ?? 'remote_target_refused',
      });
      continue;
    }

    const runtime = getRuntime(target.agentId);
    if (runtime?.isRunning()) {
      // The person confirmed a message, not an answer: a terminal agent takes it as text Clubhouse types.
      const source = runtime.kind === 'pty' ? 'system' : 'user';
      let stagedId: string | undefined;
      let deliveryStarted = false;
      let mayHaveIt = false;
      const onReceipt = request.onReceipt && ((receipt: MessageReceipt) => {
        mayHaveIt = receipt === 'unconfirmed';
        request.onReceipt!(target.agentId, receipt);
      });
      try {
        let content: string | ContentBlock[] = textOnlyPayload;
        let routed = textOnlyDisplay;
        const picture = request.comment?.picture;
        const caps = runtime.kind === 'chat' ? runtime.getCapabilities?.() : undefined;
        if (picture && caps?.images === true) {
          const staged = await stageAttachmentData(target.agentId, picture, 'Comment spot.png', request.beforeInput);
          stagedId = staged.id;
          const [attachment] = await resolveAttachments(target.agentId, [stagedId], caps);
          if (attachment?.type !== 'image' || attachment.mimeType !== 'image/png') throw new Error('agent-artifact:capture');
          request.beforeInput?.();
          content = [{ type: 'text', text: request.payload }, attachment];
          routed = commentDisplay(request.comment, true);
        }
        deliveryStarted = true;
        await deliver(
          runtime,
          content,
          {
            asleep: 'refuse',
            busy: 'send',
            options: { source, ...(routed && { routed }), ...(onReceipt && { onReceipt }) },
            ...(request.beforeInput ? { beforeInput: request.beforeInput } : {}),
          },
          () => new Error('agent-artifact:unavailable'),
        );
        deliveredCount++;
        outcomes.push({ agentId: target.agentId, name: target.name, status: 'delivered' });
      } catch (error) {
        // telemetry-exempt: delivery error is preserved in firstError and bounded outcome.
        const landed = mayHaveIt || mayHaveLanded(error);
        if (stagedId && (!deliveryStarted || !landed)) {
          await discardStagedAttachment(target.agentId, stagedId).catch(() => {}); // telemetry-exempt: staged file TTL handles cleanup failure.
        }
        if (landed) {
          unconfirmedCount++;
          outcomes.push({ agentId: target.agentId, name: target.name, status: 'unconfirmed', reason: 'delivery_unconfirmed' });
        } else if (isAgentWaitingError(error)) {
          const waitingError = new Error(AGENT_ARTIFACT_AGENT_WAITING);
          if (firstError === undefined) firstError = waitingError;
          outcomes.push({ agentId: target.agentId, name: target.name, status: 'waiting', reason: AGENT_ARTIFACT_AGENT_WAITING });
        } else {
          if (firstError === undefined) firstError = error;
          outcomes.push({ agentId: target.agentId, name: target.name, status: 'unavailable', reason: 'delivery_failed' });
        }
      }
      continue;
    }

    // Sleeping target: enforce staleness fence before any guarded wake attempt.
    if (request.beforeInput) {
      try {
        request.beforeInput();
      } catch (error) {
        // telemetry-exempt: stale confirmation fence is preserved in firstError and outcome.
        if (firstError === undefined) firstError = error;
        outcomes.push({ agentId: target.agentId, name: target.name, status: 'refused', reason: 'stale' });
        continue;
      }
    }

    // A wake can still fail while recording or announcing input it already sent.
    // Only a successful input gate creates this doubt, never the earlier launch checks.
    let inputAdmitted = false;
    const uncertainWake = () => {
      unconfirmedCount++;
      outcomes.push({ agentId: target.agentId, name: target.name, status: 'unconfirmed', reason: 'delivery_unconfirmed' });
    };
    const recordWakeOutcome = (parsed: ReturnType<typeof parseWakeToolResult>) => {
      if (parsed.ok) {
        deliveredCount++;
        // A terminal, or an agent someone else woke first, can't say what became of this message.
        if (request.onReceipt && !(parsed.woke && getRuntime(target.agentId)?.followMission?.(textOnlyPayload, receipt => request.onReceipt!(target.agentId, receipt)))) {
          request.onReceipt(target.agentId, 'unconfirmed');
        }
        outcomes.push({ agentId: target.agentId, name: target.name, status: parsed.woke ? 'woken_and_delivered' : 'delivered' });
      } else if (inputAdmitted) {
        uncertainWake();
      } else if (parsed.waiting) {
        if (firstError === undefined) firstError = new Error(AGENT_ARTIFACT_AGENT_WAITING);
        outcomes.push({ agentId: target.agentId, name: target.name, status: 'waiting', reason: AGENT_ARTIFACT_AGENT_WAITING });
      } else {
        outcomes.push({ agentId: target.agentId, name: target.name, status: parsed.reason === 'wake_refused' ? 'refused' : 'unavailable', reason: parsed.reason });
      }
    };

    try {
      const needsDispatcher = target.kind === 'dispatcher' || deps.isDispatcherIdentityAgentId?.(target.agentId);
      const dispatcher = (needsDispatcher && (!deps.isDispatcherEnabled || !deps.isDispatcherChatAgentId || !deps.isDispatcherIdentityAgentId || !deps.getDispatcherChatPath))
        ? await loadDispatcherModule()
        : undefined;
      const isDispatcherIdentity = deps.isDispatcherIdentityAgentId ?? dispatcher?.isDispatcherIdentityAgentId;
      const isDispatcherEnabled = deps.isDispatcherEnabled ?? dispatcher?.isDispatcherEnabled;
      const isDispatcherChat = deps.isDispatcherChatAgentId ?? dispatcher?.isDispatcherChatAgentId;
      const getDispatcherChatPath = deps.getDispatcherChatPath ?? dispatcher?.getDispatcherChatPath;

      const targetIsDispatcher = target.kind === 'dispatcher' || !!isDispatcherIdentity?.(target.agentId);
      const admission: NonNullable<Parameters<CommentRoutingDeps['wakeWiredAgent']>[0]['admission']> = (_location, context) => {
        if (targetIsDispatcher && isDispatcherEnabled && !isDispatcherEnabled()) return false;
        if (request.beforeInput) {
          try { request.beforeInput(); } catch {
            // telemetry-exempt: admission predicate returns false when stale.
            return false;
          }
        }
        if (context?.stage === 'input') inputAdmitted = true;
        return true;
      };

      if (targetIsDispatcher) {
        if (isDispatcherEnabled && !isDispatcherEnabled()) {
          outcomes.push({ agentId: target.agentId, name: target.name, status: 'refused', reason: 'dispatcher_disabled' });
          continue;
        }
        if (isDispatcherChat?.(target.agentId)) {
          const lifecycle = (!deps.durableAgentIn || !deps.wakeWiredAgent) ? await loadLifecycleModule() : undefined;
          const durableIn = deps.durableAgentIn ?? lifecycle!.durableAgentIn;
          const wakeWired = deps.wakeWiredAgent ?? lifecycle!.wakeWiredAgent;
          const located = await durableIn(getDispatcherChatPath!(), target.agentId);
          if (!located) {
            outcomes.push({ agentId: target.agentId, name: target.name, status: 'refused', reason: 'durable_agent_unavailable' });
            continue;
          }
          const wakeResult = await wakeWired({
            callerId: target.agentId,
            targetId: target.agentId,
            targetName: target.name,
            mission: textOnlyPayload,
            ...(textOnlyDisplay && { missionRouted: textOnlyDisplay }),
            locate: async () => located,
            admission,
          });
          recordWakeOutcome(parseWakeToolResult(wakeResult));
        } else {
          const wakeDisp = deps.wakeDispatcher ?? (await loadDispatcherDeliveryModule()).wakeDispatcher;
          const wakeResult = await wakeDisp({
            callerId: target.agentId,
            targetId: target.agentId,
            targetName: target.name,
            mission: textOnlyPayload,
            ...(textOnlyDisplay && { missionRouted: textOnlyDisplay }),
            admission,
          });
          recordWakeOutcome(parseWakeToolResult(wakeResult));
        }
        continue;
      }

      const lifecycle = (!deps.findDurableAgentConfig || !deps.wakeWiredAgent) ? await loadLifecycleModule() : undefined;
      const findDurable = deps.findDurableAgentConfig ?? lifecycle!.findDurableAgentConfig;
      const wakeWired = deps.wakeWiredAgent ?? lifecycle!.wakeWiredAgent;
      const located = await findDurable(target.agentId);
      if (!located || isDisposedAgent(located.agentConfig)) {
        outcomes.push({ agentId: target.agentId, name: target.name, status: 'refused', reason: 'durable_agent_unavailable' });
        continue;
      }
      const wakeResult = await wakeWired({
        callerId: target.agentId,
        targetId: target.agentId,
        targetName: target.name,
        mission: textOnlyPayload,
        ...(textOnlyDisplay && { missionRouted: textOnlyDisplay }),
        locate: async () => located,
        admission,
      });
      recordWakeOutcome(parseWakeToolResult(wakeResult));
    } catch (error) {
      // telemetry-exempt: guarded wake failure is captured in bounded outcome without leaking host paths.
      if (mayHaveLanded(error) || (inputAdmitted && !isChatNonAdmissionError(error) && !isAgentWaitingError(error))) {
        uncertainWake();
      } else if (isAgentWaitingError(error)) {
        const waitingError = new Error(AGENT_ARTIFACT_AGENT_WAITING);
        if (firstError === undefined) firstError = waitingError;
        outcomes.push({ agentId: target.agentId, name: target.name, status: 'waiting', reason: AGENT_ARTIFACT_AGENT_WAITING });
      } else {
        if (firstError === undefined) firstError = error;
        outcomes.push({ agentId: target.agentId, name: target.name, status: 'refused', reason: 'wake_failed' });
      }
    }
  }

  return { deliveredCount, unconfirmedCount, outcomes, ...(firstError !== undefined ? { firstError } : {}) };
}
