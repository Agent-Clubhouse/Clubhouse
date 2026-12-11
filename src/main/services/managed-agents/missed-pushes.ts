/**
 * What a template push did not leave on an agent (#4434). A push saves the
 * template whether or not every agent took the change (D28), so the same edit
 * then has nothing left to apply. What an agent missed is kept here, and a later
 * push of the template offers it again, to that agent only.
 *
 * An entry is written with the template, before the caller applies the settings,
 * and cleared once they are on the agent. So a failure, a refusal or an app exit
 * in between all leave it to retry.
 */
import { normalizeTemplateGrants, type TemplateGrant } from '../../../shared/agent-grant-changes';
import type { ManagedPartKind } from '../../../shared/managed-agents-types';

/** One change an agent is without, with the value the push gave it (`null`: unset). */
export type MissedChange =
  | { part: ManagedPartKind; id: string; add: boolean }
  | { key: string; from: string; value: unknown };

export interface MissedPush {
  projectPath: string;
  agentId: string;
  /** Left by an agent's own push. An agent's push retries only these, never what a person's push chose. */
  byAgent?: true;
  changes: MissedChange[];
  /** Permissions the push took away, so a retry can take them away too. */
  grants?: TemplateGrant[];
}

/** Template id to what its agents are without. */
export type MissedPushes = Record<string, MissedPush[]>;

export type PushedAgent = Pick<MissedPush, 'projectPath' | 'agentId'>;

/**
 * Drop what is kept for these agents, then add `add`. An agent's push only ever
 * drops its own entries.
 */
export function replaceMissed(state: { unapplied?: MissedPushes }, templateId: string, agents: readonly PushedAgent[], byAgent: boolean, add: readonly MissedPush[] = []): void {
  const kept = (state.unapplied?.[templateId] ?? []).filter((m) => (byAgent && !m.byAgent)
    || !agents.some((a) => a.projectPath === m.projectPath && a.agentId === m.agentId));
  const next = [...kept, ...add];
  if (next.length > 0) state.unapplied = { ...(state.unapplied ?? {}), [templateId]: next };
  else forgetTemplateMisses(state, templateId);
}

export function forgetTemplateMisses(state: { unapplied?: MissedPushes }, templateId: string): void {
  if (!state.unapplied) return;
  delete state.unapplied[templateId];
  if (Object.keys(state.unapplied).length === 0) delete state.unapplied;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function isMissedChange(v: unknown): v is MissedChange {
  if (!isRecord(v)) return false;
  if (typeof v.id === 'string') return (v.part === 'block' || v.part === 'skill' || v.part === 'mcp') && typeof v.add === 'boolean';
  return typeof v.key === 'string' && typeof v.from === 'string' && v.value !== undefined;
}

/** The saved record, keeping only entries that read whole. */
export function readMissedPushes(raw: unknown): MissedPushes {
  const out: MissedPushes = {};
  if (!isRecord(raw)) return out;
  for (const [templateId, list] of Object.entries(raw)) {
    const entries = (Array.isArray(list) ? list : []).flatMap((m): MissedPush[] => {
      if (!isRecord(m) || typeof m.projectPath !== 'string' || typeof m.agentId !== 'string' || !Array.isArray(m.changes)) return [];
      const changes = m.changes.filter(isMissedChange);
      if (changes.length === 0) return [];
      const grants = normalizeTemplateGrants(m.grants);
      return [{ projectPath: m.projectPath, agentId: m.agentId, ...(m.byAgent === true && { byAgent: true as const }), changes, ...(grants?.length ? { grants } : {}) }];
    });
    if (entries.length > 0) out[templateId] = entries;
  }
  return out;
}
