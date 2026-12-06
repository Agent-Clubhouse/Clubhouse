/**
 * Plain-language reason for a Claude Code permission ask (#4791).
 *
 * Claude Code sends why it asked on `can_use_tool`: a category
 * (`decision_reason_type`), sometimes a closed-set code
 * (`decision_reason_code`) and its own sentence (`decision_reason`). Some
 * checks ask even in bypassPermissions (Full access), for example its
 * dangerous-removal check on a shell command it could not parse with
 * certainty. Clubhouse shows the reason and decides nothing from it.
 */

import type { PermissionReason } from '../../../shared/chat';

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
  if (!detail && !type && !code) return undefined;
  const summary = (code && CODE_SUMMARY[code]) ?? (type && TYPE_SUMMARY[type]) ?? detail ?? 'Claude Code asks for approval';
  // A safety check nested in a compound command arrives as subcommandResults.
  const kept = (type !== undefined && KEPT_IN_BYPASS.has(type)) || code === 'wide_removal';
  return {
    summary,
    ...(detail && detail !== summary && { detail }),
    ...(type && { type }),
    ...(code && { code }),
    ...(fields.classifierApprovable !== undefined && { classifierApprovable: fields.classifierApprovable }),
    ...(kept && { keptInFullAccess: true }),
  };
}

/** One line for the card: the summary, then the CLI's own sentence when it adds something. */
export function permissionReasonText(reason: PermissionReason): string {
  return reason.detail ? `${reason.summary}. ${reason.detail}` : reason.summary;
}
