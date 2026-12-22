/**
 * Optional standardized helper closeout MCP tool (#5937 Phase 2).
 *
 * Allows a helper (for itself) or its direct parent orchestrator (for its own
 * direct helper) to write a bounded, scrubbed Markdown closeout report into
 * `<baseDir>/helper-evals/closeouts/<evalId>.md` — strictly outside any git
 * worktree. Strictly optional: `hand_off` and `dispose_helper` never require
 * or block on a closeout.
 */

import { registerGlobalTool } from '../tool-registry';
import { remoteAskOrigin } from '../ask-origin';
import { checkLocalOnlyTool } from '../grant-check';
import type { McpToolResult } from '../types';
import { currentRemoteCaller } from '../../annex-agent-calls';
import { agentRegistry } from '../../agent-registry';
import * as agentConfig from '../../agent-config';
import { listHelpersEverywhere, type HelperEntry } from '../../helper-index';
import { getHelperEvalsStore } from '../../helper-evals-store';
import { appLog } from '../../log-service';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import {
  HELPER_ARTIFACT_KINDS,
  HELPER_CLOSEOUT_MAX_ARTIFACTS,
  HELPER_CLOSEOUT_MAX_ITEM_CHARS,
  HELPER_CLOSEOUT_MAX_LIST_ITEMS,
  HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS,
  HELPER_CLOSEOUT_MAX_SUMMARY_CHARS,
  type HelperArtifactKind,
  type HelperArtifactRef,
  type HelperCloseoutInput,
  type HelperCloseoutReviewFeedback,
} from '../../../../shared/helper-evals';
import type { DurableAgentConfig } from '../../../../shared/types';

const ALLOWED_ARG_KEYS = new Set(['helper', 'summary', 'artifacts', 'learnings', 'gotchas', 'reviewFeedback']);

function textError(message: string): McpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function jsonResult(value: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function parseStringList(raw: unknown, field: string): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, error: `${field} must be an array of strings.` };
  if (raw.length > HELPER_CLOSEOUT_MAX_LIST_ITEMS) {
    return { ok: false, error: `${field} must have at most ${HELPER_CLOSEOUT_MAX_LIST_ITEMS} items.` };
  }
  const items: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return { ok: false, error: `Every item in ${field} must be a string.` };
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > HELPER_CLOSEOUT_MAX_ITEM_CHARS) {
      return { ok: false, error: `Each item in ${field} must be at most ${HELPER_CLOSEOUT_MAX_ITEM_CHARS} characters.` };
    }
    items.push(trimmed);
  }
  return { ok: true, value: items };
}

function parseArtifacts(raw: unknown): { ok: true; value?: HelperArtifactRef[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, error: 'artifacts must be an array of { kind, ref } objects.' };
  if (raw.length > HELPER_CLOSEOUT_MAX_ARTIFACTS) {
    return { ok: false, error: `artifacts must have at most ${HELPER_CLOSEOUT_MAX_ARTIFACTS} items.` };
  }
  const artifacts: HelperArtifactRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'Each artifact must be an object with kind and ref.' };
    }
    const obj = item as Record<string, unknown>;
    const extraKeys = Object.keys(obj).filter((k) => k !== 'kind' && k !== 'ref');
    if (extraKeys.length > 0) {
      return { ok: false, error: `Unexpected artifact key(s): ${extraKeys.join(', ')}.` };
    }
    if (typeof obj.kind !== 'string' || !(HELPER_ARTIFACT_KINDS as readonly string[]).includes(obj.kind)) {
      return { ok: false, error: `artifact.kind must be one of: ${HELPER_ARTIFACT_KINDS.join(', ')}.` };
    }
    if (typeof obj.ref !== 'string' || !obj.ref.trim() || obj.ref.trim().length > 500) {
      return { ok: false, error: 'artifact.ref must be a non-empty string (max 500 characters).' };
    }
    artifacts.push({ kind: obj.kind as HelperArtifactKind, ref: obj.ref.trim() });
  }
  return { ok: true, value: artifacts };
}

function parseReviewFeedback(raw: unknown): { ok: true; value?: HelperCloseoutReviewFeedback } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'reviewFeedback must be an object with optional rounds and notes.' };
  }
  const obj = raw as Record<string, unknown>;
  const extraKeys = Object.keys(obj).filter((k) => k !== 'rounds' && k !== 'notes');
  if (extraKeys.length > 0) {
    return { ok: false, error: `Unexpected reviewFeedback key(s): ${extraKeys.join(', ')}.` };
  }
  let rounds: number | undefined;
  if (obj.rounds !== undefined) {
    if (typeof obj.rounds !== 'number' || !Number.isSafeInteger(obj.rounds)
      || obj.rounds < 0 || obj.rounds > HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS) {
      return { ok: false, error: `reviewFeedback.rounds must be an integer between 0 and ${HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS}.` };
    }
    rounds = obj.rounds;
  }
  const notes = parseStringList(obj.notes, 'reviewFeedback.notes');
  if (notes.ok === false) return { ok: false, error: notes.error };
  return {
    ok: true,
    value: {
      ...(rounds !== undefined ? { rounds } : {}),
      ...(notes.value !== undefined ? { notes: notes.value } : {}),
    },
  };
}

function parseCloseoutArgs(
  args: Record<string, unknown>,
): { ok: true; helperRef?: string; input: HelperCloseoutInput } | { ok: false; error: string } {
  const unexpected = Object.keys(args).filter((k) => !ALLOWED_ARG_KEYS.has(k));
  if (unexpected.length > 0) {
    return { ok: false, error: `Unexpected argument(s): ${unexpected.join(', ')}.` };
  }
  let helperRef: string | undefined;
  if (args.helper !== undefined) {
    if (typeof args.helper !== 'string' || !args.helper.trim()) {
      return { ok: false, error: 'helper must be a non-empty string when provided.' };
    }
    helperRef = args.helper.trim();
  }
  if (typeof args.summary !== 'string' || !args.summary.trim()) {
    return { ok: false, error: 'Missing required argument: summary (must be a non-empty string).' };
  }
  if (args.summary.trim().length > HELPER_CLOSEOUT_MAX_SUMMARY_CHARS) {
    return { ok: false, error: `summary must be at most ${HELPER_CLOSEOUT_MAX_SUMMARY_CHARS} characters.` };
  }
  const artifacts = parseArtifacts(args.artifacts);
  if (artifacts.ok === false) return { ok: false, error: artifacts.error };
  const learnings = parseStringList(args.learnings, 'learnings');
  if (learnings.ok === false) return { ok: false, error: learnings.error };
  const gotchas = parseStringList(args.gotchas, 'gotchas');
  if (gotchas.ok === false) return { ok: false, error: gotchas.error };
  const reviewFeedback = parseReviewFeedback(args.reviewFeedback);
  if (reviewFeedback.ok === false) return { ok: false, error: reviewFeedback.error };

  return {
    ok: true,
    helperRef,
    input: {
      summary: args.summary.trim(),
      ...(artifacts.value !== undefined ? { artifacts: artifacts.value } : {}),
      ...(learnings.value !== undefined ? { learnings: learnings.value } : {}),
      ...(gotchas.value !== undefined ? { gotchas: gotchas.value } : {}),
      ...(reviewFeedback.value !== undefined ? { reviewFeedback: reviewFeedback.value } : {}),
    },
  };
}

/**
 * Authorize closeout target strictly to:
 * - the calling helper itself (when `helperRef` is omitted or names the caller), OR
 * - one of the caller's own direct helpers (`helper.parentAgentId === callerId`).
 */
async function resolveAuthorizedCloseoutTarget(
  callerId: string,
  callerProjectPath: string,
  helperRef: string | undefined,
): Promise<{ ok: true; target: DurableAgentConfig } | { ok: false; error: string }> {
  const callerConfig = await agentConfig.getDurableConfig(callerProjectPath, callerId);

  if (helperRef === undefined) {
    if (!callerConfig?.parentAgentId) {
      return {
        ok: false,
        error: 'write_helper_closeout without helper is only for helper agents. A direct parent must pass helper.',
      };
    }
    if (isDisposedAgent(callerConfig)) {
      return { ok: false, error: 'Cannot write a closeout for a disposed helper.' };
    }
    return { ok: true, target: callerConfig };
  }

  // Allow a helper to explicitly pass its own id or name.
  if (
    callerConfig?.parentAgentId
    && (helperRef === callerConfig.id || helperRef.toLowerCase() === callerConfig.name.toLowerCase())
  ) {
    if (isDisposedAgent(callerConfig)) {
      return { ok: false, error: 'Cannot write a closeout for a disposed helper.' };
    }
    return { ok: true, target: callerConfig };
  }

  // Otherwise, caller must be the direct parent of the named helper.
  const helpers = await listHelpersEverywhere(callerProjectPath, callerId, { includeDisposed: true });
  const directHelpers = helpers.filter((entry) => entry.config.parentAgentId === callerId);
  const byId = directHelpers.find((entry) => entry.config.id === helperRef);
  let matched: HelperEntry | undefined = byId;
  if (!matched) {
    const wanted = helperRef.toLowerCase();
    const byName = directHelpers.filter((entry) => entry.config.name.toLowerCase() === wanted);
    const live = byName.filter((entry) => !isDisposedAgent(entry.config));
    if (live.length === 1) matched = live[0];
    else if (live.length > 1) {
      return { ok: false, error: `More than one of your helpers is named "${helperRef}". Use its id.` };
    } else if (byName.length === 1) {
      matched = byName[0];
    }
  }

  if (!matched) {
    return {
      ok: false,
      error: `"${helperRef}" is not one of your direct helpers. Only a helper itself or its direct parent may write a closeout.`,
    };
  }
  if (isDisposedAgent(matched.config)) {
    return { ok: false, error: `Cannot write a closeout for disposed helper "${matched.config.name}".` };
  }
  return { ok: true, target: matched.config };
}

export async function writeHelperCloseoutTool(
  callerId: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const refusal = checkLocalOnlyTool('write_helper_closeout', !!(currentRemoteCaller() || remoteAskOrigin()));
  if (refusal) return textError(refusal);
  const parsed = parseCloseoutArgs(args);
  if (parsed.ok === false) return textError(parsed.error);

  const registration = agentRegistry.get(callerId);
  if (!registration) {
    return textError('Clubhouse could not find the project you are running in.');
  }

  const auth = await resolveAuthorizedCloseoutTarget(callerId, registration.projectPath, parsed.helperRef);
  if (auth.ok === false) return textError(auth.error);

  try {
    const result = await getHelperEvalsStore().writeCloseout(auth.target.id, parsed.input);
    appLog('core:orchestration', 'info', 'Helper closeout written', {
      meta: {
        callerId,
        helperId: auth.target.id,
        evalId: result.evalId,
        bytes: result.bytes,
        redactionCount: result.redactionCount,
      },
    });
    return jsonResult({
      status: 'written',
      evalId: result.evalId,
      helperId: result.helperId,
      file: result.file,
      writtenAtMs: result.writtenAtMs,
      bytes: result.bytes,
      redactionCount: result.redactionCount,
      artifactCount: result.artifactCount,
      reviewRounds: result.reviewRounds,
    });
  } catch (err) {
    // telemetry-exempt: log only fixed content-free metadata; never export closeout content or local paths
    appLog('core:orchestration', 'warn', 'Helper closeout write failed', {
      meta: { callerId, helperId: auth.target.id, handled: true },
    });
    const message = err instanceof Error ? err.message : 'Unable to write helper closeout';
    return textError(`write_helper_closeout failed: ${message}`);
  }
}

export function registerHelperCloseoutTool(): void {
  registerGlobalTool(
    'write_helper_closeout',
    {
      description:
        'Optional: write a concise, sanitized Markdown closeout report for a helper (stored strictly in Clubhouse local app data, never inside a git worktree). ' +
        'Callable by a helper for itself (omit helper) or by its direct parent orchestrator for its own direct helper (pass helper). ' +
        'Strictly optional and never required for hand_off or dispose_helper; capped at 16 KiB UTF-8 after secret and local-path scrubbing.',
      inputSchema: {
        type: 'object',
        properties: {
          helper: {
            type: 'string',
            description: 'Optional helper id or name when a direct parent writes a closeout for its own helper. Omit when a helper writes its own closeout.',
          },
          summary: {
            type: 'string',
            minLength: 1,
            maxLength: HELPER_CLOSEOUT_MAX_SUMMARY_CHARS,
            description: 'Concise outcome summary (required, max 2000 characters).',
          },
          artifacts: {
            type: 'array',
            maxItems: HELPER_CLOSEOUT_MAX_ARTIFACTS,
            items: {
              type: 'object',
              properties: {
                kind: {
                  type: 'string',
                  enum: [...HELPER_ARTIFACT_KINDS],
                  description: 'Artifact reference kind.',
                },
                ref: {
                  type: 'string',
                  maxLength: 500,
                  description: 'Scrubbed URL, commit SHA, branch name, or repo-relative path (never an absolute local path).',
                },
              },
              required: ['kind', 'ref'],
            },
            description: 'Optional links and artifacts (max 20 items).',
          },
          learnings: {
            type: 'array',
            maxItems: HELPER_CLOSEOUT_MAX_LIST_ITEMS,
            items: { type: 'string', maxLength: HELPER_CLOSEOUT_MAX_ITEM_CHARS },
            description: 'Optional bulleted learnings (max 10 items, 400 characters each).',
          },
          gotchas: {
            type: 'array',
            maxItems: HELPER_CLOSEOUT_MAX_LIST_ITEMS,
            items: { type: 'string', maxLength: HELPER_CLOSEOUT_MAX_ITEM_CHARS },
            description: 'Optional bulleted pitfalls or environment quirks (max 10 items, 400 characters each).',
          },
          reviewFeedback: {
            type: 'object',
            properties: {
              rounds: {
                type: 'number',
                minimum: 0,
                maximum: HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS,
                description: 'Optional number of review rounds (non-negative integer).',
              },
              notes: {
                type: 'array',
                maxItems: HELPER_CLOSEOUT_MAX_LIST_ITEMS,
                items: { type: 'string', maxLength: HELPER_CLOSEOUT_MAX_ITEM_CHARS },
                description: 'Optional review feedback notes (max 10 items, 400 characters each).',
              },
            },
            description: 'Optional structured review feedback.',
          },
        },
        required: ['summary'],
      },
    },
    (agentId, args) => writeHelperCloseoutTool(agentId, args),
    {
      group: 'agentDelivery',
      grant: {
        actions: ['agent.read'],
        target: 'agent_arg',
        from: { args: ['helper'], missing: 'caller', names: 'self_and_helpers' },
      },
    },
  );
}
