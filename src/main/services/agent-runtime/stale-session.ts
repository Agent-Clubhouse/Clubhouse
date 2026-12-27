/**
 * Resuming a CLI session that no longer exists (#2086): the CLI says so and
 * exits. Clubhouse must not keep resuming that id, and must not save one it
 * made up in its place. Keep detection and notices here so the
 * runtime can report a failed start without loading durable configuration.
 */
import { stripVTControlCharacters } from 'util';
import type { ChatRuntimeNotice } from './chat-spawn';

/**
 * What each CLI prints when asked to resume a session it doesn't have.
 * Codex: `no rollout found for thread id <id>` (app-server) or `No saved
 * session found with ID <id>` (TUI). Claude Code: `No conversation found with
 * session ID: <id>`. Copilot and the generic forms cover the rest.
 */
const SESSION_NOT_FOUND = [
  /no rollout found/i,
  /no saved session found/i,
  /no conversation found/i,
  /\b(?:session|conversation|thread)\b[^\n]{0,60}\b(?:not found|does not exist|doesn't exist|no longer exists)\b/i,
];

/** True when CLI output or an error message says the session to resume doesn't exist. */
export function isSessionNotFound(text: string | undefined | null): boolean {
  if (!text) return false;
  const plain = stripVTControlCharacters(text);
  return SESSION_NOT_FOUND.some((re) => re.test(plain));
}

/** The last chat start error per agent, for the terminal fallback to read. */
const chatStartFailures = new Map<string, string>();

/**
 * Record why a chat start failed, so the terminal fallback can tell a dead
 * session from other errors. A driver that said the session is gone wins over
 * a later driver's vaguer error (#4619): losing the first answer sent the wake
 * to a terminal resume of a session that doesn't exist.
 */
export function noteChatStartFailure(agentId: string, error: string): void {
  if (isSessionNotFound(chatStartFailures.get(agentId)) && !isSessionNotFound(error)) return;
  chatStartFailures.set(agentId, error);
}

/** Read and forget the agent's last chat start error. */
export function takeChatStartFailure(agentId: string): string | undefined {
  const error = chatStartFailures.get(agentId);
  chatStartFailures.delete(agentId);
  return error;
}

/**
 * A session can also open fine and then fail every turn (#3240): resuming it
 * works, so the checks above never see it. After this many turns in a row
 * fail on one native session, the caller quarantines it.
 */
export const REPEATED_TURN_FAILURES = 3;

/**
 * Turn errors that say nothing about the session's history: a fresh session
 * would hit them too (login, billing, rate limits, a slow reply, a provider
 * outage or no network, a model that isn't offered, or an empty response), so they
 * never count toward quarantine.
 */
const NOT_THE_SESSION: ReadonlySet<string> = new Set(['auth_required', 'account_issue', 'hook_denied', 'rate_limited', 'rpc_timeout', 'service_unavailable', 'model_not_found', 'empty_response']);

/** True when a turn error counts toward quarantining its session. */
export function countsTowardQuarantine(code: string | undefined, willRetry?: boolean): boolean {
  return !willRetry && !NOT_THE_SESSION.has(code ?? 'unknown');
}

/** Notices for an agent's next chat start, such as "started fresh" (#3240), written into its new session. */
const nextStartNotices = new Map<string, ChatRuntimeNotice[]>();

/** Write `notice` into the agent's chat when it next starts. */
export function noteNextStartNotice(agentId: string, notice: ChatRuntimeNotice): void {
  const list = nextStartNotices.get(agentId) ?? [];
  if (!list.some((n) => n.code === notice.code && n.message === notice.message)) list.push(notice);
  nextStartNotices.set(agentId, list);
}

/** Read and forget the notices for the agent's next start. */
export function takeNextStartNotices(agentId: string): ChatRuntimeNotice[] {
  const list = nextStartNotices.get(agentId) ?? [];
  nextStartNotices.delete(agentId);
  return list;
}
