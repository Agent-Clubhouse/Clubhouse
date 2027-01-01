/** One guarded human role writer for local IPC, a network desktop and its paired phone. */
import { createHmac, randomBytes } from 'node:crypto';
import { canonical } from '../../shared/canonical';
import { HUMAN_GROUP_ROLES_CAPABILITY, HUMAN_GROUP_ROLES_LIMITS as LIMIT, isHumanGroupRoleChange,
  type HumanGroupRoleChange, type HumanGroupRoleAck, type HumanGroupRoleOutcome, type HumanGroupRolesView } from '../../shared/human-group-roles';
import { groupProjectHost } from './group-project-host';
import { describeGroupProjectRoles, grantGroupProjectRole, roleModeOf } from './group-project-roles';
import { getAgentGrantRevision } from './agent-grants-store';
import { currentSettingsOrigin } from './settings-audit';
import { withGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import type { SettingsCommitPrecondition } from './settings-store';

export class HumanGroupRolesError extends Error { constructor(readonly code: string) { super(code); } }
const fail = (reason: string): never => { throw new HumanGroupRolesError(`group_roles_${reason}`); };
const defaults = {
  async capture(id: string) {
    const { agentConfigGeneration } = await import('./agent-config');
    const generation = agentConfigGeneration();
    const group = await groupProjectHost.get(id);
    if (!group || groupProjectHost.isReplica(group) || !group.scope) return fail('target_unavailable');
    const state = await groupProjectHost.scopeApplyState(id, group.scope);
    const members = await groupProjectHost.resolveMembers(id);
    const view = await describeGroupProjectRoles(id);
    state.check();
    const revisions = new Map([...new Set([...members.map(m => m.address), ...view.holders.map(h => h.agentId)])].map(agent => [agent, getAgentGrantRevision(agent)]));
    let own: { id: string; revision: string; observed: boolean } | undefined;
    const check = () => {
      state.check();
      if (agentConfigGeneration() !== generation) fail('stale');
      for (const [agent, revision] of revisions) {
        const actual = getAgentGrantRevision(agent);
        if (own?.id === agent && actual === own.revision) { own.observed = true; continue; }
        if (actual !== revision || own?.id === agent && own.observed) fail('stale');
      }
    };
    const prepare = async () => {
      check(); const live = await groupProjectHost.resolveMembers(id); check();
      if (canonical(live) !== canonical(members)) fail('stale');
    };
    return { key: canonical([state.key, members, view, [...revisions], generation]), view, members: members.map(m => m.address), check, prepare,
      preparedRevision: (id: string, revision: string) => { own = { id, revision, observed: false }; },
    };
  },
  exclusive: <T>(id: string, work: () => Promise<T>) => groupProjectHost.exclusive(id, work),
  apply: (change: HumanGroupRoleChange, preparedRevision: (revision: string) => void, precondition: SettingsCommitPrecondition) => grantGroupProjectRole(change.groupProjectId, change.agentId, change.role, change.mode, { preparedRevision, precondition }),
  observed: (change: HumanGroupRoleChange) => ({ lead: roleModeOf(change.agentId, change.groupProjectId, 'lead'), admin: roleModeOf(change.agentId, change.groupProjectId, 'admin'), revision: getAgentGrantRevision(change.agentId) }),
  now: () => Date.now(),
};
export type HumanGroupRolesDeps = typeof defaults;
interface Entry { owner: string; change: HumanGroupRoleChange; outcome: HumanGroupRoleOutcome; work: Promise<void>; until: number }
export function createHumanGroupRoles(overrides: Partial<HumanGroupRolesDeps> = {}) {
  const deps = { ...defaults, ...overrides }, key = randomBytes(32), entries = new Map<string, Entry>();
  const revision = (owner: string, state: Awaited<ReturnType<HumanGroupRolesDeps['capture']>>) => createHmac('sha256', key).update(canonical([owner, state.key])).digest('hex');
  const read = async (owner: string, id: string, current: () => void): Promise<HumanGroupRolesView> => {
    current(); if (!owner) return fail('authorization_revoked');
    const state = await deps.capture(id); current(); state.check();
    const view: HumanGroupRolesView = { ...state.view, version: 1, capability: HUMAN_GROUP_ROLES_CAPABILITY, revision: revision(owner, state) };
    if (Buffer.byteLength(JSON.stringify(view)) > LIMIT.responseBytes) return fail('too_large');
    return view;
  };
  const submit = async (owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void): Promise<HumanGroupRoleAck> => {
    current(); if (!owner) return fail('authorization_revoked');
    const origin = currentSettingsOrigin();
    if (!(origin.surface === 'ui' && !origin.actorId || (origin.surface === 'mobile' || origin.surface === 'annex_desktop') && !!origin.actorId)) return fail('human_required');
    if (!isHumanGroupRoleChange(raw)) return fail('invalid');
    const change = structuredClone(raw), id = change.operation;
    for (const [id, entry] of entries) if (entry.outcome.state === 'settled' && entry.until <= deps.now()) entries.delete(id);
    const previous = entries.get(id);
    if (previous) {
      if (previous.owner !== owner || canonical(previous.change) !== canonical(change)) return fail('operation_conflict');
      track?.(previous.work); await previous.work; current();
      return { version: 1, operation: id, state: 'submitted' };
    }
    if (entries.size >= LIMIT.records || [...entries.values()].filter(e => e.owner === owner).length >= LIMIT.perOwner) return fail('busy');
    const outcome: HumanGroupRoleOutcome = { version: 1, operation: id, change, state: 'pending', applied: null };
    const entry: Entry = { owner, change, outcome, work: Promise.resolve(), until: Infinity };
    entries.set(id, entry); // Reserve before the first await; duplicates never run the write twice.
    entry.work = Promise.resolve().then(() => deps.exclusive(change.groupProjectId, async () => {
      const scope: GroupWriteScope = { groupProjectId: change.groupProjectId, active: true, effects: new Set(), check: current };
      try {
        current(); const state = await deps.capture(change.groupProjectId); current(); state.check();
        if (revision(owner, state) !== change.revision) return fail('stale');
        if (change.mode !== 'off' && !state.members.includes(change.agentId)) return fail('not_member');
        scope.check = () => { current(); state.check(); };
        await withGroupWriteScope(scope, () => deps.apply(change, next => state.preparedRevision(change.agentId, next), {
          prepare: async () => { current(); await state.prepare(); current(); }, check: scope.check,
        }));
        current(); state.check();
        const observed = deps.observed(change);
        outcome.observed = observed;
        outcome.applied = observed[change.role] === change.mode ? true : null;
        if (outcome.applied !== true) outcome.error = 'group_roles_outcome_unknown';
      } catch (error) {
        // telemetry-exempt: the failure is the operation's recorded outcome, read back through outcome().
        outcome.applied = scope.effects.size ? null : false;
        outcome.error = error instanceof HumanGroupRolesError ? error.code : scope.effects.size ? 'group_roles_outcome_unknown' : 'group_roles_refused';
      } finally { scope.active = false; outcome.state = 'settled'; entry.until = deps.now() + LIMIT.receiptMs; }
    })).catch(() => {
      if (outcome.state === 'pending') { outcome.state = 'settled'; outcome.applied = null; outcome.error = 'group_roles_outcome_unknown'; entry.until = deps.now() + LIMIT.receiptMs; }
    });
    track?.(entry.work); await entry.work; current();
    return { version: 1, operation: id, state: 'submitted' }; // Outcomes are read only through outcome().
  };
  return { read, submit,
    outcome(owner: string, groupProjectId: string, operation: string, current: () => void): HumanGroupRoleOutcome {
      current(); const entry = entries.get(operation);
      if (!entry || entry.owner !== owner || entry.change.groupProjectId !== groupProjectId || entry.until <= deps.now()) return fail('outcome_unknown');
      return structuredClone(entry.outcome);
    },
  };
}
export const humanGroupRoles = createHumanGroupRoles();
