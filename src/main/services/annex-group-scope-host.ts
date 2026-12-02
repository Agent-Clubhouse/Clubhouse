/**
 * A paired person's read-only preview of a scope change of a group project this computer holds (#3999).
 * Human-paired route only: no agent, grant or tool reaches it. It runs the host's own scope preview
 * and changes nothing: no admission, no submit, no membership or board effect.
 *
 * One side effect remains, by choice (#4136): the host's first use of any group project, here or
 * anywhere (the roster gate's `get` and the preview's own lookup both go through it), finishes a
 * group-project delete an earlier run was interrupted in (`reconcile`). Skipping that for this
 * route is not safe: a record whose tombstone is not yet reconciled is one being deleted, and must
 * not be previewed as if it were live. The reconcile also runs once per process, on the first list
 * or get from the app's own windows, so this route neither adds an effect nor reveals one.
 */
import { HostOperationError } from './annex-host-operations';
import { groupProjectHost, GroupProjectHostError } from './group-project-host';
import type { GroupProjectScope } from '../../shared/group-project-types';
import {
  GROUP_SCOPE_ERROR_PREFIX as PREFIX, GROUP_SCOPE_LIMITS, isGroupScopePreview, isGroupScopeTarget, isGroupScopeValue,
  type GroupScopePreview, type GroupScopeTarget,
} from '../../shared/remote-group-scope';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };

/**
 * Per group project, how many membership changes this host has announced. A synchronous witness of
 * membership: the file is read asynchronously, but a change always announces itself. Counted from
 * the first read, which installs the listener before it takes its snapshot.
 */
const membershipRevisions = new Map<string, number>();
let membershipWatched = false;
function membershipRevision(id: string): number {
  if (!membershipWatched) {
    membershipWatched = true;
    groupProjectHost.onChange(change => {
      if (change.part === 'membership') membershipRevisions.set(change.groupProjectId, (membershipRevisions.get(change.groupProjectId) ?? 0) + 1);
    });
  }
  return membershipRevisions.get(id) ?? 0;
}

const defaults = {
  preview: (id: string, scope: GroupProjectScope) => groupProjectHost.previewScope(id, scope),
  /** Null when the record is hidden, gone or only a copy. */
  record: (id: string) => groupProjectHost.boardRecordWitness(id),
  /** Changes whenever the group project's membership is changed. */
  membership: (id: string) => membershipRevision(id),
  /**
   * The roster gate (group-project-roster.ts): only a Network member asking about a Network-reach group
   * project this computer holds (not a copy). One answer for every refusal.
   */
  allowed: async (asker: string, id: string): Promise<boolean> => {
    if (!asker || !groupProjectHost.isNetworkMember(asker.toLowerCase()) || !groupProjectHost.selfMachine()) return false;
    const project = await groupProjectHost.get(id).catch((): null => null);
    return !!project && !groupProjectHost.isReplica(project) && project.scope?.reach === 'network';
  },
};
export type GroupScopeHostDeps = typeof defaults;
/** Main-only carrier. Neither the assertion nor the host witness belongs in a DTO. */
export interface GuardedGroupScopeAnswer { data: GroupScopePreview; assertRecoveryCurrent(): void }

function hostRefusal(error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  if (error instanceof GroupProjectHostError) {
    return reject(error.code === 'not_host' ? 'not_host' : error.code === 'not_found' ? 'target_unavailable'
      : error.code === 'invalid' ? 'invalid' : error.code === 'network_unavailable' ? 'network_unavailable' : 'unavailable');
  }
  return reject('unavailable');
}

export function createAnnexGroupScope(overrides: Partial<GroupScopeHostDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  /** Previews in flight per asker. A read keeps nothing afterwards, so the cap is on concurrency, like the per-owner admission cap. */
  const inFlight = new Map<string, number>();
  let total = 0;
  async function read(target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void): Promise<GuardedGroupScopeAnswer> {
    const key = asker.toLowerCase();
    if (key) {
      // Counted before the roster gate, so a refused asker is bounded too and the code says nothing about the group.
      if ((inFlight.get(key) ?? 0) >= GROUP_SCOPE_LIMITS.perAsker || total >= GROUP_SCOPE_LIMITS.inFlight) return reject('busy');
      inFlight.set(key, (inFlight.get(key) ?? 0) + 1); total++;
    }
    try { return await run(target, scope, owner, asker, current); }
    finally {
      if (key) { total--; const left = (inFlight.get(key) ?? 1) - 1; if (left > 0) inFlight.set(key, left); else inFlight.delete(key); }
    }
  }
  async function run(target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void): Promise<GuardedGroupScopeAnswer> {
    if (!owner) return reject('authorization_revoked');
    current();
    if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) return reject('invalid');
    const id = target.groupProjectId;
    let allowed = false;
    try { allowed = await deps.allowed(asker, id); }
    catch {
      // telemetry-exempt: one indistinguishable refusal; nothing about the group or asker is returned.
      allowed = false;
    }
    current();
    // Before any preview runs: not a member, not shared, not held here and not found all read the same.
    if (!allowed) return reject('target_unavailable');
    const record = deps.record(id);
    if (!record) return reject('target_unavailable');
    const membership = deps.membership(id);
    let preview: Awaited<ReturnType<GroupScopeHostDeps['preview']>>;
    try { preview = await deps.preview(id, structuredClone(scope)); }
    catch (error) {
      // telemetry-exempt: refused with a closed code only; host error text never reaches the controller.
      return hostRefusal(error);
    }
    // Holds while the group record (its host and saved scope) and its membership are the ones the preview read.
    const assertion = () => { if (deps.record(id) !== record || deps.membership(id) !== membership) reject('stale'); };
    current(); assertion();
    const data: GroupScopePreview = { version: 1, target: { groupProjectId: id }, scope: structuredClone(preview.scope),
      leaving: preview.leaving.map(member), returning: preview.returning.map(member) };
    // A typed answer, not a 503: the controller can tell the preview is too big to carry.
    if (data.leaving.length > GROUP_SCOPE_LIMITS.members || data.returning.length > GROUP_SCOPE_LIMITS.members
      || Buffer.byteLength(JSON.stringify(data)) > GROUP_SCOPE_LIMITS.responseBytes) return reject('too_large');
    if (!isGroupScopePreview(data, target, scope)) return reject('unavailable');
    return { data, assertRecoveryCurrent: assertion };
  }
  return { read };
}

const member = (m: { address: string; name: string; projectId?: string }) =>
  ({ address: m.address, name: m.name, ...(m.projectId !== undefined && { projectId: m.projectId }) });
