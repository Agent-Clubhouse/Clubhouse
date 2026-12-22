/**
 * Voice approvals on a live call, behind voiceDispatcher and its own opt-in,
 * Spoken approvals (voiceSpokenApprovals, off unless saved true).
 *
 * The one place a voice call can allow anything. Only the voice consent
 * arbiter (voice/consent-arbiter.ts) imports this module, and it calls
 * approveByVoice only after the person's own microphone transcript said a
 * clear yes to the question this module wrote. voice-approval-boundary.test.ts
 * pins that: no other voice file imports or names it.
 *
 * What voice can answer: a tool-permission prompt a local chat agent's CLI
 * raised (the Dispatcher, its helpers, project agents), with that prompt's
 * own allow_once option, through ChatAgentRuntime.respondPermission: the
 * same answer-once path a tap uses. There is no judgement about what the
 * request does; voice is one more way to answer the prompt the CLI already
 * raised, and every gate after it (the CLI's own, the host's) still applies.
 * A prompt falls back to tap only when it can't be read back in full
 * (voiceApprovalKind: too long, characters speech can't carry, a secret, no
 * single target), when its contract isn't supported (Codex stdin, another
 * environment, network prompts, file changes without a file list), or when it
 * has no allow_once option. Never voice-answerable: Clubhouse's own approvals
 * (grant, start and dispose requests), approvals owned by another computer,
 * and PTY hook prompts.
 *
 * The read-back names the operation and its target, and everything else the
 * request carries that changes what is agreed to (outside the sandbox, in the
 * background, the CLI's reason, a tool's inputs as key and value); an input
 * it can't say sends the prompt to tap. Then a two-word code from the
 * request's fingerprint. "Exactly" is word for word: the arbiter compares
 * the voice's transcript with punctuation set aside. The code helps a listener tell two requests
 * apart; it can collide, so the full fingerprint is what binds the answer,
 * including fields the read-back doesn't say. The secret screening below is
 * best effort: it keeps known secret shapes out of speech, nothing more.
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
import { getSettings as getExperimentalSettings } from './experimental-settings';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { VOICE_DISPATCHER_FLAG, VOICE_SPOKEN_APPROVALS_FLAG } from '../../shared/voice';
import { appLog } from './log-service';
import { containsSecretToken, isSecretKey, redactSecretValues } from '../telemetry/diag-redaction';
import { onGrantRequestsChanged } from './grant-requests';
import { onChange } from './annex-permission-queue';
import { onDisposeRequestsChanged } from './helper-dispose-requests';
import { onStartRequestsChanged } from './helper-start-requests';
import { CLAUDE_EDIT_TOOLS, SPOKEN_DETAIL_MAX, agentLabel, agentRoots, listPersonAsks } from './person-asks';

const NS = 'voice:approve';

/** One request voice may ask about. */
export interface VoiceApprovalItem {
  agentId: string;
  requestId: string;
  toolName: string;
  /** The one explicit question the voice speaks. It ends with the spoken code. */
  question: string;
  /** Changes if anything the person would be agreeing to changes. */
  fingerprint: string;
  /** Two words from the fingerprint, read back in the question. A hint for the listener: it can collide; the fingerprint binds. */
  code: string;
  createdAt: number;
}

export interface VoiceApprovalBinding {
  agentId: string;
  requestId: string;
  fingerprint: string;
}

/** When the read-back and the answer happened. Never the person's words: the receipt records the decision, not what was said. */
export interface VoiceApprovalEvidence {
  askedAt: number;
  questionSpokenEndAt: number;
}

export type VoiceApprovalOutcome = 'approved' | 'stale' | 'off';

/**
 * How a request is read back: a command run, a file edit, or any other tool
 * call (said by its tool name and the CLI's own title for it).
 */
export type VoiceApprovalKind = 'command' | 'edit' | 'tool';
/**
 * Characters a spoken line can't carry faithfully (text to speech drops or
 * renames them). A request whose read-back would need any of them falls back
 * to tap: a read-back limitation, not a judgement about the request.
 */
const UNSPEAKABLE = /[`*_|<>{}[\]\r\n\\$;&~]/;
/** Printable ASCII only: a homoglyph, zero-width, bidi or Unicode space can't be read back faithfully. */
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;
/** What a path may contain to be read out as it is. */
const SPEAKABLE_PATH = /^[A-Za-z0-9 ._/-]+$/;
/** A tool name, once split into words at _ __ - : . and /. */
const TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;

function inputOf(r: PendingPermissionRequest): Record<string, unknown> {
  return r.rawInput && typeof r.rawInput === 'object' && !Array.isArray(r.rawInput) ? r.rawInput as Record<string, unknown> : {};
}

/**
 * Text that can be said in full, exactly: one short part, nothing stripped,
 * nothing redacted. Null when it can't. The SPOKEN_DETAIL_MAX cap is per part
 * (a command, a path, a title, a reason, a tool's whole input), not per line.
 */
function speakable(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > SPOKEN_DETAIL_MAX || !PRINTABLE_ASCII.test(text) || UNSPEAKABLE.test(text)) return null;
  if (redactSecretValues(text) !== text) return null;
  return text;
}

/**
 * A path as it is read back: relative to the first of the agent's roots (its
 * working directory, worktree or project) that contains it, else in full.
 * Null when it can't be said as it is.
 */
function spokenPath(file: string, cwd: string | undefined, roots: readonly string[]): string | null {
  const absolute = path.resolve(cwd ?? '/', file);
  let spoken = absolute.split(path.sep).join('/');
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), absolute);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) { spoken = rel.split(path.sep).join('/'); break; }
  }
  return spoken.length <= SPOKEN_DETAIL_MAX && SPEAKABLE_PATH.test(spoken) ? spoken : null;
}

/** "mcp__clubhouse__dispose_helper" → "mcp clubhouse dispose helper". */
function spokenToolName(tool: string): string | null {
  if (!TOOL_NAME.test(tool)) return null;
  return tool.split(/[_.:/-]+/).filter(Boolean).join(' ') || null;
}

export type VoiceApprovalShape = { kind: VoiceApprovalKind; spoken: string } | { tapOnly: string };

/**
 * What the read-back says this request does, or why it can't be read back
 * (it then falls back to tap). There is no judgement about the request's
 * effect: any agent permission prompt the CLI raised can be answered, with
 * the allow-once option it offers. `roots` are the asking agent's
 * directories, for saying paths short.
 */
export function voiceApprovalKind(r: PendingPermissionRequest, roots: readonly string[] = []): VoiceApprovalShape {
  // Voice answers only with the prompt's own allow-once option; it never makes one up.
  if (!allowOnce(r.options)) return { tapOnly: 'no allow-once option' };
  const shape = baseReadBack(r, roots);
  if ('tapOnly' in shape) return shape;
  // Why the CLI asked is part of what is agreed to: said, or tap.
  const why = spokenReason(r);
  if (why === null) return { tapOnly: 'read-back: the reason is too long or not speakable' };
  return why ? { kind: shape.kind, spoken: `${shape.spoken}, ${why}` } : shape;
}

/** Claude Bash input keys the read-back accounts for (description is the model's own note, bound by the fingerprint). */
const CLAUDE_BASH_KEYS: ReadonlySet<string> = new Set(['command', 'description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox']);
/** Codex commandExecution keys the read-back accounts for: ids and timing, what runs and where, and the allow-always proposals the allow-once answer doesn't take. */
const CODEX_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'kind', 'threadId', 'turnId', 'itemId', 'startedAtMs', 'approvalId', 'environmentId', 'reason', 'networkApprovalContext',
  'command', 'cwd', 'commandActions', 'proposedExecpolicyAmendment', 'proposedNetworkPolicyAmendments',
]);

/** "reason: <summary>[, <detail>]", '' when there is none, null when it can't be said. */
function spokenReason(r: PendingPermissionRequest): string | null {
  if (!r.reason) return '';
  const summary = speakable(r.reason.summary);
  if (!summary) return null;
  if (r.reason.detail === undefined || r.reason.detail.trim() === '' || r.reason.detail.trim() === summary) return `reason: ${summary}`;
  const detail = speakable(r.reason.detail);
  return detail ? `reason: ${summary}, ${detail}` : null;
}

function baseReadBack(r: PendingPermissionRequest, roots: readonly string[]): VoiceApprovalShape {
  const input = inputOf(r);
  const tool = r.toolName ?? '';
  const protocol = providerDescriptor(r.provider)?.voiceApprovalProtocol;
  const allRoots = [...(r.cwd ? [r.cwd] : []), ...roots];
  if (protocol === 'claude' && tool === 'Bash') {
    if (Object.keys(input).some((k) => !CLAUDE_BASH_KEYS.has(k))) return { tapOnly: 'read-back: an input it cannot say' };
    const command = speakable(input.command);
    if (!command) return { tapOnly: 'read-back: the command is too long or not speakable' };
    const outside = (input.dangerouslyDisableSandbox !== undefined && input.dangerouslyDisableSandbox !== false) || r.reason?.type === 'sandboxOverride';
    // A flag that isn't a plain boolean can't be read back as on or off.
    if (input.run_in_background !== undefined && typeof input.run_in_background !== 'boolean') return { tapOnly: 'read-back: an input it cannot say' };
    const background = input.run_in_background === true;
    return { kind: 'command', spoken: `${command}${outside ? ' outside the sandbox' : ''}${background ? ' in the background' : ''}` };
  }
  if (protocol === 'claude' && CLAUDE_EDIT_TOOLS.has(tool)) {
    const file = str(input.file_path) ?? str(input.notebook_path);
    // One file read back: an input that names a second one can't be said as one target.
    if (!file || otherPaths(input, file)) return { tapOnly: 'read-back: not one file' };
    const spoken = spokenPath(file, r.cwd, allRoots);
    return spoken ? { kind: 'edit', spoken } : { tapOnly: 'read-back: the path is too long or not speakable' };
  }
  if (protocol === 'codex' && tool === 'commandExecution') {
    // Unsupported contracts: stdin to a running command, another environment, or a network prompt say what runs, not what is asked.
    if (input.kind !== undefined && input.kind !== 'command') return { tapOnly: 'unsupported: not a command run' };
    if (input.environmentId !== undefined && input.environmentId !== null) return { tapOnly: 'unsupported: runs in another environment' };
    if (input.networkApprovalContext !== undefined && input.networkApprovalContext !== null) return { tapOnly: 'unsupported: a network access prompt' };
    if (Object.keys(input).some((k) => !CODEX_COMMAND_KEYS.has(k))) return { tapOnly: 'read-back: an input it cannot say' };
    const command = speakable(input.command);
    if (!command) return { tapOnly: 'read-back: the command is too long or not speakable' };
    // Codex's own reason for asking (also its description).
    let reason = '';
    if (input.reason !== undefined && input.reason !== null) {
      const said = speakable(input.reason);
      if (!said) return { tapOnly: 'read-back: the reason is too long or not speakable' };
      reason = `, reason: ${said}`;
    }
    const commandCwd = str(input.cwd);
    if (!commandCwd || (r.cwd !== undefined && path.resolve(r.cwd, commandCwd) === path.resolve(r.cwd))) return { kind: 'command', spoken: `${command}${reason}` };
    // Where it runs is part of what is asked.
    const where = spokenPath(commandCwd, r.cwd, allRoots);
    return where ? { kind: 'command', spoken: `${command} in folder ${where}${reason}` } : { tapOnly: 'read-back: the folder is too long or not speakable' };
  }
  // Its request names no files, so the read-back would have no target.
  if (protocol === 'codex' && tool === 'fileChange') return { tapOnly: 'unsupported: a file change without a file list' };
  // Any other tool: its name, the CLI's own title when that says more, and every input it was given.
  const name = spokenToolName(tool);
  if (!name) return { tapOnly: 'read-back: the tool name is not speakable' };
  let spoken = name;
  const title = r.title.trim();
  if (title !== tool && title !== name) {
    const said = speakable(title);
    if (!said) return { tapOnly: 'read-back: the title is too long or not speakable' };
    spoken = `${name}: ${said}`;
  }
  const args = spokenInput(r.rawInput);
  if (args === null) return { tapOnly: 'read-back: the input is too long, secret or not speakable' };
  if (args) spoken = `${spoken}, with ${args}`;
  // Codex's permissions prompt: its allow-once option grants for the rest of the turn, and that is said.
  if (protocol === 'codex' && allowOnce(r.options)?.optionId === 'grantForTurn') spoken = `${spoken}, for this turn`;
  return { kind: 'tool', spoken };
}

/**
 * A tool's input as "key value" pairs ("helper h", "network enabled true,
 * file System write /"), '' when it has none, null when it can't be said in
 * full: the same limits as any spoken text (speakable), so nothing is cut.
 * Never said, at any depth: a secret-named key (isSecretKey: token, secret,
 * password, api key, authorization, cookie, credential, private key, auth,
 * ...), a value the secret patterns would redact as that key's value, a
 * well-known token format, or a key or value with a comma (it would blur
 * where one pair ends). Any of those sends the prompt to tap.
 */
function spokenInput(raw: unknown): string | null {
  if (raw === undefined || raw === null) return '';
  const parts: string[] = [];
  const leaf = (value: string | number | boolean, rawKey: string): boolean => {
    const text = String(value);
    if (text.includes(',') || containsSecretToken(text)) return false;
    if (rawKey && redactSecretValues(`${rawKey}: ${text}`) !== `${rawKey}: ${text}`) return false;
    return true;
  };
  const walk = (value: unknown, key: string, rawKey: string): boolean => {
    if (value === undefined || value === null) return true;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      if (!leaf(value, rawKey)) return false;
      parts.push(key ? `${key} ${String(value)}` : String(value));
      return true;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) return true;
      if (!value.every((v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && leaf(v, rawKey))) return false;
      parts.push(`${key ? `${key} ` : ''}${value.map(String).join(' and ')}`);
      return true;
    }
    if (typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>).every(([k, v]) => {
        // A secret-named key is never said; a key with a comma would blur where one pair ends.
        if (isSecretKey(k) || k.includes(',')) return false;
        // Field names are said as words: file_path is "file path", fileSystem is "file System".
        const word = k.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
        return !!word && walk(v, key ? `${key} ${word}` : word, k);
      });
    }
    return false;
  };
  if (!walk(raw, '', '')) return null;
  if (parts.length === 0) return '';
  return speakable(parts.join(', '));
}

/** Whether an edit's input names a file other than `file` (both path keys, or MultiEdit entries with their own). */
function otherPaths(input: Record<string, unknown>, file: string): boolean {
  if (input.file_path !== undefined && input.notebook_path !== undefined) return true;
  const edits = input.edits;
  if (edits === undefined) return false;
  if (!Array.isArray(edits)) return true;
  return edits.some((e) => {
    if (!e || typeof e !== 'object') return true;
    const own = (e as Record<string, unknown>).file_path ?? (e as Record<string, unknown>).notebook_path;
    return own !== undefined && own !== file;
  });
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
    rawInput: r.rawInput ?? null, subagentId: r.subagentId ?? null, toolCallId: r.toolCallId ?? null, reason: r.reason ?? null,
    options: r.options.map((o) => [o.optionId, o.kind, o.label]),
  })).digest('hex');
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** What will happen, as read back: "run npm test", "edit src/index.ts", "use mcp clubhouse dispose helper". Only for an eligible request. */
function actionOf(r: PendingPermissionRequest, roots: readonly string[]): string {
  const shape = voiceApprovalKind(r, roots);
  if ('tapOnly' in shape) return 'do something';
  if (shape.kind === 'command') return `run ${shape.spoken}`;
  if (shape.kind === 'edit') return `${r.toolName === 'Write' ? 'write' : 'edit'} ${shape.spoken}`;
  return `use ${shape.spoken}`;
}

/** Plain, distinct, easy to say and to transcribe. 64 words: a two-word code carries 12 bits of the fingerprint. */
const CODE_WORDS: readonly string[] = [
  'amber', 'anchor', 'apple', 'arrow', 'autumn', 'badger', 'basket', 'beacon', 'birch', 'bison', 'canyon', 'carbon', 'cedar', 'cobalt',
  'comet', 'copper', 'coral', 'cotton', 'dolphin', 'ember', 'falcon', 'fern', 'forest', 'garnet', 'ginger', 'granite', 'harbor', 'hazel',
  'helmet', 'indigo', 'island', 'jasper', 'kettle', 'lagoon', 'lantern', 'lemon', 'linen', 'maple', 'marble', 'meadow', 'mango', 'nickel',
  'orbit', 'otter', 'paddle', 'pebble', 'pepper', 'pillow', 'quartz', 'rabbit', 'raven', 'river', 'saddle', 'salmon', 'silver', 'sparrow',
  'summit', 'thistle', 'timber', 'tulip', 'velvet', 'violet', 'walnut', 'willow',
];

/** Two words from the fingerprint's first 12 bits. */
export function voiceApprovalCode(fingerprint: string): string {
  const n = Number.parseInt(fingerprint.slice(0, 3), 16);
  if (!Number.isInteger(n) || n < 0) return 'unknown';
  return `${CODE_WORDS[(n >> 6) & 63]} ${CODE_WORDS[n & 63]}`;
}

/** The one explicit question, built by the app from the request, with its code read back. */
export function voiceApprovalQuestion(agentId: string, r: PendingPermissionRequest): string {
  const { self, who, project } = agentLabel(agentId);
  const code = voiceApprovalCode(voiceApprovalFingerprint(agentId, r));
  return `${self ? 'I want' : `${who} wants`} to ${actionOf(r, agentRoots(agentId))}${project ? ` in ${project}` : ''}, check code ${code}. Should I allow it?`;
}

/** Read-only speech for requests that can only be answered on screen. No binding or answer capability. */
export interface VoiceTapNotice { key: string; line: string }

/** Every local tap-only request, described without tool names, arguments, ids or grant slugs (person-asks.ts). */
export function listVoiceTapNotices(): VoiceTapNotice[] {
  if (!spokenApprovalsAllowed() || openCalls.size === 0) return [];
  // A chat request the voice may ask about gets its question instead of a tap notice.
  return listPersonAsks((agentId, request) => voiceIneligibility(true, request, agentRoots(agentId)) === null)
    .map(({ key, line }) => ({ key, line }));
}

const _SPOKEN_APPROVALS_READ = 'voiceSpokenApprovals' satisfies typeof VOICE_SPOKEN_APPROVALS_FLAG;

/**
 * Voice on (graduated: on unless saved off) AND Spoken approvals on (only a saved true).
 * Checked here as well as where a call is wired, so nothing answers by voice while it is off.
 */
function spokenApprovalsAllowed(): boolean {
  const flags = getExperimentalSettings();
  return isGraduatedFlagOn(flags, VOICE_DISPATCHER_FLAG) && flags.voiceSpokenApprovals === true;
}

/**
 * Calls that may approve by voice: each open is its own epoch (a handle), so
 * a closed call can't answer even if a new call reuses its session id. Opened
 * and closed only by the arbiter.
 */
const openCalls = new Set<VoiceApprovalCall>();

export interface VoiceApprovalCall {
  readonly sessionId: string;
  close(): void;
}

/** A live call on this computer starts listening for approvals. Closed when the call ends. */
export function openVoiceApprovalCall(sessionId: string): VoiceApprovalCall {
  const call: VoiceApprovalCall = Object.freeze({
    sessionId,
    close: () => { openCalls.delete(call); },
  });
  openCalls.add(call);
  return call;
}

function chatRuntimes(): ChatAgentRuntime[] {
  return listChatRuntimes().filter((r): r is ChatAgentRuntime => r instanceof ChatAgentRuntime);
}

/** Every voice-approvable request on this computer, oldest first. Empty when voice approvals are off. */
export function listVoiceApprovals(): VoiceApprovalItem[] {
  if (!spokenApprovalsAllowed() || openCalls.size === 0) return [];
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
        code: voiceApprovalCode(voiceApprovalFingerprint(runtime.agentId, request)),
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

/**
 * Allow the bound request (the one read back, held to its fingerprint) with
 * its own allow-once option, once. Everything is checked again here; on any
 * difference nothing is answered and 'stale' comes back.
 */
export async function approveByVoice(call: VoiceApprovalCall, binding: VoiceApprovalBinding, evidence: VoiceApprovalEvidence): Promise<VoiceApprovalOutcome> {
  // The receipt: the binding, the decision and its source, then (separately) what came of it. Never the person's words,
  // the command or file, or anything the model said. "answered" is the permission answered, not the work done.
  const receipt = {
    requestId: binding.requestId,
    agentId: binding.agentId,
    fingerprint: binding.fingerprint.slice(0, 12),
    code: voiceApprovalCode(binding.fingerprint),
    decision: 'allow_once',
    source: 'voice',
    askedAt: evidence.askedAt,
    questionSpokenEndAt: evidence.questionSpokenEndAt,
    decidedAt: Date.now(),
  };
  appLog(NS, 'info', 'Voice approval attempted', { meta: receipt });
  const settled = (outcome: 'answered' | 'stale' | 'off' | 'failed', extra: Record<string, unknown> = {}): void => {
    appLog(NS, 'info', 'Voice approval settled', { meta: { requestId: binding.requestId, agentId: binding.agentId, fingerprint: receipt.fingerprint, outcome, at: Date.now(), ...extra } });
  };
  if (!spokenApprovalsAllowed() || !openCalls.has(call)) { settled('off'); return 'off'; }
  const current = listVoiceApprovals()[0];
  if (!current || current.agentId !== binding.agentId || current.requestId !== binding.requestId || current.fingerprint !== binding.fingerprint) { settled('stale'); return 'stale'; }
  const runtime = getAgentRuntime(binding.agentId);
  if (!(runtime instanceof ChatAgentRuntime)) { settled('stale'); return 'stale'; }
  const request = runtime.listPendingPermissions().find((r) => r.requestId === binding.requestId);
  const option = request ? allowOnce(request.options) : undefined;
  if (!request || !option || voiceIneligibility(true, request, agentRoots(binding.agentId)) !== null
    || voiceApprovalFingerprint(binding.agentId, request) !== binding.fingerprint) { settled('stale'); return 'stale'; }
  // Everything above and the runtime's claim (respondPermission up to its first await) run in one synchronous step:
  // nothing can change the request, its options, the opt-in or the call in between.
  const stopWatching = watchExecution(binding, request.toolCallId);
  try {
    // The runtime's answer-once guard: a tap that already answered makes this throw, and nothing is allowed twice.
    await runtime.respondPermission(binding.requestId, option.optionId, undefined, 'voice');
  } catch (err) {
    // telemetry-exempt: logged by kind in the settlement; the request was answered elsewhere or closed, and the tap still works.
    stopWatching();
    settled('failed', { kind: err instanceof Error ? err.name : typeof err });
    return 'stale';
  }
  settled('answered');
  return 'approved';
}

/** How long the receipt waits to see the allowed tool call finish before logging it as not observed. */
const EXECUTION_WATCH_MS = 30 * 60_000;

/**
 * The receipt's third part: whether the allowed operation then ran, from the
 * tool call's own final status (completed, failed or cancelled). Not observed
 * when the CLI gave no tool call id, the session ended first, or it took
 * longer than EXECUTION_WATCH_MS. Logs the status only, never output.
 */
function watchExecution(binding: VoiceApprovalBinding, toolCallId: string | undefined): () => void {
  let done = false;
  const log = (executed: 'completed' | 'failed' | 'cancelled' | 'not observed'): void => {
    if (done) return;
    done = true;
    off();
    clearTimeout(timer);
    appLog(NS, 'info', 'Voice approval executed', { meta: { requestId: binding.requestId, agentId: binding.agentId, fingerprint: binding.fingerprint.slice(0, 12), executed, at: Date.now() } });
  };
  const off = onChatEvent((event) => {
    if (event.agentId !== binding.agentId) return;
    if (event.type === 'session_ended') { log('not observed'); return; }
    if (toolCallId === undefined || event.type !== 'tool_call_update' || event.data.toolCallId !== toolCallId) return;
    const status = event.data.status;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') log(status);
  });
  const timer = setTimeout(() => log('not observed'), toolCallId === undefined ? 0 : EXECUTION_WATCH_MS);
  timer.unref?.();
  // Stopped without a log when the answer itself failed: nothing was allowed.
  return () => { if (!done) { done = true; off(); clearTimeout(timer); } };
}

/** For tests. */
export function _resetVoiceApprovalCallsForTesting(): void {
  openCalls.clear();
}
