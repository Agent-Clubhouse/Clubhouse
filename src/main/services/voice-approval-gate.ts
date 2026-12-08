/**
 * Voice approvals on a live call (experimental, behind voiceDispatcher).
 *
 * The one place a voice call can allow anything. Only the voice consent
 * arbiter (voice/consent-arbiter.ts) imports this module, and it calls
 * approveByVoice only after the person's own microphone transcript said a
 * clear yes to the question this module wrote. voice-approval-boundary.test.ts
 * pins that: no other voice file imports or names it.
 *
 * What voice can allow: a CLI tool-permission prompt of a local chat agent
 * (the Dispatcher, its helpers, project agents), answered with its
 * allow_once option through ChatAgentRuntime.respondPermission, the same
 * answer-once path a tap uses. Everything else is tap-only and never listed
 * here: Clubhouse grant requests, approvals owned by another computer,
 * dispose requests, PTY hook prompts, and every chat request that isn't on
 * the allowlist (voiceApprovalKind): only a plain command run or a file edit
 * that widens nothing, from a CLI on the list, with an allow-once option and
 * a command short enough to say in full. MCP tools (Clubhouse's included),
 * network or filesystem widening, sandbox overrides, plan approvals and
 * provider checks kept in full access are all off the list.
 *
 * approveByVoice checks everything again at the moment it answers: the voice
 * flag, an open call, the same request (same fingerprint) still pending and
 * still the oldest voice-approvable one. A tap that came first wins; a tap
 * that comes after is refused by the runtime's answer-once guard.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import type { PermissionOption } from '../../shared/chat';
import { getAgentRuntime, listChatRuntimes } from './agent-runtime';
import { ChatAgentRuntime, type PendingPermissionRequest } from './agent-runtime/chat-runtime';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { knownAgent } from './app-event-sources';
import { dispatcherDisplayName, getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { getSettings as getExperimentalSettings } from './experimental-settings';
import { appLog } from './log-service';
import { redactLiveText } from './voice/live-redaction';
import { redactSecretValues } from '../telemetry/diag-redaction';

const NS = 'voice:approve';
/** The logged utterance is cut to this many characters. */
export const VOICE_APPROVAL_UTTERANCE_MAX = 120;
const SPOKEN_DETAIL_MAX = 80;

/** One request voice may ask about. */
export interface VoiceApprovalItem {
  agentId: string;
  requestId: string;
  toolName: string;
  /** The one explicit question the voice speaks. */
  question: string;
  /** Changes if anything the person would be agreeing to changes. */
  fingerprint: string;
  createdAt: number;
}

export interface VoiceApprovalBinding {
  agentId: string;
  requestId: string;
  fingerprint: string;
}

export interface VoiceApprovalEvidence {
  /** The person's own words, from the microphone transcript. */
  utterance: string;
  askedAt: number;
  questionSpokenEndAt: number;
}

export type VoiceApprovalOutcome = 'approved' | 'stale' | 'off';

/**
 * The kinds voice may ask about, by CLI: a plain command run, or a file edit
 * that widens nothing. Anything not on this list, and every CLI not on it,
 * is tap-only.
 */
export type VoiceApprovalKind = 'command' | 'edit';
const CLAUDE_EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function inputOf(r: PendingPermissionRequest): Record<string, unknown> {
  return r.rawInput && typeof r.rawInput === 'object' && !Array.isArray(r.rawInput) ? r.rawInput as Record<string, unknown> : {};
}

/** A command that can be said in full: a string, short and speakable. */
function speakableCommand(value: unknown): string | null {
  return typeof value === 'string' ? spokenDetail(value) : null;
}

/** What kind of request this is, or why it is tap-only. */
export function voiceApprovalKind(r: PendingPermissionRequest): { kind: VoiceApprovalKind } | { tapOnly: string } {
  if (!allowOnce(r.options)) return { tapOnly: 'no allow-once option' };
  if (r.reason?.keptInFullAccess) return { tapOnly: 'provider check kept in full access' };
  const input = inputOf(r);
  const tool = r.toolName ?? '';
  switch (r.provider) {
    case 'claude-code':
      if (tool === 'Bash') {
        if (input.dangerouslyDisableSandbox !== undefined || r.reason?.type === 'sandboxOverride') return { tapOnly: 'runs outside the sandbox' };
        return speakableCommand(input.command) ? { kind: 'command' } : { tapOnly: 'command too long or not speakable' };
      }
      if (CLAUDE_EDIT_TOOLS.has(tool)) {
        const file = str(input.file_path) ?? str(input.notebook_path);
        return file && spokenDetail(path.basename(file)) ? { kind: 'edit' } : { tapOnly: 'no speakable file' };
      }
      return { tapOnly: 'not a plain command run or file edit' };
    case 'codex-cli':
      if (tool === 'commandExecution') {
        if (input.networkApprovalContext !== undefined && input.networkApprovalContext !== null) return { tapOnly: 'network access' };
        if (Array.isArray(input.proposedNetworkPolicyAmendments) && input.proposedNetworkPolicyAmendments.length > 0) return { tapOnly: 'network access' };
        if (input.kind !== undefined && input.kind !== 'command') return { tapOnly: 'not a plain command' };
        return speakableCommand(input.command) ? { kind: 'command' } : { tapOnly: 'command too long or not speakable' };
      }
      // A grantRoot widens where the change may write.
      if (tool === 'fileChange') return r.rawInput === undefined ? { kind: 'edit' } : { tapOnly: 'widens file access' };
      return { tapOnly: 'not a plain command run or file edit' };
    default:
      return { tapOnly: 'CLI not on the voice list' };
  }
}

/** Why a pending request is tap-only, or null when voice may ask about it. */
export function voiceIneligibility(runtimeIsChat: boolean, request: PendingPermissionRequest): string | null {
  if (!runtimeIsChat) return 'not a chat runtime';
  const kind = voiceApprovalKind(request);
  return 'tapOnly' in kind ? kind.tapOnly : null;
}

function allowOnce(options: readonly PermissionOption[]): PermissionOption | undefined {
  return options.find((o) => o.kind === 'allow_once');
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v)) ?? '';
  } catch {
    // telemetry-exempt: an input that can't be serialized gets a fingerprint no later read can match, so it is never approved.
    return `unserializable:${Math.random()}`;
  }
}

export function voiceApprovalFingerprint(agentId: string, r: PendingPermissionRequest): string {
  return createHash('sha256').update(stableJson({
    agentId, requestId: r.requestId, toolName: r.toolName ?? null, title: r.title, description: r.description ?? null,
    rawInput: r.rawInput ?? null, subagentId: r.subagentId ?? null, options: r.options.map((o) => [o.optionId, o.kind]),
  })).digest('hex');
}

/** Short, speakable, scrubbed. */
function spokenDetail(text: string): string | null {
  const plain = redactSecretValues(text).replace(/[`*_|<>{}[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!plain || plain.length > SPOKEN_DETAIL_MAX) return null;
  return plain;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** What will happen, in a few words: "run npm test", "edit index.ts". Only for an eligible request. */
function actionOf(r: PendingPermissionRequest): string {
  const input = inputOf(r);
  const command = speakableCommand(input.command);
  if (command) return `run "${command}"`;
  const file = str(input.file_path) ?? str(input.notebook_path);
  const name = file ? spokenDetail(path.basename(file)) : null;
  if (name) return `${r.toolName === 'Write' ? 'write' : 'edit'} ${name}`;
  return 'apply file changes';
}

function agentLabel(agentId: string): { who: string; project?: string } {
  const chatId = getDispatcherChatAgentId();
  const controllerId = getDispatcherAgentId();
  if (agentId === chatId || agentId === controllerId) return { who: dispatcherDisplayName('chat') };
  const known = knownAgent(agentId);
  const name = known?.name?.trim() || 'An agent';
  const parentId = known?.parentAgentId;
  let who = name;
  if (parentId) {
    const parent = parentId === chatId || parentId === controllerId ? dispatcherDisplayName('chat') : knownAgent(parentId)?.name?.trim();
    if (parent) who = `${parent}'s helper ${name}`;
  }
  const projectPath = known?.targetProjectPath ?? (known?.controllerHelper ? undefined : known?.projectPath);
  const project = projectPath ? spokenDetail(path.basename(projectPath)) ?? undefined : undefined;
  return { who, ...(project && { project }) };
}

/** The one explicit question, built by the app from the request. */
export function voiceApprovalQuestion(agentId: string, r: PendingPermissionRequest): string {
  const { who, project } = agentLabel(agentId);
  return `${who} wants to ${actionOf(r)}${project ? ` in ${project}` : ''}. Should I allow it?`;
}

function voiceFlagOn(): boolean {
  return getExperimentalSettings().voiceDispatcher === true;
}

/** Calls that may approve by voice, by voice session id. Opened and closed only by the arbiter. */
const openCalls = new Set<string>();

export interface VoiceApprovalCall {
  readonly sessionId: string;
  close(): void;
}

/** A live call on this computer starts listening for approvals. Closed when the call ends. */
export function openVoiceApprovalCall(sessionId: string): VoiceApprovalCall {
  openCalls.add(sessionId);
  let open = true;
  return {
    sessionId,
    close: () => {
      if (!open) return;
      open = false;
      openCalls.delete(sessionId);
    },
  };
}

function chatRuntimes(): ChatAgentRuntime[] {
  return listChatRuntimes().filter((r): r is ChatAgentRuntime => r instanceof ChatAgentRuntime);
}

/** Every voice-approvable request on this computer, oldest first. Empty when voice approvals are off. */
export function listVoiceApprovals(): VoiceApprovalItem[] {
  if (!voiceFlagOn() || openCalls.size === 0) return [];
  const items: VoiceApprovalItem[] = [];
  for (const runtime of chatRuntimes()) {
    for (const request of runtime.listPendingPermissions()) {
      if (voiceIneligibility(true, request) !== null) continue;
      items.push({
        agentId: runtime.agentId,
        requestId: request.requestId,
        toolName: request.toolName ?? request.title,
        question: voiceApprovalQuestion(runtime.agentId, request),
        fingerprint: voiceApprovalFingerprint(runtime.agentId, request),
        createdAt: request.createdAt,
      });
    }
  }
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

/** Read-only, for the call screen: whether the voice could approve this request right now. */
export function voiceCanApprove(agentId: string, requestId: string): boolean {
  return listVoiceApprovals().some((i) => i.agentId === agentId && i.requestId === requestId);
}

/** Told when a permission is asked, answered or closed anywhere: the arbiter reads the list again. */
export function onVoiceApprovalsChanged(listener: () => void): () => void {
  return onChatEvent((event) => {
    if (event.type === 'permission_request' || event.type === 'permission_resolved' || event.type === 'session_ended') listener();
  });
}

/** The person's words, bounded and scrubbed, for the log. */
export function voiceUtteranceForLog(utterance: string): string {
  const clean = redactLiveText(utterance).replace(/\s+/g, ' ').trim();
  return clean.length > VOICE_APPROVAL_UTTERANCE_MAX ? clean.slice(0, VOICE_APPROVAL_UTTERANCE_MAX) : clean;
}

/**
 * Allow exactly the bound request, once. Everything is checked again here; on
 * any difference nothing is answered and 'stale' comes back.
 */
export async function approveByVoice(call: VoiceApprovalCall, binding: VoiceApprovalBinding, evidence: VoiceApprovalEvidence): Promise<VoiceApprovalOutcome> {
  if (!voiceFlagOn() || !openCalls.has(call.sessionId)) return 'off';
  const current = listVoiceApprovals()[0];
  if (!current || current.agentId !== binding.agentId || current.requestId !== binding.requestId || current.fingerprint !== binding.fingerprint) return 'stale';
  const runtime = getAgentRuntime(binding.agentId);
  if (!(runtime instanceof ChatAgentRuntime)) return 'stale';
  const request = runtime.listPendingPermissions().find((r) => r.requestId === binding.requestId);
  const option = request ? allowOnce(request.options) : undefined;
  if (!request || !option || voiceApprovalFingerprint(binding.agentId, request) !== binding.fingerprint) return 'stale';
  try {
    // The runtime's answer-once guard: a tap that already answered makes this throw, and nothing is allowed twice.
    await runtime.respondPermission(binding.requestId, option.optionId, undefined, 'voice');
  } catch (err) {
    // telemetry-exempt: logged by kind; the request was answered elsewhere or closed, and the tap still works.
    appLog(NS, 'info', 'Voice approval not applied', { meta: { requestId: binding.requestId, agentId: binding.agentId, kind: err instanceof Error ? err.name : typeof err } });
    return 'stale';
  }
  appLog(NS, 'info', 'Permission approved by voice', {
    meta: {
      requestId: binding.requestId,
      agentId: binding.agentId,
      tool: current.toolName,
      utterance: voiceUtteranceForLog(evidence.utterance),
      askedAt: evidence.askedAt,
      questionSpokenEndAt: evidence.questionSpokenEndAt,
      at: Date.now(),
    },
  });
  return 'approved';
}

/** For tests. */
export function _resetVoiceApprovalCallsForTesting(): void {
  openCalls.clear();
}
