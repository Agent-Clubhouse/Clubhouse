/** Paired-desktop deletion uses the local cascade and retains only original-owner outcomes. */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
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
const slotKey = Symbol('group-delete-owner');
interface Slot { owner: string; asker: string; assertion?: () => void }
interface Request { change: GroupDeleteChange; slot: Slot }
export function createAnnexGroupDelete(overrides: Partial<GroupDeleteHostDeps> = {}, options: { onSettled?: (receipt: GroupDeleteReceipt) => void } = {}) {
  const deps = { ...defaults, ...overrides }, key = randomBytes(32), readers = new Map<string, number>();
  let reads = 0;
  const seal = (owner: string, state: Awaited<ReturnType<GroupDeleteHostDeps['state']>>) => createHmac('sha256', key).update(canonical([owner, state.key])).digest('hex');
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
    if (reads >= LIMIT.inFlight || (readers.get(owner) ?? 0) >= LIMIT.perAsker) return reject('busy');
    reads++; readers.set(owner, (readers.get(owner) ?? 0) + 1);
    try {
      // Match local consent: ask open host canvases to save before inventorying.
      const flushed = await deps.flush(); current();
      const state = await capture(target, owner, asker, current);
      const data: GroupDeleteView = { ...summary(target, state, !flushed.complete), revision: seal(owner, state) };
      if (!isGroupDeleteView(data, target) || Buffer.byteLength(JSON.stringify(data)) > LIMIT.responseBytes) return reject('too_large');
      return { data, assertRecoveryCurrent: state.check };
    } finally { reads--; const left = (readers.get(owner) ?? 1) - 1; if (left) readers.set(owner, left); else readers.delete(owner); }
  }
  const adapter: HostOperationAdapter<Request, GroupDeleteTarget, GroupDeleteSummary, GroupDeleteResult> = {
    parse(raw) {
      const box = raw as { raw?: unknown; [slotKey]?: Slot } | null;
      if (!box?.[slotKey]?.owner || !isGroupDeleteChange(box.raw)) return reject('invalid');
      return { change: structuredClone(box.raw), slot: box[slotKey]! };
    },
    async prepare({ change, slot }, current) {
      const state = await capture(change.target, slot.owner, slot.asker, current);
      if (!timingSafeEqual(Buffer.from(seal(slot.owner, state), 'hex'), Buffer.from(change.revision, 'hex'))) return reject('stale');
      // A private review is a second native impact check, including window flush status.
      const flushed = await deps.flush(); current(); state.check();
      const reviewed = summary(change.target, state, !flushed.complete);
      if (!isGroupDeleteSummary(reviewed, change.target) || Buffer.byteLength(JSON.stringify(reviewed)) + 512 > LIMIT.responseBytes) return reject('too_large');
      slot.assertion = state.check;
      return { subject: structuredClone(change.target), summary: reviewed, close: async () => undefined,
        apply: async fence => {
          const result: GroupDeleteResult = { stages: GROUP_DELETE_STAGES.map(stage => ({ stage, state: 'not_started' })), members: reviewed.members.map(m => ({ address: m.address, binding: 'unresolved' })) };
          const before = new Set(state.bindings());
          const effects = new Set<string>();
          let tombstoneCompleted = false;
          try {
            fence(); state.check();
            if (!await deps.allowed(slot.asker, change.target.groupProjectId)) return reject('target_unavailable');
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
  };
  const engine = new AnnexHostOperations(PREFIX, adapter, options);
  return { read, operations: {
    async admit(owner: string, raw: unknown, current: () => void) {
      let asker = '';
      try { const tuple: unknown = JSON.parse(owner); if (Array.isArray(tuple) && typeof tuple[0] === 'string') asker = tuple[0]; } catch { /* telemetry-exempt: malformed owners fail closed without exposing their contents. */ }
      const slot: Slot = { owner, asker };
      const data = await engine.admit(owner, { raw, [slotKey]: slot }, current);
      if (!slot.assertion) return reject('authorization_revoked');
      current(); slot.assertion(); return { data, assertRecoveryCurrent: slot.assertion };
    },
    async submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void) {
      let work: Promise<void> | undefined;
      const receipt = await engine.submit(owner, raw, current, task => { work = task; track?.(task); });
      if (work) await work;
      return engine.status(owner, receipt.operation, current);
    },
    status: (owner: string, operation: string, current: () => void) => engine.status(owner, operation, current),
    close: () => engine.close(),
  } };
}
