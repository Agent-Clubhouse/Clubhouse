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
import { migrateConnectionReadChanges, normalizeGrantChanges, type AgentGrantChanges } from '../../shared/agent-grant-changes';
import { notifyToolGateChange } from './clubhouse-mcp/orchestration-gate';
import { randomUUID } from 'crypto';
import { currentSettingsOrigin, type SettingsAuditSurface } from './settings-audit';

interface AgentGrantsFile {
  agents: Record<string, AgentGrantChanges>;
  /** Remains after reset so a removed permission cannot resurrect a queued one-time approval. */
  revisions?: Record<string, string>;
  /** Recovery must not silently restore a new viewing Allow after an unrelated save. */
  connectionReadUnavailable?: true;
}

// Audited like other settings a person changes (#2973): which agents' permissions changed, not the targets (they can name project paths).
const store = createSettingsStore<AgentGrantsFile>('agent-grants.json', { agents: {} }, undefined, { displaySnapshot: true, audit: { key: 'agent_grants' } });

/** An agent's saved changes, checked: anything malformed is dropped, never widened. */
export function getAgentGrantChanges(agentId: string): AgentGrantChanges | undefined {
  const agents = store.get().agents;
  if (!agents || typeof agents !== 'object' || !Object.prototype.hasOwnProperty.call(agents, agentId)) return undefined;
  return migrateConnectionReadChanges(normalizeGrantChanges(agents[agentId]));
}
export function getAgentGrantRevision(agentId: string): string { return store.get().revisions?.[agentId] ?? 'legacy'; }

/** The surfaces a person answers from. Anything else (an agent, the Dispatcher, Clubhouse itself) is not a person's save. */
const PERSON_SURFACES: ReadonlySet<SettingsAuditSurface> = new Set(['ui', 'annex_desktop', 'mobile']);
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

/** Change an agent's saved changes, one write at a time; `fn` gets the current ones. Undefined clears them. */
export async function updateAgentGrantChanges(
  agentId: string,
  fn: (current: AgentGrantChanges | undefined) => AgentGrantChanges | undefined,
  precondition?: SettingsCommitPrecondition,
  /** Main-only witness of this transaction's exact optimistic revision, before commit fences run. */
  preparedRevision?: (revision: string) => void,
): Promise<AgentGrantChanges | undefined> {
  const before = readAgentGrantChangesForDisplay(agentId);
  const rawBefore = readDisplaySettings(store, 'agent-grants.json');
  const unavailableStore = rawBefore.state !== 'ok' || (ownDisplayValue(rawBefore.raw, 'agents') !== undefined && !record(ownDisplayValue(rawBefore.raw, 'agents')));
  let next: AgentGrantChanges | undefined;
  let recorded: { from: string; revision: string; person: boolean } | undefined;
  await store.update((file) => {
    const agents = { ...(file.agents ?? {}) };
    const current = Object.prototype.hasOwnProperty.call(agents, agentId) ? migrateConnectionReadChanges(normalizeGrantChanges(agents[agentId])) : undefined;
    const proposed = fn(current);
    const invalidProposed = proposed !== undefined && grantChangesUnavailableReason(proposed) !== undefined;
    next = migrateConnectionReadChanges(normalizeGrantChanges(proposed));
    if (invalidProposed || before.state !== 'ok' || current?.connectionReadInvalid) next = { ...next, changes: next?.changes ?? [], connectionReadInvalid: true };
    if (next) agents[agentId] = next;
    else delete agents[agentId];
    const revision = randomUUID();
    preparedRevision?.(revision);
    recorded = { from: file.revisions?.[agentId] ?? 'legacy', revision, person: PERSON_SURFACES.has(currentSettingsOrigin().surface) };
    return { agents, revisions: { ...file.revisions, [agentId]: revision }, ...((file.connectionReadUnavailable || unavailableStore) && { connectionReadUnavailable: true as const }) };
  }, precondition);
  if (recorded) revisionTrail.set(agentId, [...(revisionTrail.get(agentId) ?? []), recorded].slice(-REVISION_TRAIL_LIMIT));
  // The next call is checked against it; the CLI lists its tools again.
  notifyToolGateChange(agentId);
  return next;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const DISPLAY_GRANT_LAYER_LIMIT = 100;

/** Internal selected-record evidence. Never serialize this store or its raw change records. */
export function readAgentGrantChangesForDisplay(agentId: string): DisplayValue<AgentGrantChanges | undefined> {
  if (!agentId || agentId.length > 2048) return { state: 'unavailable', reason: 'invalid', inputs: [agentDisplayInput('Selected agent permissions')] };
  const evidence = readDisplaySettings(store, 'agent-grants.json'), inputs = [displayInput('Saved agent permissions', evidence)];
  const unknown = (reason: 'unreadable' | 'invalid' | 'limit' = 'invalid'): DisplayValue<AgentGrantChanges | undefined> => ({ state: 'unavailable', inputs, reason });
  if (evidence.state !== 'ok' || ownDisplayValue(evidence.raw, 'connectionReadUnavailable') !== undefined) return unknown('unreadable');
  const agents = ownDisplayValue(evidence.raw, 'agents');
  if (agents !== undefined && !record(agents)) return unknown();
  const selected = agents === undefined ? undefined : ownDisplayValue(agents as Record<string, unknown>, agentId);
  if (selected === undefined) return { state: 'ok', value: undefined, inputs };
  const reason = grantChangesUnavailableReason(selected);
  if (reason) return unknown(reason);
  return { state: 'ok', value: migrateConnectionReadChanges(normalizeGrantChanges(selected)), inputs };
}

/** The display reader and writer retain the same evidence of unsafe saved rows. */
function grantChangesUnavailableReason(selected: unknown): 'invalid' | 'limit' | undefined {
  if (!record(selected) || !['changes', 'template'].some((key) => ownDisplayValue(selected, key) !== undefined)) return 'invalid';
  if (ownDisplayValue(selected, 'connectionReadInvalid') !== undefined) return 'invalid';
  for (const layer of ['changes', 'template'] as const) {
    const list = ownDisplayValue(selected, layer);
    if (list === undefined) continue;
    if (!Array.isArray(list)) return 'invalid';
    if (list.length > DISPLAY_GRANT_LAYER_LIMIT) return 'limit';
    for (const entry of list) {
      if (!record(entry) || !record(entry.target)) return 'invalid';
      const target = entry.target;
      if (target.kind === 'connected' && (['onlyDispatcher', 'excludeDispatcher', 'wakeOn'].some((key) => target[key] !== undefined && typeof target[key] !== 'boolean')
        || ['onlyDispatcher', 'excludeDispatcher', 'wakeOn'].filter((key) => target[key] === true).length > 1)) return 'invalid';
      // Reuse the execution parser for action/target/mode classification, but do
      // not silently discard malformed entries into verified empty/defaults.
      const rebuilt = normalizeGrantChanges({ [layer]: [entry] })?.[layer];
      if (rebuilt?.length !== 1) return 'invalid';
      if (Buffer.byteLength(JSON.stringify(rebuilt[0])) > 4096) return 'limit';
    }
  }
  return undefined;
}
