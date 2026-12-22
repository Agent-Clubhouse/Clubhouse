/**
 * Where a person's changes to agents' Clubhouse permissions live (#2971):
 * `agent-grants.json` in the app's data folder, keyed by agent id. Not in the
 * project's `.clubhouse/agents.json`, which an agent's CLI can often write: a
 * grant an agent wrote there for itself would get around "no raising
 * yourself". The grant check reads this store on every call, and a change
 * tells the agent's CLI to list its tools again.
 *
 * Grants are still a guardrail, not a sandbox: a process running as the user
 * can edit this file too, though it is read only at app start.
 */

import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import { readDisplaySettings, ownDisplayValue, displayInput, agentDisplayInput, type DisplayValue } from './display-settings';
import { normalizeGrantChanges, type AgentGrantChanges, type GrantChange, type GrantChangeHistoryEntry, type GrantChangeMode, type GrantChangeOrigin } from '../../shared/agent-grant-changes';
import { GRANT_REQUEST_REASON_MAX } from '../../shared/grant-requests';
import { notifyToolGateChange } from './clubhouse-mcp/orchestration-gate';
import { markRosterChanged } from './group-change-signal';
import { randomUUID } from 'crypto';
import { currentSettingsOrigin, type SettingsAuditSurface } from './settings-audit';

interface AgentGrantsFile {
  agents: Record<string, AgentGrantChanges>;
  /** Remains after reset so a removed permission cannot resurrect a queued one-time approval. */
  revisions?: Record<string, string>;
  /** Bounded per-agent permission change history (max 50/agent), stored in app-data only. */
  history?: Record<string, GrantChangeHistoryEntry[]>;
}

/** Maximum permission change history entries retained per agent. */
export const GRANT_HISTORY_LIMIT = 50;

const HISTORY_ORIGINS: ReadonlySet<string> = new Set<GrantChangeOrigin>(['user', 'dispatcher', 'self', 'undo']);
const HISTORY_MODES: ReadonlySet<string> = new Set<GrantChangeMode>(['off', 'ask', 'allow']);

function normalizeGrantHistory(raw: unknown): GrantChangeHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: GrantChangeHistoryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const e = item as Record<string, unknown>;
    if (typeof e.id !== 'string' || !e.id || e.id.length > 128) continue;
    if (typeof e.at !== 'string' || !e.at || e.at.length > 40) continue;
    if (typeof e.beforeMode !== 'string' || !HISTORY_MODES.has(e.beforeMode)) continue;
    if (typeof e.afterMode !== 'string' || !HISTORY_MODES.has(e.afterMode)) continue;
    if (typeof e.by !== 'string' || !HISTORY_ORIGINS.has(e.by)) continue;
    const checked = normalizeGrantChanges({ changes: [{ action: e.action, target: e.target, mode: e.afterMode }] })?.changes[0];
    if (!checked) continue;
    let beforeOwnChange: GrantChange | undefined;
    if (e.beforeOwnChange !== undefined) {
      beforeOwnChange = normalizeGrantChanges({ changes: [e.beforeOwnChange] })?.changes[0];
      if (!beforeOwnChange) continue;
    }
    out.push({
      id: e.id,
      at: e.at,
      action: checked.action,
      target: checked.target,
      beforeMode: e.beforeMode as GrantChangeMode,
      afterMode: checked.mode,
      by: e.by as GrantChangeOrigin,
      ...(beforeOwnChange && { beforeOwnChange }),
      ...(typeof e.reason === 'string' && e.reason.trim() && { reason: e.reason.trim().slice(0, GRANT_REQUEST_REASON_MAX) }),
      ...(typeof e.undoneAt === 'string' && e.undoneAt.length <= 40 && { undoneAt: e.undoneAt }),
      ...(typeof e.undoneByEntryId === 'string' && e.undoneByEntryId.length <= 128 && { undoneByEntryId: e.undoneByEntryId }),
    });
  }
  return out.slice(-GRANT_HISTORY_LIMIT);
}

// Audited like other settings a person changes (#2973): which agents' permissions changed, not the targets (they can name project paths).
const store = createSettingsStore<AgentGrantsFile>('agent-grants.json', { agents: {} }, undefined, { displaySnapshot: true, audit: { key: 'agent_grants' } });

/** An agent's saved changes, checked: anything malformed is dropped, never widened. */
export function getAgentGrantChanges(agentId: string): AgentGrantChanges | undefined {
  const agents = store.get().agents;
  if (!agents || typeof agents !== 'object' || !Object.prototype.hasOwnProperty.call(agents, agentId)) return undefined;
  return normalizeGrantChanges(agents[agentId]);
}
export function getAgentGrantRevision(agentId: string): string { return store.get().revisions?.[agentId] ?? 'legacy'; }

/** Bounded permission change history for one agent, oldest to newest. */
export function getAgentGrantHistory(agentId: string): GrantChangeHistoryEntry[] {
  const history = store.get().history;
  if (!history || typeof history !== 'object' || !Object.prototype.hasOwnProperty.call(history, agentId)) return [];
  return normalizeGrantHistory(history[agentId]);
}

/** The surfaces a person answers from. Anything else (an agent, the Dispatcher, Clubhouse itself) is not a person's save. */
const PERSON_SURFACES: ReadonlySet<SettingsAuditSurface> = new Set(['ui', 'annex_desktop', 'mobile']);

/** Whether the current call originated from a human settings surface. */
export function isPersonSettingsSurface(): boolean {
  return PERSON_SURFACES.has(currentSettingsOrigin().surface);
}
const REVISION_TRAIL_LIMIT = 16;
/** Per agent, the recent revisions in order with who made each, in this process only. Never saved. */
const revisionTrail = new Map<string, { from: string; revision: string; person: boolean }[]>();

/**
 * Whether every change to an agent's permissions after revision `since` was a person saving them. False when
 * the trail doesn't reach back to `since` (an unknown change is not a person's).
 */
export function grantChangesAllByPerson(agentId: string, since: string): boolean {
  const current = getAgentGrantRevision(agentId);
  if (current === since) return true;
  const trail = revisionTrail.get(agentId) ?? [];
  let at = since;
  for (let steps = 0; at !== current && steps <= REVISION_TRAIL_LIMIT; steps++) {
    const next = trail.find((entry) => entry.from === at);
    if (!next || !next.person) return false;
    at = next.revision;
  }
  return at === current;
}

/** Every agent with saved changes: for finding who holds a grant on one target (#3360). */
export function listAgentsWithGrantChanges(): string[] {
  const agents = store.get().agents;
  return agents && typeof agents === 'object' ? Object.keys(agents) : [];
}

export interface UpdateAgentGrantOptions {
  /** Force `person: false` in `revisionTrail` for self-applied changes. */
  bySelf?: boolean;
  /** Optional atomic update of this agent's bounded change history in the same transaction. */
  updateHistory?: (current: GrantChangeHistoryEntry[]) => GrantChangeHistoryEntry[];
}

/** Change an agent's saved changes, one write at a time; `fn` gets the current ones. Undefined clears them. */
export async function updateAgentGrantChanges(
  agentId: string,
  fn: (current: AgentGrantChanges | undefined, currentRevision: string, currentHistory: readonly GrantChangeHistoryEntry[]) => AgentGrantChanges | undefined,
  precondition?: SettingsCommitPrecondition,
  /** Main-only witness of this transaction's exact optimistic revision, before commit fences run. */
  preparedRevision?: (revision: string) => void,
  options?: UpdateAgentGrantOptions,
): Promise<AgentGrantChanges | undefined> {
  let next: AgentGrantChanges | undefined;
  let recorded: { from: string; revision: string; person: boolean } | undefined;
  await store.update((file) => {
    const agents = { ...(file.agents ?? {}) };
    const current = Object.prototype.hasOwnProperty.call(agents, agentId) ? normalizeGrantChanges(agents[agentId]) : undefined;
    const currentRevision = file.revisions?.[agentId] ?? 'legacy';
    const currentHistory = file.history && Object.prototype.hasOwnProperty.call(file.history, agentId)
      ? normalizeGrantHistory(file.history[agentId])
      : [];
    next = normalizeGrantChanges(fn(current, currentRevision, currentHistory));
    if (next) agents[agentId] = next;
    else delete agents[agentId];
    const history = file.history ? { ...file.history } : undefined;
    let nextHistoryRecord = history;
    if (options?.updateHistory) {
      const updated = normalizeGrantHistory(options.updateHistory(structuredClone(currentHistory)));
      nextHistoryRecord = { ...(history ?? {}) };
      if (updated.length > 0) nextHistoryRecord[agentId] = updated;
      else delete nextHistoryRecord[agentId];
    }
    const revision = randomUUID();
    preparedRevision?.(revision);
    recorded = {
      from: currentRevision,
      revision,
      person: !options?.bySelf && PERSON_SURFACES.has(currentSettingsOrigin().surface),
    };
    return {
      agents,
      revisions: { ...file.revisions, [agentId]: revision },
      ...(nextHistoryRecord && Object.keys(nextHistoryRecord).length > 0 && { history: nextHistoryRecord }),
    };
  }, precondition);
  if (recorded) revisionTrail.set(agentId, [...(revisionTrail.get(agentId) ?? []), recorded].slice(-REVISION_TRAIL_LIMIT));
  // The next call is checked against it; the CLI lists its tools again.
  notifyToolGateChange(agentId);
  // Lead and admin on a group project are grants, and its roster shows them.
  markRosterChanged(null);
  return next;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const DISPLAY_GRANT_LAYER_LIMIT = 100;

/** Internal selected-record evidence. Never serialize this store or its raw change records. */
export function readAgentGrantChangesForDisplay(agentId: string): DisplayValue<AgentGrantChanges | undefined> {
  if (!agentId || agentId.length > 2048) return { state: 'unavailable', reason: 'invalid', inputs: [agentDisplayInput('Selected agent permissions')] };
  const evidence = readDisplaySettings(store, 'agent-grants.json'), inputs = [displayInput('Saved agent permissions', evidence)];
  const unknown = (reason: 'unreadable' | 'invalid' | 'limit' = 'invalid'): DisplayValue<AgentGrantChanges | undefined> => ({ state: 'unavailable', inputs, reason });
  if (evidence.state !== 'ok') return unknown('unreadable');
  const agents = ownDisplayValue(evidence.raw, 'agents');
  if (agents !== undefined && !record(agents)) return unknown();
  const selected = agents === undefined ? undefined : ownDisplayValue(agents as Record<string, unknown>, agentId);
  if (selected === undefined) return { state: 'ok', value: undefined, inputs };
  if (!record(selected) || !['changes', 'template'].some((key) => ownDisplayValue(selected, key) !== undefined)) return unknown();
  for (const layer of ['changes', 'template'] as const) {
    const list = ownDisplayValue(selected, layer);
    if (list === undefined) continue;
    if (!Array.isArray(list)) return unknown();
    if (list.length > DISPLAY_GRANT_LAYER_LIMIT) return unknown('limit');
    for (const entry of list) {
      if (!record(entry) || !record(entry.target)) return unknown();
      if (layer === 'changes' && entry.by !== undefined && entry.by !== 'user' && entry.by !== 'dispatcher' && entry.by !== 'self') return unknown();
      const target = entry.target;
      if (target.kind === 'connected' && (['onlyDispatcher', 'excludeDispatcher', 'wakeOn'].some((key) => target[key] !== undefined && typeof target[key] !== 'boolean')
        || ['onlyDispatcher', 'excludeDispatcher', 'wakeOn'].filter((key) => target[key] === true).length > 1)) return unknown();
      // Reuse the execution parser for action/target/mode classification, but do
      // not silently discard malformed entries into verified empty/defaults.
      const rebuilt = normalizeGrantChanges({ [layer]: [entry] })?.[layer];
      if (rebuilt?.length !== 1) return unknown();
      if (Buffer.byteLength(JSON.stringify(rebuilt[0])) > 4096) return unknown('limit');
    }
  }
  return { state: 'ok', value: normalizeGrantChanges(selected), inputs };
}
