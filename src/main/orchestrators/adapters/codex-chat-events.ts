// Maps `codex app-server` v2 traffic onto the Clubhouse chat event contract
// (src/shared/chat). This is the translation half of the Codex chat driver:
// the client in codex-app-server-client.ts feeds it typed notifications and
// server requests, and it returns ChatEventDrafts for the chat runtime to
// stamp and publish. It holds only the state the translation needs (streamed
// plan text, open permission requests and their native decisions).

import { randomUUID } from 'node:crypto';
import * as path from 'path';
import type {
  ChatErrorCode,
  ChatEventDraft,
  ChatImage,
  ChatMcpServer,
  ChatMcpServerStatus,
  ChatQuestionAnswers,
  ChatSessionState,
  ContentBlock,
  PermissionOption,
  ToolCallContent,
  ToolCallStatus,
  TokenUsage,
  ToolKind,
  TurnStopReason,
  UsageLimit,
} from '../../../shared/chat/events';
import { COMPACTION_STARTED } from '../../../shared/chat/events';
import { safeMcpErrorLine } from '../../services/mcp-error-text';
import { isInjectedClubhouseBridge } from '../../services/clubhouse-mcp/injection';
import {
  commandApprovalDecisions,
  FILE_CHANGE_APPROVAL_DECISIONS,
  type CodexErrorInfo,
  type CodexServerRequestResult,
  type CodexUnrecognizedMessage,
  type CommandExecutionApprovalDecision,
  type FileChangeApprovalDecision,
  type RateLimitSnapshot,
  type RequestId,
  type ServerNotification,
  type ServerRequest,
  type ThreadItem,
  type ThreadStatus,
  type TurnError,
  type TokenUsageBreakdown,
  type TurnStatus,
  type UserInput,
} from './codex-protocol';

type Item<T extends ThreadItem['type']> = Extract<ThreadItem, { type: T }>;

/** The JSON-RPC answer to send back to Codex for a resolved permission. */
export type CodexPermissionReply =
  | {
      id: RequestId;
      method: 'item/commandExecution/requestApproval';
      result: CodexServerRequestResult<'item/commandExecution/requestApproval'>;
    }
  | {
      id: RequestId;
      method: 'item/fileChange/requestApproval';
      result: CodexServerRequestResult<'item/fileChange/requestApproval'>;
    }
  | {
      id: RequestId;
      method: 'item/permissions/requestApproval';
      result: CodexServerRequestResult<'item/permissions/requestApproval'>;
    };

type PermissionOutcome = 'allow' | 'deny' | 'cancelled';

export interface CodexQuestionReply {
  id: RequestId;
  method: 'item/tool/requestUserInput';
  result: CodexServerRequestResult<'item/tool/requestUserInput'>;
}

/** An open permission request: the native reply and outcome behind each option id. */
type OpenPermission = Map<string, { reply: CodexPermissionReply; outcome: PermissionOutcome }>;

function decisionOutcome(decision: CommandExecutionApprovalDecision | FileChangeApprovalDecision): PermissionOutcome {
  return decision === 'decline' ? 'deny' : decision === 'cancel' ? 'cancelled' : 'allow';
}

/** The text shown in place of an answer Codex says to hide or block (#3905). */
const WITHHELD_MESSAGE = 'Codex withheld this message.';

/** What a moderated answer asked for, for logs: never its text. */
export interface CodexModerationInfo {
  mode: string;
  kind?: string;
  textLength: number;
}

/** Whether a moderation display says the answer's text must not be shown. */
function withholds(mode: unknown): boolean {
  return mode === 'hide' || mode === 'block';
}

/**
 * The item a turn/moderationMetadata notice marks as withheld, if any. Its
 * `metadata` is untyped JSON: `{ final_answer_moderation: { item_id, display } }`.
 */
function markedWithheld(metadata: unknown): { itemId: string; mode: string; kind?: string } | undefined {
  const marker = (metadata as {
    final_answer_moderation?: { item_id?: unknown; display?: { mode?: unknown; reason?: { kind?: unknown }; replacement?: { kind?: unknown } } };
  } | null)?.final_answer_moderation;
  const mode = marker?.display?.mode;
  if (typeof marker?.item_id !== 'string' || !withholds(mode)) return undefined;
  const kind = mode === 'block' ? marker.display?.reason?.kind : marker.display?.replacement?.kind;
  return { itemId: marker.item_id, mode: mode as string, ...(typeof kind === 'string' && { kind }) };
}

export class CodexChatEventMapper {
  /**
   * @param onUnhandled told once per name about a notification or item type with no chat mapping,
   *   so schema drift after a Codex bump is visible in debug logs rather than silent.
   * @param onModerated told about each completed answer Codex gave a moderation display.
   * @param requestTag in every chat request id, so a later run of the same thread never repeats one.
   */
  constructor(
    private readonly onUnhandled?: (kind: 'notification' | 'item', name: string) => void,
    private readonly onModerated?: (info: CodexModerationInfo) => void,
    private readonly requestTag: string = randomUUID(),
  ) {}
  /** The chat's id for a Codex request. Replies to Codex carry its own `request.id`. */
  private requestCounter = 0;
  private readonly nativeRequests = new Map<RequestId, string>();
  private chatRequestId(id: RequestId): string {
    const requestId = `codex-${this.requestTag}-${++this.requestCounter}`;
    this.nativeRequests.set(id, requestId);
    return requestId;
  }
  private forgetRequest(requestId: string): void {
    for (const [native, chat] of this.nativeRequests) if (chat === requestId) this.nativeRequests.delete(native);
  }
  /** Commentary in progress: Codex never moderates it, so its deltas stream. */
  private readonly streamingItems = new Set<string>();
  /**
   * Text held back from answers that may still be moderated, by item id.
   * Codex (0.174.0) attaches moderation only when an item completes, after
   * every delta, so a delta sent earlier could not be taken back (#3905).
   */
  private readonly heldAnswers = new Map<string, { turnId: string; text: string }>();
  /**
   * Items a turn/moderationMetadata notice marked as withheld, with what the
   * marker said (for logs). Reading a marker never clears it; a turn's markers
   * are dropped when that turn completes.
   */
  private readonly withheldItems = new Map<string, { turnId: string; mode: string; kind?: string }>();
  private readonly unhandledSeen = new Set<string>();
  private unhandled(kind: 'notification' | 'item', name: string): void {
    const key = `${kind}:${name}`;
    if (this.unhandledSeen.has(key)) return;
    this.unhandledSeen.add(key);
    this.onUnhandled?.(kind, name);
  }

  private readonly planText = new Map<string, string>();
  private readonly openPermissions = new Map<string, OpenPermission>();
  private readonly openQuestions = new Map<string, RequestId>();
  /** Turns whose terminal error already went out via an `error` notification. */
  private readonly erroredTurns = new Set<string>();
  /** Each thread's cumulative token usage, as of its last update (subagent threads report their own). */
  private readonly lastTotals = new Map<string, TokenUsageBreakdown>();
  /** Per running turn: the thread total before it, and the latest total during it. */
  private readonly turnTokens = new Map<string, { before: TokenUsageBreakdown; latest: TokenUsageBreakdown }>();
  /** Threads a subagent tool call named: their token totals are their own, not the main thread's. */
  private readonly subagentThreads = new Set<string>();
  /** Each MCP server's startup state as Codex last reported it, for Details (#2896). */
  private readonly mcpServers = new Map<string, ChatMcpServer>();

  /** Translate one notification. Known methods with no chat meaning map to nothing. */
  mapNotification(notification: ServerNotification): ChatEventDraft[] {
    switch (notification.method) {
      case 'thread/status/changed': {
        const state = sessionState(notification.params.status);
        return state ? [{ type: 'session_state', data: { state } }] : [];
      }
      case 'turn/started':
        return [{ type: 'turn_started', data: { trigger: 'prompt', nativeTurnId: notification.params.turn.id } }];
      case 'turn/completed': {
        const { turn } = notification.params;
        const events: ChatEventDraft[] = this.releaseHeld(turn.id);
        for (const [itemId, marker] of this.withheldItems) if (marker.turnId === turn.id) this.withheldItems.delete(itemId);
        // Codex usually reports a terminal failure twice: an `error` with
        // willRetry false, then this turn/completed carrying the same error.
        const alreadyReported = this.erroredTurns.delete(turn.id);
        if (turn.status === 'failed' && turn.error && !alreadyReported) {
          events.push({ type: 'error', data: { ...errorData(turn.error), fatal: false } });
        }
        const usage = this.takeTurnUsage(turn.id);
        events.push({
          type: 'turn_ended',
          data: {
            stopReason: stopReason(turn.status, turn.error),
            ...(turn.durationMs != null && { durationMs: turn.durationMs }),
            ...(usage && { usage }),
          },
        });
        return events;
      }
      case 'item/started':
        return this.mapItemStarted(notification.params.item);
      case 'item/completed':
        return this.mapItemCompleted(notification.params.item);
      case 'item/agentMessage/delta': {
        const { turnId, itemId, delta } = notification.params;
        if (this.streamingItems.has(itemId)) return [{ type: 'agent_message_chunk', data: { messageId: itemId, text: delta } }];
        this.heldAnswers.set(itemId, { turnId, text: (this.heldAnswers.get(itemId)?.text ?? '') + delta });
        return [];
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const { itemId, delta } = notification.params;
        return [{ type: 'agent_thought_chunk', data: { messageId: itemId, text: delta } }];
      }
      case 'item/plan/delta': {
        const { itemId, delta } = notification.params;
        const markdown = (this.planText.get(itemId) ?? '') + delta;
        this.planText.set(itemId, markdown);
        return [{ type: 'plan_document', data: { planId: itemId, markdown, status: 'streaming' } }];
      }
      case 'item/commandExecution/outputDelta': {
        const { itemId, delta } = notification.params;
        return [{
          type: 'tool_call_update',
          data: { toolCallId: itemId, content: [{ type: 'terminal', output: delta }], contentMode: 'append' },
        }];
      }
      case 'item/fileChange/patchUpdated': {
        const { itemId, changes } = notification.params;
        return [{
          type: 'tool_call_update',
          data: { toolCallId: itemId, content: diffContent(changes), contentMode: 'replace' },
        }];
      }
      case 'turn/plan/updated': {
        const { plan } = notification.params;
        return [{
          type: 'plan',
          data: {
            entries: plan.map((step) => ({
              content: step.step,
              status: step.status === 'inProgress' ? 'in_progress' : step.status,
            })),
          },
        }];
      }
      case 'thread/tokenUsage/updated': {
        const { tokenUsage, turnId, threadId } = notification.params;
        const { total, last, modelContextWindow } = tokenUsage;
        this.noteTurnTokens(threadId, turnId, total, last);
        return [{
          type: 'usage',
          data: {
            scope: 'session',
            // A thread's cumulative total, by thread id, so a subagent's never reads as the session's.
            // No `coverage`: the pinned protocol types (generated ThreadTokenUsage) don't say whether
            // one thread's total excludes the threads it spawned, so none is claimed.
            threadId,
            ...(this.subagentThreads.has(threadId) && { subagentId: threadId }),
            tokens: {
              input: total.inputTokens,
              cachedInput: total.cachedInputTokens,
              cacheWrite: total.cacheWriteInputTokens,
              output: total.outputTokens,
              reasoning: total.reasoningOutputTokens,
              total: total.totalTokens,
            },
            ...(modelContextWindow != null && { context: { used: last.totalTokens, size: modelContextWindow } }),
          },
        }];
      }
      case 'account/rateLimits/updated': {
        const limits = rateLimitWindows(notification.params.rateLimits);
        const reached = notification.params.rateLimits.rateLimitReachedType;
        return limits.length > 0 || reached != null
          ? [{ type: 'usage', data: { scope: 'session', limits, ...(reached != null && { planLimitReached: true as const }) } }]
          : [];
      }
      case 'error': {
        const { error, willRetry, turnId } = notification.params;
        if (!willRetry) this.erroredTurns.add(turnId);
        return [{ type: 'error', data: { ...errorData(error), fatal: false, willRetry } }];
      }
      case 'turn/moderationMetadata': {
        const marked = markedWithheld(notification.params.metadata);
        if (marked) this.withheldItems.set(marked.itemId, { turnId: notification.params.turnId, mode: marked.mode, ...(marked.kind && { kind: marked.kind }) });
        return [];
      }
      case 'model/rerouted':
        return [{ type: 'model_changed', data: { modelId: notification.params.toModel } }];
      case 'warning':
        return [{ type: 'notice', data: { level: 'warn', code: 'codex_warning', message: notification.params.message } }];
      case 'deprecationNotice':
      case 'configWarning': {
        const { summary, details } = notification.params;
        const code = notification.method === 'configWarning' ? 'codex_config_warning' : 'codex_deprecation';
        return [{ type: 'notice', data: { level: 'warn', code, message: details ? `${summary}: ${details}` : summary } }];
      }
      case 'serverRequest/resolved': {
        const requestId = this.nativeRequests.get(notification.params.requestId);
        if (!requestId) return [];
        this.nativeRequests.delete(notification.params.requestId);
        if (this.openPermissions.delete(requestId)) {
          return [{ type: 'permission_resolved', data: { requestId, decision: 'cancelled', by: 'agent' } }];
        }
        if (this.openQuestions.delete(requestId)) {
          return [{ type: 'question_resolved', data: { requestId, answers: {}, cancelled: true } }];
        }
        return [];
      }
      case 'mcpServer/startupStatus/updated': {
        const { name, status, error } = notification.params;
        // Details lists every server Codex reported, with why one failed (D95).
        const line = status === 'failed' ? safeMcpErrorLine(error) : undefined;
        const before = JSON.stringify([...this.mcpServers.values()]);
        this.mcpServers.set(name, { name, status: CODEX_MCP_STATUS[status] ?? 'unknown', ...(line && { error: line }) });
        const servers = [...this.mcpServers.values()];
        const listed: ChatEventDraft[] = JSON.stringify(servers) === before ? [] : [{ type: 'session_info', data: { mcpServers: servers } }];
        if (status !== 'failed') return listed;
        return [...listed, {
          type: 'notice',
          // The same redacted first line Details shows: the notice reaches the chat and its transcript.
          data: { level: 'warn', code: 'mcp_server_failed', message: `MCP server ${name} failed to start${line ? `: ${line}` : ''}` },
        }];
      }
      case 'thread/name/updated': {
        const { threadName } = notification.params;
        return threadName ? [{ type: 'session_info', data: { title: threadName } }] : [];
      }
      default:
        this.unhandled('notification', notification.method);
        return [];
    }
  }

  /**
   * Translate a server request into a permission request or a question.
   * Returns null for requests the chat contract can't express yet; the driver
   * must answer those itself so the turn isn't left blocked.
   */
  mapServerRequest(request: ServerRequest): ChatEventDraft[] | null {
    // One outstanding native id has one handler; a duplicate must not replace it.
    if (this.nativeRequests.has(request.id)) return [];
    switch (request.method) {
      case 'item/commandExecution/requestApproval': {
        const { params } = request;
        const open: OpenPermission = new Map();
        let networkIndex = 0;
        const options = commandApprovalDecisions(params).map((decision) => {
          const isNetwork = typeof decision === 'object' && 'applyNetworkPolicyAmendment' in decision;
          const option = commandOption(decision, isNetwork ? networkIndex++ : 0);
          open.set(option.optionId, {
            reply: { id: request.id, method: request.method, result: { decision } },
            outcome: decisionOutcome(decision),
          });
          return option;
        });
        const requestId = this.chatRequestId(request.id);
        this.openPermissions.set(requestId, open);
        return [{
          type: 'permission_request',
          data: {
            requestId,
            title: params.networkApprovalContext
              ? `Allow ${params.networkApprovalContext.protocol} network access to ${params.networkApprovalContext.host}`
              : params.command ? `Run ${params.command}` : 'Run a command',
            ...(params.reason && { description: params.reason }),
            toolCallId: params.itemId,
            toolName: 'commandExecution',
            // Keep the complete provider scope visible on desktop and Annex.
            // This does not opt in to experimental permissions or invent an escalation.
            rawInput: params,
            options,
          },
        }];
      }
      case 'item/fileChange/requestApproval': {
        const { params } = request;
        const open: OpenPermission = new Map();
        const options = FILE_CHANGE_APPROVAL_DECISIONS.map((decision) => {
          open.set(decision, {
            reply: { id: request.id, method: request.method, result: { decision } },
            outcome: decisionOutcome(decision),
          });
          return fileChangeOption(decision);
        });
        const requestId = this.chatRequestId(request.id);
        this.openPermissions.set(requestId, open);
        return [{
          type: 'permission_request',
          data: {
            requestId,
            title: 'Apply file changes',
            ...(params.reason && { description: params.reason }),
            toolCallId: params.itemId,
            toolName: 'fileChange',
            ...(params.grantRoot && { rawInput: { grantRoot: params.grantRoot } }),
            options,
          },
        }];
      }
      case 'item/permissions/requestApproval': {
        const { params } = request;
        const requestId = this.chatRequestId(request.id);
        const { network, fileSystem } = params.permissions;
        const granted = {
          ...(network && { network }),
          ...(fileSystem && { fileSystem }),
        };
        const reply = (result: CodexServerRequestResult<'item/permissions/requestApproval'>): CodexPermissionReply =>
          ({ id: request.id, method: request.method, result });
        this.openPermissions.set(requestId, new Map([
          ['grantForTurn', { reply: reply({ permissions: granted, scope: 'turn' }), outcome: 'allow' }],
          ['grantForSession', { reply: reply({ permissions: granted, scope: 'session' }), outcome: 'allow' }],
          // Granting nothing is how a client declines.
          ['decline', { reply: reply({ permissions: {}, scope: 'turn' }), outcome: 'deny' }],
        ]));
        const asks = [
          ...(network?.enabled ? ['network access'] : []),
          ...(fileSystem?.write?.length ? [`write access to ${fileSystem.write.join(', ')}`] : []),
          ...(fileSystem?.read?.length ? [`read access to ${fileSystem.read.join(', ')}`] : []),
          ...(fileSystem?.entries?.length ? ['additional filesystem access'] : []),
        ];
        return [{
          type: 'permission_request',
          data: {
            requestId,
            title: asks.length > 0 ? `Allow ${asks.join(' and ')}` : 'Grant additional permissions',
            ...(params.reason && { description: params.reason }),
            toolCallId: params.itemId,
            toolName: 'permissions',
            rawInput: { ...params.permissions, cwd: params.cwd, environmentId: params.environmentId },
            options: [
              { optionId: 'grantForTurn', kind: 'allow_once', label: 'Allow for this turn' },
              { optionId: 'grantForSession', kind: 'allow_session', label: 'Allow for this session' },
              { optionId: 'decline', kind: 'reject_once', label: 'Deny' },
            ],
          },
        }];
      }
      case 'item/tool/requestUserInput': {
        const { params } = request;
        const requestId = this.chatRequestId(request.id);
        this.openQuestions.set(requestId, request.id);
        return [{
          type: 'question',
          data: {
            requestId,
            toolCallId: params.itemId,
            questions: params.questions.map((q) => ({
              id: q.id,
              prompt: q.question,
              ...(q.header && { header: q.header }),
              // Codex answers by label, so the label doubles as the option id.
              ...(q.options && {
                options: q.options.map((o) => ({ id: o.label, label: o.label, ...(o.description && { description: o.description }) })),
              }),
              allowFreeText: q.isOther || !q.options || q.options.length === 0,
            })),
          },
        }];
      }
      default:
        return null;
    }
  }

  /**
   * Answer an open question. Returns the reply to send to Codex and the
   * question_resolved event, or undefined when the request isn't open.
   */
  resolveQuestion(
    requestId: string,
    answers: ChatQuestionAnswers,
  ): { reply: CodexQuestionReply; event: ChatEventDraft } | undefined {
    const id = this.openQuestions.get(requestId);
    if (id === undefined) return undefined;
    this.openQuestions.delete(requestId);
    this.forgetRequest(requestId);
    const result: CodexQuestionReply['result'] = { answers: {} };
    for (const [questionId, answer] of Object.entries(answers)) {
      result.answers[questionId] = { answers: Array.isArray(answer) ? answer : [answer] };
    }
    return {
      reply: { id, method: 'item/tool/requestUserInput', result },
      event: { type: 'question_resolved', data: { requestId, answers } },
    };
  }

  /**
   * Resolve an open permission with one of its option ids. Returns the reply
   * to send to Codex and the permission_resolved event, or undefined when the
   * request or option is unknown (already resolved, or a bad option id).
   */
  resolvePermission(
    requestId: string,
    optionId: string,
    by: Extract<ChatEventDraft, { type: 'permission_resolved' }>['data']['by'] = 'user',
  ): { reply: CodexPermissionReply; event: ChatEventDraft } | undefined {
    const option = this.openPermissions.get(requestId)?.get(optionId);
    if (!option) return undefined;
    this.openPermissions.delete(requestId);
    this.forgetRequest(requestId);
    return {
      reply: option.reply,
      event: { type: 'permission_resolved', data: { requestId, optionId, decision: option.outcome, by } },
    };
  }

  /**
   * Resolve every open permission and question as cancelled by the agent, for
   * when the process is gone and nothing can answer them any more.
   */
  cancelOpenRequests(): ChatEventDraft[] {
    const events: ChatEventDraft[] = [
      ...[...this.openPermissions.keys()].map((requestId): ChatEventDraft =>
        ({ type: 'permission_resolved', data: { requestId, decision: 'cancelled', by: 'agent' } })),
      ...[...this.openQuestions.keys()].map((requestId): ChatEventDraft =>
        ({ type: 'question_resolved', data: { requestId, answers: {}, cancelled: true } })),
    ];
    this.nativeRequests.clear();
    this.openPermissions.clear();
    this.openQuestions.clear();
    return events;
  }

  /** A message the vendored schema doesn't know, as the protocol-drift event. */
  mapUnrecognized(message: CodexUnrecognizedMessage): ChatEventDraft[] {
    if (message.kind === 'other') {
      return [{ type: 'protocol_unknown', data: { driver: 'codex_app_server', kind: 'field', name: '(message without id or method)' } }];
    }
    return [{ type: 'protocol_unknown', data: { driver: 'codex_app_server', kind: message.kind, name: message.method } }];
  }

  /**
   * Track a turn's tokens. Codex reports the thread's running total (and the
   * last model request's share) after each request; a turn's own usage is
   * how far the total moved during it. Differencing totals, rather than
   * summing `last`, can't double-count a repeated update. A turn's first
   * update falls back to total - last for what came before, when this
   * mapper hasn't seen an earlier total (a resumed thread).
   */
  private noteTurnTokens(threadId: string, turnId: string, total: TokenUsageBreakdown, last: TokenUsageBreakdown): void {
    const entry = this.turnTokens.get(turnId);
    if (entry) entry.latest = total;
    else this.turnTokens.set(turnId, { before: this.lastTotals.get(threadId) ?? subtractTokens(total, last), latest: total });
    this.lastTotals.set(threadId, total);
  }

  /**
   * The finished turn's tokens, for its turn_ended; undefined if Codex reported none.
   * A figure whose running total went down during the turn (a reset or a
   * compaction) is left out rather than shown as zero.
   */
  private takeTurnUsage(turnId: string): TokenUsage | undefined {
    const entry = this.turnTokens.get(turnId);
    if (!entry) return undefined;
    this.turnTokens.delete(turnId);
    const { latest: l, before: b } = entry;
    const delta = (x: number, y: number): number | undefined => (x >= y ? x - y : undefined);
    const usage: TokenUsage = {
      input: delta(l.inputTokens, b.inputTokens),
      cachedInput: delta(l.cachedInputTokens, b.cachedInputTokens),
      cacheWrite: delta(l.cacheWriteInputTokens, b.cacheWriteInputTokens),
      output: delta(l.outputTokens, b.outputTokens),
      reasoning: delta(l.reasoningOutputTokens, b.reasoningOutputTokens),
      total: delta(l.totalTokens, b.totalTokens),
    };
    for (const key of Object.keys(usage) as Array<keyof TokenUsage>) if (usage[key] === undefined) delete usage[key];
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  /** A turn that ended with answers never completed: what was held, unless marked withheld. */
  private releaseHeld(turnId: string): ChatEventDraft[] {
    const events: ChatEventDraft[] = [];
    for (const [itemId, held] of this.heldAnswers) {
      if (held.turnId !== turnId) continue;
      this.heldAnswers.delete(itemId);
      const marker = this.withheldItems.get(itemId);
      // Held text never had a display, so a marker is the only reason to log it.
      if (marker) this.onModerated?.({ mode: marker.mode, ...(marker.kind && { kind: marker.kind }), textLength: held.text.length });
      events.push({ type: 'agent_message', data: { messageId: itemId, text: marker ? WITHHELD_MESSAGE : held.text } });
    }
    return events;
  }

  /** A finished answer, as Codex's moderation says to present it (#3905). */
  private mapAgentMessage(item: Item<'agentMessage'>): ChatEventDraft[] {
    this.streamingItems.delete(item.id);
    this.heldAnswers.delete(item.id);
    const marker = this.withheldItems.get(item.id);
    this.withheldItems.delete(item.id);
    const marked = marker !== undefined;
    const display = item.moderation?.display;
    if (display) {
      const kind = display.mode === 'block' ? display.reason?.kind
        : display.mode === 'hide' ? display.replacement?.kind
          : display.annotation?.kind;
      this.onModerated?.({ mode: display.mode, ...(kind && { kind }), textLength: item.text.length });
    } else if (marker) {
      // Withheld only because turn/moderationMetadata said so.
      this.onModerated?.({ mode: marker.mode, ...(marker.kind && { kind: marker.kind }), textLength: item.text.length });
    } else if (item.moderation?.moderated === true) {
      this.onModerated?.({ mode: 'none', kind: 'no_display', textLength: item.text.length });
    }
    const message: ChatEventDraft = { type: 'agent_message', data: { messageId: item.id, text: marked || withholds(display?.mode) ? WITHHELD_MESSAGE : item.text } };
    if (display?.mode !== 'show' || display.annotation?.kind !== 'wellbeingHelpline') return [message];
    // Codex sends no wording for the annotation, only what it is about.
    const about = display.annotation.subject === 'prompt' ? 'about your message' : 'to this answer';
    return [message, { type: 'notice', data: { level: 'info', code: 'codex_wellbeing_note', message: `Codex added a wellbeing helpline note ${about}.` } }];
  }

  private mapItemStarted(item: ThreadItem): ChatEventDraft[] {
    switch (item.type) {
      case 'agentMessage':
        if (item.phase === 'commentary' && !withholds(item.moderation?.display?.mode)) this.streamingItems.add(item.id);
        return [];
      case 'commandExecution':
        return [{ type: 'tool_call', data: commandToolCall(item, 'in_progress') }];
      case 'fileChange':
        return [{ type: 'tool_call', data: fileChangeToolCall(item, 'in_progress') }];
      case 'mcpToolCall':
        return [{
          type: 'tool_call',
          data: {
            toolCallId: item.id,
            kind: 'other',
            title: `${item.server}: ${item.tool}`,
            status: 'in_progress',
            toolName: `mcp__${item.server}__${item.tool}`,
            rawInput: item.arguments,
          },
        }];
      case 'dynamicToolCall':
        return [{
          type: 'tool_call',
          data: {
            toolCallId: item.id,
            kind: 'other',
            title: item.tool,
            status: 'in_progress',
            toolName: item.namespace ? `${item.namespace}.${item.tool}` : item.tool,
            rawInput: item.arguments,
          },
        }];
      case 'webSearch':
        return [{
          type: 'tool_call',
          data: { toolCallId: item.id, kind: 'fetch', title: item.query ? `Search: ${item.query}` : 'Web search', status: 'in_progress', toolName: 'webSearch' },
        }];
      case 'imageView':
        return [{
          type: 'tool_call',
          data: {
            toolCallId: item.id, kind: 'read', title: `View ${item.path}`, status: 'completed', toolName: 'imageView', locations: [{ path: item.path }],
            // Main reads it only if it's inside the agent's folders (ChatMediaPolicy).
            media: [{ type: 'image', mimeType: 'image/*', sourcePath: item.path }],
          },
        }];
      case 'imageGeneration':
        return [{
          type: 'tool_call',
          data: { toolCallId: item.id, kind: 'other', title: 'Generating image', status: 'in_progress', toolName: 'imageGeneration', mediaOnly: true },
        }];
      case 'collabAgentToolCall':
        for (const threadId of item.receiverThreadIds) this.subagentThreads.add(threadId);
        return item.receiverThreadIds.map((threadId) => ({
          type: 'subagent' as const,
          data: { subagentId: threadId, name: item.tool, status: 'running' as const, parentToolCallId: item.id, nativeSessionId: threadId },
        }));
      // Auto compaction, or /compact (thread/compact/start). It can run for a
      // minute or more, so say so now; item/completed settles it.
      case 'contextCompaction':
        return [{ type: 'notice', data: { level: 'info', code: COMPACTION_STARTED, message: 'Compacting context…' } }];
      default:
        this.unhandled('item', item.type);
        return [];
    }
  }

  private mapItemCompleted(item: ThreadItem): ChatEventDraft[] {
    switch (item.type) {
      // User messages are recorded by the chat runtime when it sends them, so
      // Codex's echo of the user's input is not re-emitted here.
      case 'userMessage':
        return [];
      case 'agentMessage':
        return this.mapAgentMessage(item);
      case 'reasoning': {
        const text = (item.summary.length > 0 ? item.summary : item.content).join('\n\n');
        return text ? [{ type: 'agent_thought', data: { messageId: item.id, text } }] : [];
      }
      case 'plan':
        this.planText.delete(item.id);
        return [{ type: 'plan_document', data: { planId: item.id, markdown: item.text, status: 'ready' } }];
      case 'commandExecution': {
        const call = commandToolCall(item, commandStatus(item.status));
        return [{
          type: 'tool_call_update',
          data: {
            toolCallId: item.id,
            status: call.status,
            content: call.content,
            contentMode: 'replace',
            ...(item.durationMs != null && { durationMs: item.durationMs }),
          },
        }];
      }
      case 'fileChange':
        return [{
          type: 'tool_call_update',
          data: { toolCallId: item.id, status: commandStatus(item.status), content: diffContent(item.changes), contentMode: 'replace' },
        }];
      case 'mcpToolCall': {
        const media = mcpImages(item.result?.content);
        return [{
          type: 'tool_call_update',
          data: {
            toolCallId: item.id,
            status: item.status === 'failed' ? 'failed' : 'completed',
            ...(media.length && { media }),
            ...(item.result && { rawOutput: item.result }),
            ...(item.error && { error: item.error.message }),
            ...(item.durationMs != null && { durationMs: item.durationMs }),
          },
        }];
      }
      case 'dynamicToolCall': {
        const media = (item.contentItems ?? []).flatMap((c): ChatImage[] => (c.type === 'inputImage' ? [imageFromUrl(c.imageUrl)] : []));
        return [{
          type: 'tool_call_update',
          data: {
            toolCallId: item.id,
            status: item.status === 'failed' || item.success === false ? 'failed' : 'completed',
            ...(media.length && { media }),
            ...(item.contentItems && { rawOutput: item.contentItems }),
            ...(item.durationMs != null && { durationMs: item.durationMs }),
          },
        }];
      }
      case 'webSearch':
        return [{ type: 'tool_call_update', data: { toolCallId: item.id, status: 'completed' } }];
      case 'imageGeneration': {
        // `result` is the image as base64. Since 0.166 the item may carry `fileId`
        // instead, and then `savedPath` (Codex's own copy) is the only local source.
        const bytes = 'result' in item ? item.result : '';
        const media: ChatImage | undefined = bytes
          ? { type: 'image', mimeType: 'image/png', data: bytes }
          : item.savedPath
            ? { type: 'image', mimeType: 'image/png', sourcePath: item.savedPath }
            : 'fileId' in item && item.fileId
              ? { type: 'image', mimeType: 'image/png', unavailable: true }
              : undefined;
        const failed = !!item.failure || !media;
        return [{
          type: 'tool_call_update',
          data: {
            toolCallId: item.id,
            status: failed ? 'failed' : 'completed',
            title: item.revisedPrompt || 'Generated image',
            ...(!failed && { media: [media] }),
            ...(item.failure && { error: imageFailureText(item.failure) }),
          },
        }];
      }
      case 'collabAgentToolCall': {
        const status = item.status === 'failed' ? 'failed' : item.status === 'interrupted' ? 'cancelled' : item.status === 'completed' ? 'completed' : 'running';
        for (const threadId of item.receiverThreadIds) this.subagentThreads.add(threadId);
        return item.receiverThreadIds.map((threadId) => ({
          type: 'subagent' as const,
          data: { subagentId: threadId, name: item.tool, status, parentToolCallId: item.id, nativeSessionId: threadId },
        }));
      }
      case 'contextCompaction':
        return [{ type: 'notice', data: { level: 'info', code: 'context_compacted', message: 'Context compacted' } }];
      // Review mode (/review → review/start): the entered item names what is
      // being reviewed; the exited item carries the review itself.
      case 'enteredReviewMode':
        return [{ type: 'notice', data: { level: 'info', code: 'review_started', message: `Reviewing ${item.review}` } }];
      case 'exitedReviewMode':
        return item.review ? [{ type: 'agent_message', data: { messageId: item.id, text: item.review } }] : [];
      default:
        this.unhandled('item', item.type);
        return [];
    }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Images in an MCP tool result: image content, and embedded resources holding an image. */
function mcpImages(content: unknown): ChatImage[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((c): ChatImage[] => {
    if (!c || typeof c !== 'object') return [];
    const block = c as { type?: unknown; data?: unknown; mimeType?: unknown; resource?: { mimeType?: unknown; blob?: unknown } };
    if (block.type === 'image' && typeof block.data === 'string') {
      return [{ type: 'image', mimeType: typeof block.mimeType === 'string' ? block.mimeType : 'image/png', data: block.data }];
    }
    const res = block.type === 'resource' ? block.resource : undefined;
    if (res && typeof res.blob === 'string' && typeof res.mimeType === 'string' && res.mimeType.startsWith('image/')) {
      return [{ type: 'image', mimeType: res.mimeType, data: res.blob }];
    }
    return [];
  });
}

/** A dynamic tool's image: a data: URL is bytes, anything else a remote link. */
function imageFromUrl(url: string): ChatImage {
  return url.startsWith('data:') ? { type: 'image', mimeType: 'image/*', data: url } : { type: 'image', mimeType: 'image/*', uri: url };
}

function imageFailureText(failure: { type: string }): string {
  return failure.type === 'usageLimitExceeded' ? 'Image generation hit a usage limit' : 'Image generation failed';
}

/** a - b per field, never below zero. */
function subtractTokens(a: TokenUsageBreakdown, b: TokenUsageBreakdown): TokenUsageBreakdown {
  const sub = (x: number, y: number) => Math.max(0, x - y);
  return {
    totalTokens: sub(a.totalTokens, b.totalTokens),
    inputTokens: sub(a.inputTokens, b.inputTokens),
    cachedInputTokens: sub(a.cachedInputTokens, b.cachedInputTokens),
    cacheWriteInputTokens: sub(a.cacheWriteInputTokens, b.cacheWriteInputTokens),
    outputTokens: sub(a.outputTokens, b.outputTokens),
    reasoningOutputTokens: sub(a.reasoningOutputTokens, b.reasoningOutputTokens),
  };
}

function sessionState(status: ThreadStatus): ChatSessionState | undefined {
  switch (status.type) {
    case 'idle':
      return 'idle';
    case 'systemError':
      return 'error';
    case 'active':
      if (status.activeFlags.includes('waitingOnApproval')) return 'waiting_permission';
      if (status.activeFlags.includes('waitingOnUserInput')) return 'waiting_input';
      return 'running';
    default:
      return undefined;
  }
}

function stopReason(status: TurnStatus, error: TurnError | null): TurnStopReason {
  switch (status) {
    case 'completed':
      return 'end_turn';
    case 'interrupted':
      return 'cancelled';
    default: {
      const native = codexErrorName(error?.codexErrorInfo ?? null);
      if (native === 'contextWindowExceeded') return 'max_tokens';
      if (native === 'cyberPolicy' || native === 'bioPolicy' || native === 'misalignmentPolicyViolation') return 'refusal';
      return 'error';
    }
  }
}

/** `codexErrorInfo` is a string or a single-key object; this is its name. */
export function codexErrorName(info: CodexErrorInfo | null): string | undefined {
  if (info == null) return undefined;
  return typeof info === 'string' ? info : Object.keys(info)[0];
}

/** Codex error kinds on the contract's closed ChatErrorCode set. */
export function codexErrorCode(info: CodexErrorInfo | null): ChatErrorCode {
  switch (codexErrorName(info)) {
    case 'contextWindowExceeded':
      return 'context_overflow';
    case 'usageLimitExceeded':
    case 'rateLimitExceeded':
    case 'sessionBudgetExceeded':
      return 'rate_limited';
    case 'unauthorized':
      return 'auth_required';
    // A spend cap on the API key, project or organization (0.172): billing, not a login.
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
      return 'account_issue';
    case 'cyberPolicy':
    case 'bioPolicy':
    case 'misalignmentPolicyViolation':
      return 'refusal';
    // A configured inference hook (the user's or their organization's) declined the request (0.172).
    case 'inferenceHookDenied':
      return 'hook_denied';
    case 'badRequest':
    case 'activeTurnNotSteerable':
      return 'protocol_error';
    case 'sandboxError':
      return 'tool_failed';
    case 'modelNotFound':
      return 'model_not_found';
    // A connection failure says what the service answered, if anything.
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts':
      return connectionErrorCode(info);
    // The service, not the thread: an outage or overload.
    case 'internalServerError':
    case 'serverOverloaded':
    case 'flexUnavailable':
    case 'policyCapacityUnavailable':
      return 'service_unavailable';
    default:
      return 'unknown';
  }
}

/**
 * A connection failure by the status it got: none (no network, a dropped
 * stream) or a 5xx is the service; a 429 is a rate limit; another 4xx is
 * something about the request, which may be the session's.
 */
function connectionErrorCode(info: CodexErrorInfo | null): ChatErrorCode {
  const detail = info && typeof info === 'object' ? Object.values(info)[0] : undefined;
  const status = detail && typeof detail === 'object' ? (detail as { httpStatusCode?: unknown }).httpStatusCode : undefined;
  if (typeof status !== 'number' || status >= 500) return 'service_unavailable';
  if (status === 429) return 'rate_limited';
  return 'unknown';
}

function errorData(error: TurnError): { code: ChatErrorCode; message: string } {
  const code = codexErrorCode(error.codexErrorInfo);
  const detail = error.additionalDetails ? `${error.message} (${error.additionalDetails})` : error.message;
  // Codex's own text names the hook; say what kind of refusal it is in front of it.
  return { code, message: code === 'hook_denied' ? `A configured Codex inference hook declined this request: ${detail}` : detail };
}

function rateLimitWindows(snapshot: RateLimitSnapshot): UsageLimit[] {
  const windows: UsageLimit[] = [];
  for (const window of [snapshot.primary, snapshot.secondary]) {
    if (!window) continue;
    windows.push({
      window: windowName(window.windowDurationMins),
      utilization: Math.min(1, Math.max(0, window.usedPercent / 100)),
      // Codex reports Unix seconds; the contract uses epoch milliseconds.
      ...(window.resetsAt != null && { resetsAt: window.resetsAt * 1000 }),
    });
  }
  return windows;
}

function windowName(minutes: number | null): string {
  if (minutes == null) return 'window';
  if (minutes === 10_080) return 'week';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function commandKind(item: Item<'commandExecution'>): ToolKind {
  const actions = item.commandActions;
  if (actions.length > 0 && actions.every((a) => a.type === 'read')) return 'read';
  if (actions.length > 0 && actions.every((a) => a.type === 'search' || a.type === 'listFiles')) return 'search';
  return 'execute';
}

function commandStatus(status: Item<'commandExecution'>['status']): ToolCallStatus {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'declined':
      return 'cancelled';
    default:
      return 'in_progress';
  }
}

function commandToolCall(item: Item<'commandExecution'>, status: ToolCallStatus) {
  const terminal: ToolCallContent = {
    type: 'terminal',
    command: item.command,
    cwd: item.cwd,
    output: item.aggregatedOutput ?? '',
    ...(item.exitCode != null && { exitCode: item.exitCode }),
  };
  return {
    toolCallId: item.id,
    kind: commandKind(item),
    title: item.command,
    status,
    toolName: 'commandExecution',
    rawInput: { command: item.command, cwd: item.cwd },
    content: [terminal],
  };
}

/**
 * Codex's `diff` depends on the change's kind: a unified diff for an update,
 * but the whole file's content for an add or a delete. Content goes in as
 * newText or oldText, so the card counts its lines and shows the file as
 * created or deleted (a unified-diff parser finds no +/- lines in it).
 */
function diffContent(changes: Item<'fileChange'>['changes']): ToolCallContent[] {
  return changes.map((change): ToolCallContent => {
    if (change.kind.type === 'add') return { type: 'diff', path: change.path, newText: change.diff };
    if (change.kind.type === 'delete') return { type: 'diff', path: change.path, oldText: change.diff };
    return { type: 'diff', path: change.path, unifiedDiff: change.diff };
  });
}

function fileChangeToolCall(item: Item<'fileChange'>, status: ToolCallStatus) {
  const kind: ToolKind = item.changes.length > 0 && item.changes.every((c) => c.kind.type === 'delete') ? 'delete' : 'edit';
  return {
    toolCallId: item.id,
    kind,
    title: item.changes.length === 1 ? `Edit ${item.changes[0].path}` : `Edit ${item.changes.length} files`,
    status,
    toolName: 'fileChange',
    locations: item.changes.map((c) => ({ path: c.path })),
    content: diffContent(item.changes),
  };
}

function commandOption(decision: CommandExecutionApprovalDecision, networkIndex: number): PermissionOption {
  if (decision === 'accept') return { optionId: 'accept', kind: 'allow_once', label: 'Allow' };
  if (decision === 'acceptForSession') return { optionId: 'acceptForSession', kind: 'allow_session', label: 'Allow for this session' };
  if (decision === 'decline') return { optionId: 'decline', kind: 'reject_once', label: 'Deny' };
  if (decision === 'cancel') return { optionId: 'cancel', kind: 'cancel_turn', label: 'Deny and stop the turn' };
  if ('acceptWithExecpolicyAmendment' in decision) {
    const scope = decision.acceptWithExecpolicyAmendment.execpolicy_amendment.join(' ');
    return { optionId: 'execpolicy', kind: 'allow_always', label: `Always allow ${scope}`, scope };
  }
  const { host, action } = decision.applyNetworkPolicyAmendment.network_policy_amendment;
  return {
    optionId: `network:${networkIndex}`,
    kind: action === 'allow' ? 'allow_always' : 'reject_always',
    label: action === 'allow' ? `Always allow network access to ${host}` : `Always block network access to ${host}`,
    scope: host,
  };
}

function fileChangeOption(decision: FileChangeApprovalDecision): PermissionOption {
  switch (decision) {
    case 'accept':
      return { optionId: 'accept', kind: 'allow_once', label: 'Allow' };
    case 'acceptForSession':
      return { optionId: 'acceptForSession', kind: 'allow_session', label: 'Allow edits for this session' };
    case 'decline':
      return { optionId: 'decline', kind: 'reject_once', label: 'Deny' };
    case 'cancel':
      return { optionId: 'cancel', kind: 'cancel_turn', label: 'Deny and stop the turn' };
  }
}

/** Contract content blocks as Codex `UserInput`, for turn/start and turn/steer. */
export function toCodexInput(content: ContentBlock[]): UserInput[] {
  return content.flatMap((block): UserInput[] => {
    switch (block.type) {
      case 'text':
        return [{ type: 'text', text: block.text, text_elements: [] }];
      case 'image':
        if (block.path) return [{ type: 'localImage', path: block.path }];
        if (block.uri) return [{ type: 'image', url: block.uri }];
        if (block.data) return [{ type: 'image', url: `data:${block.mimeType};base64,${block.data}` }];
        return [];
      case 'file':
        return [{ type: 'mention', name: block.path, path: block.path }];
      case 'resource':
        return block.text ? [{ type: 'text', text: block.text, text_elements: [] }] : [];
    }
  });
}

/** One `mcp_servers` entry as Codex's config reads it. */
export type CodexMcpServer =
  | { command: string; args?: string[]; env?: Record<string, string>; env_vars?: string[]; cwd?: string; default_tools_approval_mode?: 'approve' }
  | { url: string; http_headers?: Record<string, string>; bearer_token_env_var?: string };

/**
 * Clubhouse MCP server definitions (the bridge, and project servers as
 * written in .mcp.json) as Codex `mcp_servers` entries.
 *
 * Codex's config keys differ from the .mcp.json ones and it ignores keys it
 * doesn't know, so a raw pass-through fails silently: `headers` is dropped
 * (Codex reads `http_headers`) and an SSE server is treated as streamable
 * HTTP. Codex has no SSE transport, so SSE servers are skipped and reported.
 *
 * Only the bridge Clubhouse injected (isInjectedClubhouseBridge) gets
 * `default_tools_approval_mode: 'approve'` (#3366). Under approval policy
 * `never`, Codex fails any MCP call it would otherwise ask about, which covers
 * tools whose annotations mark them destructive or that predate the
 * annotations (#3375). The approval skips only Codex's transport prompt.
 * Clubhouse still enforces its own wires, roles and grants on every call. A
 * project server that merely shares the name `clubhouse` keeps Codex's default.
 *
 * Values are passed as written: Codex doesn't expand `${VAR}` in them, and
 * neither does Clubhouse (checked on the pinned 0.153.4). A relative `cwd`
 * is resolved against `baseDir`, the agent's working directory. Servers with
 * `disabled: true` are left out.
 */
export function toCodexMcpServers(servers: Record<string, unknown> | undefined, baseDir?: string): {
  servers: Record<string, CodexMcpServer>;
  skipped: Array<{ name: string; reason: string }>;
} {
  const out: Record<string, CodexMcpServer> = {};
  const skipped: Array<{ name: string; reason: string }> = [];
  for (const [name, raw] of Object.entries(servers ?? {})) {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const type = typeof s.type === 'string' ? s.type : undefined;
    // A server switched off in .mcp.json isn't started, so it isn't sent.
    if (s.disabled === true) continue;
    if (typeof s.command === 'string' && (type === undefined || type === 'stdio')) {
      const args = Array.isArray(s.args) ? s.args.map(String) : [];
      const env = stringRecord(s.env);
      const envVars = Array.isArray(s.env_vars) ? s.env_vars.filter((v): v is string => typeof v === 'string') : [];
      out[name] = {
        command: s.command,
        ...(args.length > 0 && { args }),
        ...(env && { env }),
        // Codex starts stdio servers with a minimal env: names here are
        // forwarded from the app-server's own (the bridge's nonce, #2222).
        ...(envVars.length > 0 && { env_vars: envVars }),
        // Codex keeps a relative cwd as written; resolve it against the
        // agent's directory so it doesn't depend on Codex's own cwd.
        ...(typeof s.cwd === 'string' && { cwd: baseDir && !path.isAbsolute(s.cwd) ? path.resolve(baseDir, s.cwd) : s.cwd }),
        ...(isInjectedClubhouseBridge(name, raw) && { default_tools_approval_mode: 'approve' as const }),
      };
    } else if (typeof s.url === 'string' && (type === undefined || HTTP_TYPES.has(type))) {
      const headers = stringRecord(s.headers) ?? stringRecord(s.http_headers);
      out[name] = {
        url: s.url,
        ...(headers && { http_headers: headers }),
        ...(typeof s.bearer_token_env_var === 'string' && { bearer_token_env_var: s.bearer_token_env_var }),
      };
    } else {
      skipped.push({ name, reason: type === 'sse' ? 'Codex has no SSE transport' : 'not a stdio or HTTP server' });
    }
  }
  return { servers: out, skipped };
}

function stringRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, String(val)] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const HTTP_TYPES: ReadonlySet<string> = new Set(['http', 'streamable_http', 'streamable-http']);

/** Codex's MCP startup states as the chat names them. */
const CODEX_MCP_STATUS: Record<string, ChatMcpServerStatus> = { starting: 'pending', ready: 'connected', failed: 'failed', cancelled: 'disabled' };
