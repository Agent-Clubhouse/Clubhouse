/**
 * A paired person's read-only preview of a scope change of a group project this computer holds (#3999).
 * Human-paired route only: no agent, grant or tool reaches it. It runs the host's own scope preview
 * and changes nothing: no admission, no submit, no membership or board effect.
 */
import { HostOperationError } from './annex-host-operations';
import { groupProjectHost, GroupProjectHostError } from './group-project-host';
import type { GroupProjectScope } from '../../shared/group-project-types';
import {
  GROUP_SCOPE_ERROR_PREFIX as PREFIX, isGroupScopePreview, isGroupScopeTarget, isGroupScopeValue,
  type GroupScopePreview, type GroupScopeTarget,
} from '../../shared/remote-group-scope';

const reject = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };

const defaults = {
  preview: (id: string, scope: GroupProjectScope) => groupProjectHost.previewScope(id, scope),
  /** Null when the record is hidden, gone or only a copy. */
  record: (id: string) => groupProjectHost.boardRecordWitness(id),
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
  async function read(target: GroupScopeTarget, scope: GroupProjectScope, owner: string, asker: string, current: () => void): Promise<GuardedGroupScopeAnswer> {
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
    let preview: Awaited<ReturnType<GroupScopeHostDeps['preview']>>;
    try { preview = await deps.preview(id, structuredClone(scope)); }
    catch (error) {
      // telemetry-exempt: refused with a closed code only; host error text never reaches the controller.
      return hostRefusal(error);
    }
    // Holds while the group record (its host and saved scope) is the one the preview read.
    const assertion = () => { if (deps.record(id) !== record) reject('stale'); };
    current(); assertion();
    const data: GroupScopePreview = { version: 1, target: { groupProjectId: id }, scope: structuredClone(preview.scope),
      leaving: preview.leaving.map(member), returning: preview.returning.map(member) };
    if (!isGroupScopePreview(data, target, scope)) return reject('unavailable');
    return { data, assertRecoveryCurrent: assertion };
  }
  return { read };
}

const member = (m: { address: string; name: string; projectId?: string }) =>
  ({ address: m.address, name: m.name, ...(m.projectId !== undefined && { projectId: m.projectId }) });
