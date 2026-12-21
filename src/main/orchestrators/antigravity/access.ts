/**
 * Antigravity access mapping (#3791), from the CLI reference
 * (https://antigravity.google/docs/cli/reference/ and /cli/modes/, checked
 * against `agy --help` on 1.5.25, 2026-12-04):
 *
 * - Plan: `--mode plan`
 * - Ask first: session-only `--settings {"agentMode":""}` (explicit default)
 * - Auto-accept edits: `--mode accept-edits`
 * - Full access: explicit default plus `--dangerously-skip-permissions`
 * - Auto: not offered. `--mode auto` needs the terminal sandbox, a minimum
 *   version per platform and a non-business account; without evidence for
 *   all three the CLI would silently run in default mode instead, so a start
 *   at Auto is refused rather than mislabelled.
 *
 * Since 1.5.7, omitting agentMode starts in Auto where available. The CLI's
 * --mode flag only documents non-default modes; --settings selects the
 * documented empty-string default without changing any saved settings.
 * Full access pins that base mode too; skip-permissions is an independent
 * override across execution modes, rather than agy's Auto classifier.
 *
 * The person's own `permissions` rules in their Antigravity settings still
 * apply on top (Deny > Ask > Allow); Clubhouse never edits them.
 */

import type { PermissionLevel } from '../../../shared/chat/capabilities';
import { accessFromLegacy } from '../../../shared/agent-access';
import type { SpawnOpts } from '../types';

export class AntigravityAccessError extends Error { readonly telemetryName = 'AntigravityAccessError'; }

/** The level a terminal launch starts at, from `access` or the legacy free-agent pair. */
export function antigravityStartLevel(opts: Pick<SpawnOpts, 'access' | 'freeAgentMode' | 'permissionMode'>): PermissionLevel {
  if (opts.access) return opts.access;
  // The legacy pair: skip-all is Full access, anything else is Auto, which is
  // refused like an explicit Auto rather than quietly started lower.
  return accessFromLegacy(opts.freeAgentMode, opts.permissionMode);
}

/** The start flags for a level. Throws for a level Antigravity can't start at. */
export function antigravityAccessArgs(level: PermissionLevel): string[] {
  switch (level) {
    case 'plan': return ['--mode', 'plan'];
    case 'ask': return ['--settings', '{"agentMode":""}'];
    case 'auto_edit': return ['--mode', 'accept-edits'];
    case 'full_access': return ['--settings', '{"agentMode":""}', '--dangerously-skip-permissions'];
    case 'auto':
      throw new AntigravityAccessError('Antigravity agents cannot start at Auto yet. Choose Auto-accept edits or Full access.');
  }
}
