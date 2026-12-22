/**
 * A paired person's reviewed trim or clear of a group project board on this computer (#3999).
 * Human-paired routes only: no agent, grant or tool reaches it. The host previews exactly what
 * would go; the existing admission engine applies that preview at most once; a lost reply is
 * recovered by GET only.
 */
import { HostOperationError, type PreparedHostOperation } from './annex-host-operations';
import { reviewedChanges, revisionSeal, type Guarded } from './annex-reviewed-changes';
import { groupProjectHost, GroupProjectHostError } from './group-project-host';
import { withGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import {
  GROUP_BOARD_ERROR_PREFIX as PREFIX, GROUP_BOARD_LIMITS, isGroupBoardChange, isGroupBoardSummary, isGroupBoardTarget, isGroupBoardView,
  type GroupBoardChange, type GroupBoardResult, type GroupBoardSummary, type GroupBoardTarget, type GroupBoardView,
} from '../../shared/remote-group-board';
import type { HostOperationReceipt } from '../../shared/remote-host-operation';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
type Limits = { maxPerTopic: number; maxTotal: number };
type State = Awaited<ReturnType<typeof groupProjectHost.boardRetentionState>>;

const defaults = {
  state: (id: string, limits: Limits | null) => groupProjectHost.boardRetentionState(id, limits),
  record: (id: string) => groupProjectHost.boardRecordWitness(id),
  revision: (id: string) => groupProjectHost.boardRevisionWitness(id),
  exclusive: <T>(id: string, fn: () => Promise<T>) => groupProjectHost.exclusive(id, fn),
  clear: (id: string) => groupProjectHost.clearAll(id, { withinExclusive: true }),
  retain: (id: string, limits: Limits) => groupProjectHost.setRetention(id, limits.maxPerTopic, limits.maxTotal, { withinExclusive: true }),
  /** One durable write of what the change left in memory. */
  persist: (id: string) => groupProjectHost.persistBoard(id),
};
export type GroupBoardHostDeps = typeof defaults;

const witness = (target: GroupBoardTarget, state: State) =>
  JSON.stringify([target.groupProjectId, state.record, state.membership, state.preview.revision, state.saved.maxPerTopic, state.saved.maxTotal]);

function hostRefusal(error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  if (error instanceof GroupProjectHostError) return reject(error.code === 'not_host' ? 'not_host' : error.code === 'not_found' ? 'target_unavailable' : 'unavailable');
  return reject('unavailable');
}

/** Separate factory: the retained intent holds no reference to the ended review request or its assertion. */
function boardApply(deps: GroupBoardHostDeps, target: GroupBoardTarget, change: GroupBoardChange, expected: State): PreparedHostOperation<GroupBoardTarget, GroupBoardSummary, GroupBoardResult>['apply'] {
  const id = target.groupProjectId, limits = change.action === 'retention' ? { maxPerTopic: change.maxPerTopic, maxTotal: change.maxTotal } : null;
  return async fence => {
    let scope: GroupWriteScope | undefined;
    try {
      return await deps.exclusive(id, async () => {
        // Re-read under the held queue: the record, membership, board and exact removals must be the reviewed ones.
        const latest = await deps.state(id, limits);
        fence();
        if (witness(target, latest) !== witness(target, expected) || latest.preview.digest !== expected.preview.digest) reject('stale');
        const held: GroupWriteScope = { groupProjectId: id, effects: new Set(), active: true, check: () => {
          fence();
          // Until this change's own board or record effect, both must still be the reviewed ones.
          if (!held.effects.has('clear') && !held.effects.has('trim') && deps.revision(id) !== expected.preview.revision) reject('stale');
          if (!held.effects.has('record') && deps.record(id) !== expected.record) reject('stale');
        } };
        scope = held;
        return withGroupWriteScope(held, async () => {
          const removed = limits ? await deps.retain(id, limits) : await deps.clear(id);
          if (held.effects.size) await deps.persist(id);
          return { applied: true, result: { removed } };
        });
      });
    } catch (error) {
      // telemetry-exempt: the settled receipt carries a closed code, and the host's REST span records the route.
      // Any admitted native effect makes a later failure unknowable; never claim it was rolled back.
      if (scope?.effects.size) return { applied: null, error: `${PREFIX}_outcome_unknown` };
      return hostRefusal(error);
    }
  };
}

/** Uses the existing admission engine; no independent ledger, replay store or retry loop. */
export function createAnnexGroupBoard(overrides: Partial<GroupBoardHostDeps> = {}, options: { onSettled?: (receipt: HostOperationReceipt<GroupBoardTarget, GroupBoardResult>) => void } = {}) {
  const deps = { ...defaults, ...overrides }, { seal, matches } = revisionSeal();
  async function capture(target: GroupBoardTarget, limits: Limits | null, current: () => void): Promise<State> {
    current();
    if (!isGroupBoardTarget(target)) return reject('invalid');
    let state: State;
    try { state = await deps.state(target.groupProjectId, limits); }
    catch (error) {
      // telemetry-exempt: refused with a closed code only; host error text never reaches the controller.
      return hostRefusal(error);
    }
    current();
    return state;
  }
  /** Holds while the group record and board are the ones captured; the route adds pairing and request lifetime. */
  const sameBoard = (target: GroupBoardTarget, state: State) => () => {
    if (deps.record(target.groupProjectId) !== state.record || deps.revision(target.groupProjectId) !== state.preview.revision) reject('stale');
  };
  async function read(target: GroupBoardTarget, owner: string, current: () => void): Promise<Guarded<GroupBoardView>> {
    if (!owner) return reject('authorization_revoked');
    const state = await capture(target, null, current);
    const data: GroupBoardView = { version: 1, target: structuredClone(target), revision: seal(owner, witness(target, state)),
      maxPerTopic: Math.min(state.saved.maxPerTopic, GROUP_BOARD_LIMITS.maxLimit), maxTotal: Math.min(state.saved.maxTotal, GROUP_BOARD_LIMITS.maxLimit),
      messageCount: state.preview.messageCount, topicCount: state.preview.topicCount };
    if (!isGroupBoardView(data, target)) return reject('unavailable');
    const assertion = sameBoard(target, state);
    current(); assertion();
    return { data, assertRecoveryCurrent: assertion };
  }
  return { read, operations: reviewedChanges<GroupBoardChange, GroupBoardTarget, GroupBoardSummary, GroupBoardResult>({
    prefix: PREFIX, onSettled: options.onSettled,
    parse: raw => isGroupBoardChange(raw) ? structuredClone(raw) : reject('invalid'),
    async prepare(change, review, current) {
      const limits = change.action === 'retention' ? { maxPerTopic: change.maxPerTopic, maxTotal: change.maxTotal } : null;
      const state = await capture(change.target, limits, current);
      if (!matches(change.revision, review.owner, witness(change.target, state))) return reject('stale');
      if (state.preview.topics.length > GROUP_BOARD_LIMITS.previewTopics) return reject('too_large');
      const summary: GroupBoardSummary = { action: change.action, ...(limits ?? {}), remove: state.preview.remove, topics: structuredClone(state.preview.topics) };
      // Refuse a preview that could not be returned whole, before reserving anything.
      if (Buffer.byteLength(JSON.stringify(summary)) > GROUP_BOARD_LIMITS.previewBytes) return reject('too_large');
      if (!isGroupBoardSummary(summary)) return reject('unavailable');
      const assertion = sameBoard(change.target, state);
      current(); assertion(); review.assertion = assertion;
      return { subject: structuredClone(change.target), summary,
        apply: boardApply(deps, structuredClone(change.target), structuredClone(change), state) };
    },
  }) };
}
