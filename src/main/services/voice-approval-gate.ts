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
import * as fs from 'fs';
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
import { listGrantRequests, onGrantRequestsChanged } from './grant-requests';
import { listPending, onChange } from './annex-permission-queue';
import { GRANT_ACTION_LABELS } from '../../shared/agent-grant-changes';
import { listDisposeRequests, onDisposeRequestsChanged } from './helper-dispose-requests';
import { listStartRequests, onStartRequestsChanged } from './helper-start-requests';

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
/** Characters a spoken line can't carry faithfully (or that widen what a command reaches). A command with any of them is tap-only. */
const UNSPEAKABLE = /[`*_|<>{}[\]\r\n\\$;&~]/;
/** Printable ASCII only: a homoglyph, zero-width, bidi or Unicode space makes a command tap-only. */
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;
/** An argument made only of / and . (once unquoted) names the whole filesystem or a whole directory; a `..` segment climbs out. */
const BROAD_ARGUMENT = /^[/.]+$/;
/** Quotes around an argument don't change what it names. */
const QUOTES = /["']/g;
/** What a project-relative path may contain to be read out as it is. */
const SPEAKABLE_PATH = /^[A-Za-z0-9 ._/-]+$/;

function inputOf(r: PendingPermissionRequest): Record<string, unknown> {
  return r.rawInput && typeof r.rawInput === 'object' && !Array.isArray(r.rawInput) ? r.rawInput as Record<string, unknown> : {};
}

/** A command that can be said in full, exactly: one short line, nothing stripped, nothing redacted. */
function speakableCommand(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const command = value.trim();
  if (!command || command.length > SPOKEN_DETAIL_MAX || !PRINTABLE_ASCII.test(command) || UNSPEAKABLE.test(command)) return null;
  if (command.split(' ').some((word) => {
    const arg = word.replace(QUOTES, '');
    return BROAD_ARGUMENT.test(arg) || arg.split('/').includes('..');
  })) return null;
  if (redactSecretValues(command) !== command) return null;
  return command;
}

/**
 * A file inside one of the agent's roots (its working directory, worktree or
 * project), as a project-relative path that can be read out as it is. Null
 * when it is outside them all, a dotfile or under a dot directory (.git
 * included), or can't be said.
 */
function speakableEditPath(file: string, cwd: string | undefined, roots: readonly string[]): string | null {
  const absolute = path.resolve(cwd ?? '/', file);
  const real = realTarget(absolute);
  if (!real) return null;
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), absolute);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    // On disk too: a symlinked directory on the way can't lead out of the root.
    const realRel = path.relative(realOr(path.resolve(root)), real);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    const parts = rel.split(path.sep);
    if ([...parts, ...realRel.split(path.sep)].some((part) => part.startsWith('.'))) return null;
    const spoken = parts.join('/');
    return spoken.length <= SPOKEN_DETAIL_MAX && SPEAKABLE_PATH.test(spoken) ? spoken : null;
  }
  return null;
}

/** A path's real location, resolved through what exists of it. Null when the path itself is a symlink. */
function realTarget(absolute: string): string | null {
  const tail: string[] = [];
  let probe = absolute;
  try {
    for (;;) {
      if (fs.existsSync(probe)) break;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
    if (probe === absolute && fs.lstatSync(absolute).isSymbolicLink()) return null;
    return path.join(fs.realpathSync(probe), ...tail);
  } catch {
    // telemetry-exempt: a path that can't be read is tap-only (the caller gets null).
    return null;
  }
}

function realOr(p: string): string {
  try { return fs.realpathSync(p); } catch { /* telemetry-exempt: a root not on disk is compared as written. */ return p; }
}

/** Whether a directory is inside one of the roots, on disk as well as by name. */
function insideRoots(dir: string, roots: readonly string[]): boolean {
  const real = realTarget(dir);
  if (!real) return false;
  return roots.some((root) => {
    const rel = path.relative(path.resolve(root), dir);
    const realRel = path.relative(realOr(path.resolve(root)), real);
    return !rel.startsWith('..') && !path.isAbsolute(rel) && !realRel.startsWith('..') && !path.isAbsolute(realRel);
  });
}

export type VoiceApprovalShape = { kind: VoiceApprovalKind; spoken: string | null } | { tapOnly: string };

/**
 * What kind of request this is, with what is said about it, or why it is
 * tap-only. `roots` are the asking agent's directories (worktree, project);
 * the request's own working directory counts too.
 */
export function voiceApprovalKind(r: PendingPermissionRequest, roots: readonly string[] = []): VoiceApprovalShape {
  if (!allowOnce(r.options)) return { tapOnly: 'no allow-once option' };
  if (r.reason?.keptInFullAccess) return { tapOnly: 'provider check kept in full access' };
  const input = inputOf(r);
  const tool = r.toolName ?? '';
  switch (r.provider) {
    case 'claude-code':
      if (tool === 'Bash') {
        if (input.dangerouslyDisableSandbox !== undefined || r.reason?.type === 'sandboxOverride') return { tapOnly: 'runs outside the sandbox' };
        const command = speakableCommand(input.command);
        return command ? { kind: 'command', spoken: command } : { tapOnly: 'command too long or not speakable' };
      }
      if (CLAUDE_EDIT_TOOLS.has(tool)) {
        const file = str(input.file_path) ?? str(input.notebook_path);
        const allRoots = [...(r.cwd ? [r.cwd] : []), ...roots];
        const spoken = file ? speakableEditPath(file, r.cwd, allRoots) : null;
        return spoken ? { kind: 'edit', spoken } : { tapOnly: 'outside the project, a dotfile, or not speakable' };
      }
      return { tapOnly: 'not a plain command run or file edit' };
    case 'codex-cli':
      if (tool === 'commandExecution') {
        if (input.networkApprovalContext !== undefined && input.networkApprovalContext !== null) return { tapOnly: 'network access' };
        if (Array.isArray(input.proposedNetworkPolicyAmendments) && input.proposedNetworkPolicyAmendments.length > 0) return { tapOnly: 'network access' };
        if (input.environmentId !== undefined && input.environmentId !== null) return { tapOnly: 'runs in another environment' };
        if (input.kind !== undefined && input.kind !== 'command') return { tapOnly: 'not a plain command' };
        const commandCwd = str(input.cwd);
        if (commandCwd && !insideRoots(path.resolve(r.cwd ?? '/', commandCwd), [...(r.cwd ? [r.cwd] : []), ...roots])) {
          return { tapOnly: 'runs outside the project' };
        }
        const command = speakableCommand(input.command);
        return command ? { kind: 'command', spoken: command } : { tapOnly: 'command too long or not speakable' };
      }
      // Its request names no files, so there is nothing to say what would change: tap-only.
      if (tool === 'fileChange') return { tapOnly: 'file change without a file list' };
      return { tapOnly: 'not a plain command run or file edit' };
    default:
      return { tapOnly: 'CLI not on the voice list' };
  }
}

/** Why a pending request is tap-only, or null when voice may ask about it. */
export function voiceIneligibility(runtimeIsChat: boolean, request: PendingPermissionRequest, roots: readonly string[] = []): string | null {
  if (!runtimeIsChat) return 'not a chat runtime';
  const kind = voiceApprovalKind(request, roots);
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

/** What will happen, in a few words: "run npm test", "edit src/index.ts". Only for an eligible request. */
function actionOf(r: PendingPermissionRequest, roots: readonly string[]): string {
  const shape = voiceApprovalKind(r, roots);
  if ('tapOnly' in shape) return 'do something';
  if (shape.kind === 'command') return `run ${shape.spoken ?? 'a command'}`;
  return `${r.toolName === 'Write' ? 'write' : 'edit'} ${shape.spoken ?? 'a file'}`;
}

/** The asking agent's own directories: its worktree and its project. */
function agentRoots(agentId: string): string[] {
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

function agentLabel(agentId: string): AgentLabel {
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

/** The one explicit question, built by the app from the request. */
export function voiceApprovalQuestion(agentId: string, r: PendingPermissionRequest): string {
  const { self, who, project } = agentLabel(agentId);
  return `${self ? 'I want' : `${who} wants`} to ${actionOf(r, agentRoots(agentId))}${project ? ` in ${project}` : ''}. Should I allow it?`;
}

/** Read-only speech for requests that can only be answered on screen. No binding or answer capability. */
export interface VoiceTapNotice { key: string; line: string }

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

/** Every local tap-only request, described without tool names, arguments, ids or grant slugs. */
export function listVoiceTapNotices(): VoiceTapNotice[] {
  if (!voiceFlagOn() || openCalls.size === 0) return [];
  const notices: VoiceTapNotice[] = [];
  for (const request of listGrantRequests()) {
    const actions = request.actions.map((action) => GRANT_ACTION_LABELS[action]?.toLowerCase()).filter(Boolean).join(', ') || 'use Clubhouse';
    let what = actions;
    if (request.update) what = 'update Clubhouse';
    else if (request.deleteReview) what = 'delete the agents in the review';
    else if (request.remoteCreateReview) what = 'create a group project on this computer';
    else if (request.remoteProjectManagement) what = 'change projects on this computer';
    else if (request.browserEvaluateReview) what = 'run code on the reviewed browser page';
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
    notices.push({ key: `grant:${request.requestId}`, line: `${noticeWaiting(request.agentId)} for approval to ${what}. ${effect} ${TAP_LOCATION}` });
  }
  for (const runtime of chatRuntimes()) {
    for (const request of runtime.listPendingPermissions()) {
      if (voiceIneligibility(true, request, agentRoots(runtime.agentId)) === null) continue;
      const tool = request.toolName ?? '';
      const what = tool === 'Bash' || tool === 'commandExecution' ? 'run a command'
        : CLAUDE_EDIT_TOOLS.has(tool) || tool === 'fileChange' ? 'change files' : 'use a tool or change its access';
      notices.push({ key: `chat:${runtime.agentId}:${request.requestId}`, line: `${noticeWaiting(runtime.agentId)} for approval to ${what}. Allowing it lets the agent do that with the access shown on the card. Review the full request before choosing. ${TAP_LOCATION}` });
    }
    for (const requestId of runtime.getPendingSnapshot().pendingQuestionIds) {
      notices.push({ key: `question:${runtime.agentId}:${requestId}`, line: `${noticeWaiting(runtime.agentId)} for an answer to a question. Review and answer it on the call screen or in Needs you. A spoken yes cannot answer this one.` });
    }
  }
  for (const request of listPending()) {
    // Chat permissions are mirrored into the Annex queue too. Their classification
    // and speech above are authoritative; the mirror is never a second terminal ask.
    if (getAgentRuntime(request.agentId) instanceof ChatAgentRuntime) continue;
    notices.push({ key: `terminal:${request.requestId}`, line: `${noticeWaiting(request.agentId)} for permission in its terminal. Review the request in Needs you and answer it on screen. A spoken yes cannot approve it.` });
  }
  for (const { requestId, request } of listDisposeRequests()) {
    notices.push({ key: `dispose:${requestId}`, line: `${noticeWaiting(request.orchestratorId)} for approval to remove ${noticeAgent(request.helperId)}. Approving removes the helper and its worktree after the checks on screen. ${TAP_LOCATION}` });
  }
  for (const request of listStartRequests()) {
    notices.push({ key: `start:${request.requestId}`, line: `${noticeWaiting(request.orchestratorId)} for approval to start a helper. Approving creates and starts the helper with the setup shown on screen. Review it in Needs you or the agent's Helpers card. A spoken yes cannot approve it.` });
  }
  return notices;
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
    const roots = agentRoots(runtime.agentId);
    for (const request of runtime.listPendingPermissions()) {
      if (voiceIneligibility(true, request, roots) !== null) continue;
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
  const offChat = onChatEvent((event) => {
    if (event.type === 'permission_request' || event.type === 'permission_resolved' || event.type === 'question' || event.type === 'question_resolved' || event.type === 'session_ended') listener();
  });
  const offGrants = onGrantRequestsChanged(() => listener());
  const offTerminal = onChange(listener);
  const offDispose = onDisposeRequestsChanged(() => listener());
  const offStart = onStartRequestsChanged(() => listener());
  return () => { offChat(); offGrants(); offTerminal(); offDispose(); offStart(); };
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
  if (!request || !option || voiceIneligibility(true, request, agentRoots(binding.agentId)) !== null
    || voiceApprovalFingerprint(binding.agentId, request) !== binding.fingerprint) return 'stale';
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
