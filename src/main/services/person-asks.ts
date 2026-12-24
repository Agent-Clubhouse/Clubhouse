/**
 * Read-only: every request waiting on the person on this computer, with what a
 * voice call says about it and which card answers it. Desktop calls
 * (voice-approval-gate) and paired-device calls (voice/dispatcher-port) share
 * this wording. Nothing here can answer or change a request. A line names the
 * asking agent, its project and the kind of request; never a computer name, an
 * option or a button label.
 */
import * as path from 'path';
import type { ChatEvent } from '../../shared/chat';
import type { VoiceBrokerCardKind } from '../../shared/voice-broker';
import { GRANT_ACTION_LABELS } from '../../shared/agent-grants';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { getAgentRuntime, listChatRuntimes } from './agent-runtime';
import { ChatAgentRuntime, type PendingPermissionRequest } from './agent-runtime/chat-runtime';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { listPending, onChange } from './annex-permission-queue';
import { knownAgent } from './app-event-sources';
import { dispatcherDisplayName, getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { listGrantRequests, onGrantRequestsChanged } from './grant-requests';
import { listDisposeRequests, onDisposeRequestsChanged } from './helper-dispose-requests';
import { listStartRequests, onStartRequestsChanged } from './helper-start-requests';

export interface PersonAsk {
  /** Identity for dedupe on one call. Never spoken. */
  key: string;
  /** What a voice call says about it. */
  line: string;
  /** The asking agent, and the request and kind of card that answer it. Never spoken. */
  agentId: string;
  requestId: string;
  cardKind: VoiceBrokerCardKind;
}

export const SPOKEN_DETAIL_MAX = 80;
export const CLAUDE_EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Short, speakable, scrubbed. */
export function spokenDetail(text: string): string | null {
  const plain = redactSecretValues(text).replace(/[`*_|<>{}[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!plain || plain.length > SPOKEN_DETAIL_MAX) return null;
  return plain;
}

/** The asking agent's own directories: its worktree and its project. */
export function agentRoots(agentId: string): string[] {
  const known = knownAgent(agentId);
  return [known?.worktreePath, known?.targetProjectPath, known?.projectPath].filter((p): p is string => typeof p === 'string' && p.length > 0);
}

/** Letters, digits, spaces and apostrophes only: anything else in a name is not said. */
const SPOKEN_NAME = /^[A-Za-z0-9 ']+$/;
const SPOKEN_NAME_MAX = 32;
/** Words that would confuse an agent's name with the speaker or an agent role. */
const SELF_LIKE_WORDS: ReadonlySet<string> = new Set(['i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'helper', 'dispatcher']);

/** An agent's name as it can be said; null when it can't be said as it is or reads like the voice itself. */
function spokenName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name || name.length > SPOKEN_NAME_MAX || !SPOKEN_NAME.test(name)) return null;
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length === 0) return null;
  const normalizedWords = name.toLowerCase().split(/\s+/).map((word) => word.replace(/[^a-z0-9]/g, ''));
  if ([...words, ...normalizedWords].some((word) => SELF_LIKE_WORDS.has(word))) return null;
  const dispatcherWords = dispatcherDisplayName().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const nameKey = words.join('');
  const dispatcherKey = dispatcherWords.join('');
  // Conservatively omit any name containing the voice's identity, even with punctuation or added words.
  if ((dispatcherKey && nameKey.includes(dispatcherKey)) || dispatcherWords.some((word) => word.length >= 3 && nameKey.includes(word))) return null;
  if (redactSecretValues(name) !== name) return null;
  return name;
}

interface AgentLabel {
  /** Set only when the asking id is the Dispatcher itself. */
  self: boolean;
  who: string;
  project?: string;
}

export function agentLabel(agentId: string): AgentLabel {
  const chatId = getDispatcherChatAgentId();
  const controllerId = getDispatcherAgentId();
  const isDispatcher = (id: string | undefined): boolean => !!id && (id === chatId || id === controllerId);
  // The voice is the Dispatcher: its own requests, and its helpers', are said in the first person.
  // That wording comes only from these id checks, never from a name.
  if (isDispatcher(agentId)) return { self: true, who: 'I' };
  const known = knownAgent(agentId);
  const name = spokenName(known?.name);
  const parentId = known?.parentAgentId;
  let who = name ?? 'An agent';
  if (parentId && isDispatcher(parentId)) {
    who = name ? `My helper ${name}` : 'One of my helpers';
  } else if (parentId) {
    const parent = spokenName(knownAgent(parentId)?.name);
    if (parent) who = name ? `${parent}'s helper ${name}` : `A helper of ${parent}`;
  }
  const projectPath = known?.targetProjectPath ?? (known?.controllerHelper ? undefined : known?.projectPath);
  const project = projectPath ? spokenDetail(path.basename(projectPath)) ?? undefined : undefined;
  return { self: false, who, ...(project && { project }) };
}

const TAP_LOCATION = "This one needs a tap on the call screen's approval card, or in Needs you. A spoken yes cannot approve it.";

/** Resolve display records only; a stored request label can itself be a durable id. */
function noticeAgent(agentId: string): string {
  const known = knownAgent(agentId);
  const name = typeof known?.name === 'string' && known.name !== agentId && !/durable_/i.test(known.name)
    ? spokenName(known.name.replace(/-/g, ' ')) : null;
  const label = agentLabel(agentId);
  const who = label.self ? 'I' : name ?? 'An agent';
  const project = label.project && /^[A-Za-z0-9 -]{1,80}$/.test(label.project) && !/durable[ _]/i.test(label.project) ? label.project : null;
  return `${who}${project ? ` in ${project}` : ''}`;
}

function noticeWaiting(agentId: string): string {
  const who = noticeAgent(agentId);
  return who === 'I' ? 'I am waiting' : `${who} is waiting`;
}

/**
 * Every request on this computer waiting on the person, described without tool
 * names, arguments, ids or grant slugs. `skipChat` leaves out chat permissions
 * the caller words another way (the desktop call's spoken question).
 */
export function listPersonAsks(skipChat?: (agentId: string, request: PendingPermissionRequest) => boolean): PersonAsk[] {
  const notices: PersonAsk[] = [];
  for (const request of listGrantRequests()) {
    const actions = request.actions.map((action) => GRANT_ACTION_LABELS[action]?.toLowerCase()).filter(Boolean).join(', ') || 'use Clubhouse';
    let what = actions;
    if (request.update) what = 'update Clubhouse';
    else if (request.deleteReview) what = 'delete the agents in the review';
    else if (request.remoteCreateReview) what = 'create a group project on this computer';
    else if (request.remoteProjectManagement) what = 'change projects on this computer';
    else if (request.browserEvaluateReview) what = 'run code on the reviewed browser page';
    else if (request.fileOfferReview) what = 'receive a file from another computer';
    else if (request.importReview || request.agentReview) what = 'import the projects or agents in the review';
    // Connections are commonly asked about mid-call. Only resolve their two endpoints as display records.
    if (request.kind === 'call' && request.toolName === 'connect_agents' && request.argumentsText) {
      try {
        const args = JSON.parse(request.argumentsText) as { from?: unknown; to?: unknown };
        if (typeof args.from === 'string' && typeof args.to === 'string') what = `connect ${noticeAgent(args.from).replace(/^I$/, 'me')} with ${noticeAgent(args.to).replace(/^I$/, 'me')}`;
      } catch { /* telemetry-exempt: a malformed description falls back to the permission's plain label. */ }
    }
    const effect = request.update ? 'Review the restart choices on screen.' : request.kind === 'grant'
      ? 'Approving adds this to its Clubhouse permissions until you remove it.'
      : 'Approving lets this reviewed action happen once; its permissions stay the same.';
    notices.push({ key: `grant:${request.requestId}`, agentId: request.agentId, requestId: request.requestId, cardKind: 'grant', line: `${noticeWaiting(request.agentId)} for approval to ${what}. ${effect} ${TAP_LOCATION}` });
  }
  for (const runtime of chatRuntimes()) {
    for (const request of runtime.listPendingPermissions()) {
      if (skipChat?.(runtime.agentId, request)) continue;
      const tool = request.toolName ?? '';
      const what = tool === 'Bash' || tool === 'commandExecution' ? 'run a command'
        : CLAUDE_EDIT_TOOLS.has(tool) || tool === 'fileChange' ? 'change files' : 'use a tool or change its access';
      notices.push({ key: `chat:${runtime.agentId}:${request.requestId}`, agentId: runtime.agentId, requestId: request.requestId, cardKind: 'chat_permission', line: `${noticeWaiting(runtime.agentId)} for approval to ${what}. Allowing it lets the agent do that with the access shown on the card. Review the full request before choosing. ${TAP_LOCATION}` });
    }
    for (const requestId of runtime.getPendingSnapshot().pendingQuestionIds) {
      notices.push({ key: `question:${runtime.agentId}:${requestId}`, agentId: runtime.agentId, requestId, cardKind: 'chat_question', line: `${noticeWaiting(runtime.agentId)} for an answer to a question. Review and answer it on the call screen or in Needs you. A spoken yes cannot answer this one.` });
    }
  }
  for (const request of listPending()) {
    // Chat permissions are mirrored into the Annex queue too. Their classification
    // and speech above are authoritative; the mirror is never a second terminal ask.
    if (getAgentRuntime(request.agentId) instanceof ChatAgentRuntime) continue;
    notices.push({ key: `terminal:${request.requestId}`, agentId: request.agentId, requestId: request.requestId, cardKind: 'permission', line: `${noticeWaiting(request.agentId)} for permission in its terminal. Review the request in Needs you and answer it on screen. A spoken yes cannot approve it.` });
  }
  for (const { requestId, request } of listDisposeRequests()) {
    notices.push({ key: `dispose:${requestId}`, agentId: request.orchestratorId, requestId, cardKind: 'helper_dispose', line: `${noticeWaiting(request.orchestratorId)} for approval to remove ${noticeAgent(request.helperId)}. Approving removes the helper and its worktree after the checks on screen. ${TAP_LOCATION}` });
  }
  for (const request of listStartRequests()) {
    notices.push({ key: `start:${request.requestId}`, agentId: request.orchestratorId, requestId: request.requestId, cardKind: 'helper_start', line: `${noticeWaiting(request.orchestratorId)} for approval to start a helper. Approving creates and starts the helper with the setup shown on screen. Review it in Needs you or the agent's Helpers card. A spoken yes cannot approve it.` });
  }
  return notices;
}

function chatRuntimes(): ChatAgentRuntime[] {
  return listChatRuntimes().filter((r): r is ChatAgentRuntime => r instanceof ChatAgentRuntime);
}

const ASK_CHAT_EVENTS: readonly ChatEvent['type'][] = ['permission_request', 'permission_resolved', 'question', 'question_resolved', 'turn_ended', 'session_state', 'session_ended'];

/** Told when anything listPersonAsks reads may have changed. Of the chat events, only `chatEvents` count. */
export function onPersonAsksChanged(listener: () => void, chatEvents = ASK_CHAT_EVENTS): () => void {
  const offChat = onChatEvent((event) => { if (chatEvents.includes(event.type)) listener(); });
  const offGrants = onGrantRequestsChanged(() => listener());
  const offTerminal = onChange(listener);
  const offDispose = onDisposeRequestsChanged(() => listener());
  const offStart = onStartRequestsChanged(() => listener());
  return () => { offChat(); offGrants(); offTerminal(); offDispose(); offStart(); };
}
