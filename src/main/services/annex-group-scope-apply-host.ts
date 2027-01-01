/** Human-only scope APPLY, separate from #4136's read-only preview. */
import { HostOperationError } from './annex-host-operations';
import { askerOf, limitedReads, reviewedChanges, revisionSeal } from './annex-reviewed-changes';
import { groupProjectHost, GroupProjectHostError, type GroupScopeApplyWitness } from './group-project-host';
import { withGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import { GROUP_SCOPE_APPLY_PREFIX as PREFIX, GROUP_SCOPE_APPLY_LIMITS as LIMIT, isGroupScopeApplyChange, isGroupScopeApplyView, isGroupScopeApplySummary,
  type GroupScopeApplyChange, type GroupScopeApplySummary, type GroupScopeApplyResult, type GroupScopeApplyView } from '../../shared/remote-group-scope-apply';
import type { GroupProjectScope } from '../../shared/group-project-types';
import { isGroupScopeTarget, isGroupScopeValue, type GroupScopeTarget } from '../../shared/remote-group-scope';
import type { HostOperationReceipt } from '../../shared/remote-host-operation';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
/** Only a Network member, asking about a Network-reach group project this computer holds (not a copy). */
export async function networkMemberMayReach(asker: string, id: string): Promise<boolean> {
  if (!asker || !groupProjectHost.isNetworkMember(asker.toLowerCase()) || !groupProjectHost.selfMachine()) return false;
  const p = await groupProjectHost.get(id);
  return !!p && !groupProjectHost.isReplica(p) && p.scope?.reach === 'network';
}
const defaults = {
  state: (id: string, scope: GroupProjectScope) => groupProjectHost.scopeApplyState(id, scope),
  exclusive: <T>(id: string, run: () => Promise<T>) => groupProjectHost.exclusive(id, run),
  apply: (id: string, witness: GroupScopeApplyWitness, outcomes: GroupScopeApplyResult['members']) => groupProjectHost.setScope(id, witness.preview.scope,
    { withinExclusive: true, confirmLeaving: witness.preview.leaving.map(m => m.address), reviewed: { witness, outcomes } }),
  allowed: networkMemberMayReach,
};
export type GroupScopeApplyHostDeps = typeof defaults;
function refusal(error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  if (error instanceof GroupProjectHostError) return reject(error.code === 'changed' ? 'stale' : error.code === 'not_host' ? 'not_host'
    : error.code === 'invalid' ? 'invalid' : error.code === 'network_unavailable' ? 'network_unavailable' : 'target_unavailable');
  return reject('unavailable');
}

export function createAnnexGroupScopeApply(overrides: Partial<GroupScopeApplyHostDeps> = {}, options: { onSettled?: (receipt: HostOperationReceipt<GroupScopeTarget, GroupScopeApplyResult>) => void } = {}) {
  const deps = { ...defaults, ...overrides }, { seal, matches } = revisionSeal();
  const limited = limitedReads(LIMIT, () => reject('busy'));
  const capture = async (target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void) => {
    if (!owner) return reject('authorization_revoked');
    if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) return reject('invalid');
    current();
    if (!await deps.allowed(asker, target.groupProjectId)) return reject('target_unavailable');
    current();
    try { const state = await deps.state(target.groupProjectId, scope); current(); state.check(); return state; }
    catch (error) { return refusal(error); /* telemetry-exempt: refusal() turns it into a typed refusal for the caller */ }
  };
  const summary = (target: GroupScopeTarget, state: GroupScopeApplyWitness): GroupScopeApplySummary => ({ version: 1, target: structuredClone(target), ...structuredClone(state.preview) });
  async function read(target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void) {
    return limited(owner, async () => {
      const state = await capture(target, scope, owner, asker, current);
      const data: GroupScopeApplyView = { ...summary(target, state), revision: seal(owner, state.key), saved: state.saved, projects: state.projects, options: state.options };
      if (!isGroupScopeApplyView(data, target, scope) || Buffer.byteLength(JSON.stringify(data)) > LIMIT.responseBytes) return reject('too_large');
      return { data, assertRecoveryCurrent: state.check };
    });
  }
  return { read, operations: reviewedChanges<GroupScopeApplyChange, GroupScopeTarget, GroupScopeApplySummary, GroupScopeApplyResult>({
    prefix: PREFIX, onSettled: options.onSettled, submitWaits: true,
    parse: raw => isGroupScopeApplyChange(raw) ? structuredClone(raw) : reject('invalid'),
    async prepare(change, review, current) {
      const { owner } = review, asker = askerOf(owner);
      const state = await capture(change.target, change.scope, owner, asker, current);
      if (!matches(change.revision, owner, state.key)) return reject('stale');
      const reviewed = summary(change.target, state);
      // Both the admission and its worst-sized per-member outcome must fit
      // whole. Never admit an effect whose original receipt cannot be read.
      const largestResult = { members: [...reviewed.leaving.map(m => ({ address: m.address, kind: 'leaving', membership: 'unresolved', binding: 'no_applicable_binding' })),
        ...reviewed.returning.map(m => ({ address: m.address, kind: 'returning', membership: 'unresolved', binding: 'not_applicable' }))] };
      if (!isGroupScopeApplySummary(reviewed, change.target, change.scope) || Buffer.byteLength(JSON.stringify(reviewed)) + 512 > LIMIT.responseBytes
        || Buffer.byteLength(JSON.stringify(largestResult)) + 512 > LIMIT.responseBytes) return reject('too_large');
      current(); state.check(); review.assertion = state.check;
      // Retained apply owns the witness, never the ended review HTTP request.
      return { subject: structuredClone(change.target), summary: reviewed,
        apply: async fence => {
          const members: GroupScopeApplyResult['members'] = [
            ...state.preview.leaving.map(m => ({ address: m.address, kind: 'leaving' as const, membership: 'unresolved' as const, binding: 'unresolved' as const })),
            ...state.preview.returning.map(m => ({ address: m.address, kind: 'returning' as const, membership: 'unresolved' as const, binding: 'not_applicable' as const })),
          ];
          let held: GroupWriteScope | undefined;
          try {
            return await deps.exclusive(change.target.groupProjectId, async () => {
              fence(); state.check();
              const latest = await deps.state(change.target.groupProjectId, change.scope);
              fence(); state.check(); latest.check();
              if (latest.key !== state.key) return reject('stale');
              let saved = false;
              held = { groupProjectId: change.target.groupProjectId, effects: new Set(), active: true,
                check: () => { fence(); state.check(); },
                membershipChanged: value => { state.membershipChanged(value); saved = true; },
                departureCheck: address => {
                  fence(); state.check();
                  if (!held?.active || !saved || !state.preview.leaving.some(m => m.address === address)) return reject('stale');
                } };
              return withGroupWriteScope(held, async () => {
                await deps.apply(change.target.groupProjectId, state, members);
                held!.check();
                if (members.some(m => m.membership === 'unresolved' || m.binding === 'unresolved')) return { applied: null as boolean | null, error: `${PREFIX}_outcome_unknown`, result: { members } };
                return { applied: true, result: { members } };
              });
            });
          } catch (error) {
            // telemetry-exempt: reported to the controller as a typed outcome_unknown result or a refusal.
            if (held?.effects.size) return { applied: null, error: `${PREFIX}_outcome_unknown`, result: { members } };
            return refusal(error);
          }
        } };
    },
  }) };
}
