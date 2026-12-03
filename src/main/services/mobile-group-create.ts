/** A human command on this paired desktop; never a tool or a network create adapter. */
import { canonical } from '../../shared/canonical';
import { isMobileGroupCreateInput, type MobileGroupCreateInput, type MobileGroupCreateResult } from '../../shared/mobile-group-create';
import { resolveGroupProjectScope } from '../../shared/group-project-scope';
import { currentSettingsOrigin } from './settings-audit';
import * as projectStore from './project-store';
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { retireGroupCreationBoard } from './group-project-bulletin';
import { releaseMembershipBindings } from './group-project-membership';
import { createManagedGroupProject } from './group-project-management';
import { withGroupWriteScope, withoutGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import { MobileControlError } from './mobile-control';

export async function runMobileGroupCreate(input: MobileGroupCreateInput, current: () => void): Promise<MobileGroupCreateResult> {
  current();
  const origin = currentSettingsOrigin();
  if (!origin.actorId || origin.surface !== 'mobile' && origin.surface !== 'annex_desktop') throw new MobileControlError('human_required', 403);
  if (!isMobileGroupCreateInput(input)) throw new MobileControlError('invalid_command', 400);
  input = structuredClone(input);
  const version = projectStore.projectRegistryMutationState(), host = groupProjectHost.selfMachine(), options = groupProjectHost.scopeOptions();
  const check = () => {
    current(); const now = projectStore.projectRegistryMutationState();
    if (version.pending || now.pending || now.generation !== version.generation || groupProjectHost.selfMachine() !== host
      || canonical(groupProjectHost.scopeOptions()) !== canonical(options)) throw new MobileControlError('group_create_stale');
  };
  const registered = new Set((await projectStore.list()).map(project => project.id)); check();
  let resolved;
  try { resolved = resolveGroupProjectScope({ scope: input.scope }, registered, options.network); }
  catch { throw new MobileControlError('invalid_scope', 400); }
  const scope: GroupWriteScope = { groupProjectId: '', active: true, effects: new Set(), check, creation: { published: false, notifications: [] } };
  try {
    return await withGroupWriteScope(scope, async () => {
      try {
        const created = await createManagedGroupProject(input.name.trim(), { scope: resolved, ...(input.membership && { membership: structuredClone(input.membership) }) });
        check();
        if (!scope.creation!.published || created.id !== scope.groupProjectId) throw new Error('Creation is unconfirmed.');
        return { version: 1, groupProjectId: created.id, name: created.name, scope: resolved };
      } catch (error) {
        if (!scope.creation!.published && scope.groupProjectId) {
          groupProjectRegistry.discardCreation(scope.groupProjectId);
          retireGroupCreationBoard(scope.groupProjectId);
          withoutGroupWriteScope(() => releaseMembershipBindings(scope.groupProjectId));
        }
        if (scope.effects.size) throw new MobileControlError('group_create_outcome_unknown', 409, 'failed');
        if (error instanceof MobileControlError) throw error;
        throw new MobileControlError('group_create_refused');
      }
    });
  } finally { scope.active = false; scope.creation!.notifications.length = 0; }
}
