/** Human-only scope APPLY, separate from #4136's read-only preview. */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { groupProjectHost, GroupProjectHostError, type GroupScopeApplyWitness } from './group-project-host';
import { withGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import { GROUP_SCOPE_APPLY_PREFIX as PREFIX, GROUP_SCOPE_APPLY_LIMITS as LIMIT, isGroupScopeApplyChange, isGroupScopeApplyView, isGroupScopeApplySummary,
  type GroupScopeApplyChange, type GroupScopeApplySummary, type GroupScopeApplyResult, type GroupScopeApplyView } from '../../shared/remote-group-scope-apply';
import type { GroupProjectScope } from '../../shared/group-project-types';
import { isGroupScopeTarget, isGroupScopeValue, type GroupScopeTarget } from '../../shared/remote-group-scope';
import type { HostOperationReceipt } from '../../shared/remote-host-operation';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const defaults = {
  state: (id: string, scope: GroupProjectScope) => groupProjectHost.scopeApplyState(id, scope),
  exclusive: <T>(id: string, run: () => Promise<T>) => groupProjectHost.exclusive(id, run),
  apply: (id: string, witness: GroupScopeApplyWitness, outcomes: GroupScopeApplyResult['members']) => groupProjectHost.setScope(id, witness.preview.scope,
    { withinExclusive: true, confirmLeaving: witness.preview.leaving.map(m => m.address), reviewed: { witness, outcomes } }),
  allowed: async (asker: string, id: string) => {
    if (!asker || !groupProjectHost.isNetworkMember(asker.toLowerCase()) || !groupProjectHost.selfMachine()) return false;
    const p = await groupProjectHost.get(id);
    return !!p && !groupProjectHost.isReplica(p) && p.scope?.reach === 'network';
  },
};
export type GroupScopeApplyHostDeps = typeof defaults;
const slotKey = Symbol('scope-apply-owner');
interface Slot { owner: string; asker: string; assertion?: () => void }
interface Request { change: GroupScopeApplyChange; slot: Slot }
function refusal(error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  if (error instanceof GroupProjectHostError) return reject(error.code === 'changed' ? 'stale' : error.code === 'not_host' ? 'not_host'
    : error.code === 'invalid' ? 'invalid' : error.code === 'network_unavailable' ? 'network_unavailable' : 'target_unavailable');
  return reject('unavailable');
}

export function createAnnexGroupScopeApply(overrides: Partial<GroupScopeApplyHostDeps> = {}, options: { onSettled?: (receipt: HostOperationReceipt<GroupScopeTarget, GroupScopeApplyResult>) => void } = {}) {
  const deps = { ...defaults, ...overrides }, key = randomBytes(32);
  const readers = new Map<string, number>();
  let reads = 0;
  const seal = (owner: string, state: GroupScopeApplyWitness) => createHmac('sha256', key).update(JSON.stringify([owner, state.key])).digest('hex');
  const capture = async (target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void) => {
    if (!owner) return reject('authorization_revoked');
    if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) return reject('invalid');
    current();
    if (!await deps.allowed(asker, target.groupProjectId)) return reject('target_unavailable');
    current();
    try { const state = await deps.state(target.groupProjectId, scope); current(); state.check(); return state; }
    catch (error) { return refusal(error); }
  };
  const summary = (target: GroupScopeTarget, state: GroupScopeApplyWitness): GroupScopeApplySummary => ({ version: 1, target: structuredClone(target), ...structuredClone(state.preview) });
  async function read(target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void) {
    if (reads >= LIMIT.inFlight || (readers.get(owner) ?? 0) >= LIMIT.perAsker) return reject('busy');
    reads++; readers.set(owner, (readers.get(owner) ?? 0) + 1);
    try {
      const state = await capture(target, scope, owner, asker, current);
      const data: GroupScopeApplyView = { ...summary(target, state), revision: seal(owner, state), saved: state.saved, projects: state.projects, options: state.options };
      if (!isGroupScopeApplyView(data, target, scope) || Buffer.byteLength(JSON.stringify(data)) > LIMIT.responseBytes) return reject('too_large');
      return { data, assertRecoveryCurrent: state.check };
    } finally { reads--; const left = (readers.get(owner) ?? 1) - 1; if (left) readers.set(owner, left); else readers.delete(owner); }
  }
  const adapter: HostOperationAdapter<Request, GroupScopeTarget, GroupScopeApplySummary, GroupScopeApplyResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [slotKey]?: Slot } | null;
      if (!box?.[slotKey]?.owner || !isGroupScopeApplyChange(box.raw)) return reject('invalid');
      return { change: structuredClone(box.raw), slot: box[slotKey]! };
    },
    async prepare({ change, slot }, current) {
      const state = await capture(change.target, change.scope, slot.owner, slot.asker, current);
      if (!timingSafeEqual(Buffer.from(seal(slot.owner, state), 'hex'), Buffer.from(change.revision, 'hex'))) return reject('stale');
      const reviewed = summary(change.target, state);
      // Both the admission and its worst-sized per-member outcome must fit
      // whole. Never admit an effect whose original receipt cannot be read.
      const largestResult = { members: [...reviewed.leaving.map(m => ({ address: m.address, kind: 'leaving', membership: 'unresolved', binding: 'no_applicable_binding' })),
        ...reviewed.returning.map(m => ({ address: m.address, kind: 'returning', membership: 'unresolved', binding: 'not_applicable' }))] };
      if (!isGroupScopeApplySummary(reviewed, change.target, change.scope) || Buffer.byteLength(JSON.stringify(reviewed)) + 512 > LIMIT.responseBytes
        || Buffer.byteLength(JSON.stringify(largestResult)) + 512 > LIMIT.responseBytes) return reject('too_large');
      current(); state.check(); slot.assertion = state.check;
      // Retained apply owns the witness, never the ended review HTTP request.
      return { subject: structuredClone(change.target), summary: reviewed, close: async () => undefined,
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
            if (held?.effects.size) return { applied: null, error: `${PREFIX}_outcome_unknown`, result: { members } };
            return refusal(error);
          }
        } };
    },
  };
  const engine = new AnnexHostOperations(PREFIX, adapter, options);
  return { read, operations: {
    async admit(owner: string, raw: unknown, current: () => void) {
      // The authenticated owner tuple supplies the asker; no request body can.
      let asker = '';
      try { const tuple: unknown = JSON.parse(owner); if (Array.isArray(tuple) && typeof tuple[0] === 'string') asker = tuple[0]; } catch { /* Closed refusal below. */ }
      const slot: Slot = { owner, asker };
      const data = await engine.admit(owner, { raw, [slotKey]: slot }, current);
      if (!slot.assertion) return reject('authorization_revoked');
      current(); slot.assertion(); return { data, assertRecoveryCurrent: slot.assertion };
    },
    async submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) {
      let work: Promise<void> | undefined;
      const receipt = await engine.submit(owner, raw, current, task => { work = task; track?.(task); });
      // Keep this request's original fence live through the last effect and
      // publication, before the server hands off a completed HTTP response.
      // A lost reply is still recovered only by the owner's status GET.
      if (work) await work;
      return engine.status(owner, receipt.operation, current);
    },
    status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current),
    close: () => engine.close(),
  } };
}
