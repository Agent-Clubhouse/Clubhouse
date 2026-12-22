/**
 * Plain-language reason for a Claude Code permission ask (#4791).
 *
 * Claude Code sends why it asked on `can_use_tool`: a category
 * (`decision_reason_type`), sometimes a closed-set code
 * (`decision_reason_code`) and its own sentence (`decision_reason`). Some
 * checks ask even in bypassPermissions (Full access), for example its
 * dangerous-removal check on a shell command it could not parse with
 * certainty. Clubhouse shows the reason and never allows anything from it; an
 * unattended helper's ask is denied with it (chat-runtime.ts).
 */

import type { ChatEventDataMap, PermissionReason } from '../../../shared/chat';

/** Longest provider text kept on the card and in logs. */
export const PERMISSION_REASON_MAX = 500;

export interface ClaudeReasonFields {
  decisionReason?: string;
  decisionReasonType?: string;
  decisionReasonCode?: string;
  classifierApprovable?: boolean;
}

/** Codes with their own wording; anything else falls back to the type's. */
const CODE_SUMMARY: Record<string, string> = {
  wide_removal: 'Claude Code stopped this command because it could delete a top-level folder, such as your home folder',
  outside_reads_blocked: 'Claude Code stopped this because it reads outside the folders this agent may read',
  org_ask_ceiling: "Your organization's Claude Code settings require approval for this tool",
  classifier_transcript_too_long: "Claude Code's auto mode check could not review this, so it asks you instead",
  call_got_no_result: 'This call got no result the first time; allowing sends it again',
};

const TYPE_SUMMARY: Record<string, string> = {
  safetyCheck: "Claude Code's safety check asks about this in every permission mode, Full access included",
  subcommandResults: 'Claude Code asks about part of this command',
  rule: 'A permission rule in your Claude Code settings asks about this',
  hook: 'A hook in your Claude Code settings asks about this',
  classifier: "Claude Code's auto mode check flagged this",
  workingDir: 'This reaches outside the folders this agent works in',
  sandboxOverride: 'This needs to run outside the sandbox',
  mode: "The agent's permission mode asks about this",
};

/** Types whose asks Claude Code keeps in bypass mode. */
const KEPT_IN_BYPASS = new Set(['safetyCheck']);

function bounded(text: string | undefined): string | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  return t.length > PERMISSION_REASON_MAX ? `${t.slice(0, PERMISSION_REASON_MAX - 1)}…` : t;
}

/** The reason to show and log, or undefined when the CLI gave none. */
export function claudePermissionReason(fields: ClaudeReasonFields): PermissionReason | undefined {
  const detail = bounded(fields.decisionReason);
  const type = fields.decisionReasonType;
  const code = fields.decisionReasonCode;
  // An empty category or code is one the CLI sent, not an absent one: kept, so isCliOwnCheck refuses it.
  if (!detail && type === undefined && code === undefined) return undefined;
  const summary = (code ? CODE_SUMMARY[code] : undefined) ?? (type ? TYPE_SUMMARY[type] : undefined) ?? detail ?? 'Claude Code asks for approval';
  // A safety check nested in a compound command arrives as subcommandResults.
  const kept = (type !== undefined && KEPT_IN_BYPASS.has(type)) || code === 'wide_removal';
  return {
    summary,
    ...(detail && detail !== summary && { detail }),
    ...(type !== undefined && { type }),
    ...(code !== undefined && { code }),
    ...(fields.classifierApprovable !== undefined && { classifierApprovable: fields.classifierApprovable }),
    ...(kept && { keptInFullAccess: true }),
  };
}

/** One line for the card: the summary, then the CLI's own sentence when it adds something. */
export function permissionReasonText(reason: PermissionReason): string {
  return reason.detail ? `${reason.summary}. ${reason.detail}` : reason.summary;
}

/** Why the CLI asked, for an automatic denial, from the event alone: a driver's `permissionReasonText` has it uncut. */
export function permissionDenialReason(ask: Pick<ChatEventDataMap['permission_request'], 'reason' | 'description'>): string | undefined {
  return ask.reason?.detail ?? (ask.reason ? permissionReasonText(ask.reason) : bounded(ask.description));
}

/**
 * Whether the CLI says outright that the ask is only its own safety check:
 * the `safetyCheck` category, or its `wide_removal` code with no category.
 * Everything else is a person's to answer: a rule, hook or policy someone set
 * up, `other`, a category or code Clubhouse doesn't know, and a compound
 * command (`subcommandResults`, whatever its code), whose parts the CLI
 * doesn't list, so one may have matched such a rule.
 */
export function isCliOwnCheck(reason: PermissionReason | undefined): boolean {
  if (!reason || (reason.code !== undefined && reason.code !== 'wide_removal')) return false;
  return reason.type === undefined ? reason.code === 'wide_removal' : KEPT_IN_BYPASS.has(reason.type);
}

/** A category fit to log for any tool: a known one, else `unknown`. The CLI's value can be any string. */
export function loggableReasonType(type: string | undefined): string | undefined {
  return type === undefined ? undefined : Object.prototype.hasOwnProperty.call(TYPE_SUMMARY, type) ? type : 'unknown';
}
