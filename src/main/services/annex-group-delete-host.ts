/** Paired-desktop deletion uses the local cascade and retains only original-owner outcomes. */
import { HostOperationError } from './annex-host-operations';
import { askerOf, limitedReads, reviewedChanges, revisionSeal } from './annex-reviewed-changes';
import { groupProjectHost } from './group-project-host';
import { groupProjectDeletion } from './group-project-management';
import { readGroupProjectDeletionInventory } from './group-project-delete-inventory';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { flushOpenCanvases } from './canvas-flush';
import { canonical } from '../../shared/canonical';
import { isGroupBoardTarget } from '../../shared/remote-group-board';
import { withGroupWriteScope } from './group-project-write-authority';
import { GROUP_DELETE_PREFIX as PREFIX, GROUP_DELETE_LIMITS as LIMIT, GROUP_DELETE_STAGES, isGroupDeleteChange, isGroupDeleteSummary, isGroupDeleteView,
  type GroupDeleteChange, type GroupDeleteSummary, type GroupDeleteTarget, type GroupDeleteView, type GroupDeleteResult, type GroupDeleteReceipt } from '../../shared/remote-group-delete';
const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const defaults = {
  allowed: async (asker: string, id: string) => {
    if (!asker || !groupProjectHost.isNetworkMember(asker.toLowerCase()) || !groupProjectHost.selfMachine()) return false;
    const p = await groupProjectHost.get(id);
    return !!p && !groupProjectHost.isReplica(p) && p.scope?.reach === 'network';
  },
  async state(id: string) {
    const project = await groupProjectHost.get(id);
    if (!project?.scope) return reject('target_unavailable');
    const witness = await groupProjectHost.scopeApplyState(id, project.scope);
    const inventory = await readGroupProjectDeletionInventory(id);
    const members = (await groupProjectHost.resolveMembers(id)).map(({ address, name }) => ({ address, name }));
    witness.check();
    const bindings = () => bindingManager.getAllBindings().filter(b => b.targetKind === 'group-project' && b.targetId === id).map(b => groupProjectHost.addressOf(project, b.agentId));
    return { inventory, members, check: witness.check, bindings, key: canonical([witness.key, inventory, members, bindings()]) };
  },
  execute: groupProjectDeletion.executeReviewed,
  flush: flushOpenCanvases,
};
export type GroupDeleteHostDeps = typeof defaults;
export function createAnnexGroupDelete(overrides: Partial<GroupDeleteHostDeps> = {}, options: { onSettled?: (receipt: GroupDeleteReceipt) => void } = {}) {
  const deps = { ...defaults, ...overrides }, { seal, matches } = revisionSeal();
  const limited = limitedReads(LIMIT, () => reject('busy'));
  const capture = async (target: GroupDeleteTarget, owner: string, asker: string, current: () => void) => {
    current();
    if (!owner || !isGroupBoardTarget(target)) return reject('invalid');
    if (!await deps.allowed(asker, target.groupProjectId)) return reject('target_unavailable');
    current();
    const state = await deps.state(target.groupProjectId); current(); state.check(); return state;
  };
  const summary = (target: GroupDeleteTarget, state: Awaited<ReturnType<GroupDeleteHostDeps['state']>>, incompleteWindows: boolean): GroupDeleteSummary => {
    const { groupProjectId: _id, revisions: _revisions, ...impact } = state.inventory;
    return { version: 1, target: structuredClone(target), members: structuredClone(state.members), impact: { ...structuredClone(impact), incompleteWindows } };
  };
  async function read(target: GroupDeleteTarget, owner: string, asker: string, current: () => void) {
    return limited(owner, async () => {
      // Match local consent: ask open host canvases to save before inventorying.
      const flushed = await deps.flush(); current();
      const state = await capture(target, owner, asker, current);
      const data: GroupDeleteView = { ...summary(target, state, !flushed.complete), revision: seal(owner, state.key) };
      if (!isGroupDeleteView(data, target) || Buffer.byteLength(JSON.stringify(data)) > LIMIT.responseBytes) return reject('too_large');
      return { data, assertRecoveryCurrent: state.check };
    });
  }
  return { read, operations: reviewedChanges<GroupDeleteChange, GroupDeleteTarget, GroupDeleteSummary, GroupDeleteResult>({
    prefix: PREFIX, onSettled: options.onSettled, submitWaits: true,
    parse: raw => isGroupDeleteChange(raw) ? structuredClone(raw) : reject('invalid'),
    async prepare(change, review, current) {
      const { owner } = review, asker = askerOf(owner);
      const state = await capture(change.target, owner, asker, current);
      if (!matches(change.revision, owner, state.key)) return reject('stale');
      // A private review is a second native impact check, including window flush status.
      const flushed = await deps.flush(); current(); state.check();
      const reviewed = summary(change.target, state, !flushed.complete);
      if (!isGroupDeleteSummary(reviewed, change.target) || Buffer.byteLength(JSON.stringify(reviewed)) + 512 > LIMIT.responseBytes) return reject('too_large');
      review.assertion = state.check;
      return { subject: structuredClone(change.target), summary: reviewed,
        apply: async fence => {
          const result: GroupDeleteResult = { stages: GROUP_DELETE_STAGES.map(stage => ({ stage, state: 'not_started' })), members: reviewed.members.map(m => ({ address: m.address, binding: 'unresolved' })) };
          const before = new Set(state.bindings());
          const effects = new Set<string>();
          let tombstoneCompleted = false;
          try {
            fence(); state.check();
            if (!await deps.allowed(asker, change.target.groupProjectId)) return reject('target_unavailable');
            const latest = await deps.state(change.target.groupProjectId); fence(); state.check(); latest.check();
            if (latest.key !== state.key) return reject('stale');
            await withGroupWriteScope({ groupProjectId: change.target.groupProjectId, active: true, effects,
              check: () => { fence(); if (!tombstoneCompleted) state.check(); } }, () => deps.execute(change.target.groupProjectId, state.inventory, {
                check: () => { fence(); if (!tombstoneCompleted) state.check(); },
                started(stage) { result.stages.find(s => s.stage === stage)!.state = 'unresolved'; },
                completed(stage) {
                  // An attempted temp write is not publication. Keep the full original
                  // witness live through every check until beginDelete has completed.
                  if (stage === 'tombstone') tombstoneCompleted = true;
                  result.stages.find(s => s.stage === stage)!.state = 'completed';
                },
              }));
            const after = new Set(state.bindings());
            for (const member of result.members) member.binding = after.has(member.address) ? 'unresolved' : before.has(member.address) ? 'observed_unbound' : 'no_applicable_binding_on_host';
            fence();
            return result.members.some(m => m.binding === 'unresolved') ? { applied: null, error: `${PREFIX}_outcome_unknown`, result } : { applied: true, result };
          } catch (error) {
            // telemetry-exempt: the original receipt carries the refusal or partial outcome.
            if (effects.size === 0) return reject(error instanceof HostOperationError ? error.code.slice(PREFIX.length + 1) : 'stale');
            // Observe each original member independently, including a release that threw midway.
            if (result.stages.find(s => s.stage === 'bindings')!.state !== 'not_started') {
              try {
                const after = new Set(state.bindings());
                for (const member of result.members) member.binding = after.has(member.address) ? 'unresolved' : before.has(member.address) ? 'observed_unbound' : 'no_applicable_binding_on_host';
              } catch { /* telemetry-exempt: retain unknown member evidence on the original receipt. */ }
            }
            return { applied: null, error: `${PREFIX}_outcome_unknown`, result };
          }
        } };
    },
  }) };
}
