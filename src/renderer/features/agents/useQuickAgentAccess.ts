import { accessFromLegacy, type AccessLevel } from '../../../shared/agent-access';
import { useReadFor } from '../../hooks/useRead';
import { useDefaultAccess } from './AccessSelect';

/**
 * Where a quick agent form's Access picker starts (#2761): the parent
 * agent's quick agent defaults when they set a level, else the app's Default
 * access. `defaultAccess` is what the form passes to spawnQuickAgent as its
 * fallback, so a level the person never changed is resolved there, the same
 * way, at spawn time.
 */
export function useQuickAgentAccess(projectPath: string | undefined, parentAgentId: string | undefined): { start: AccessLevel; defaultAccess: AccessLevel } {
  const defaultAccess = useDefaultAccess();
  // Without the parent's defaults the picker starts at the Default access, which the person can see and change.
  const parentLevel = useReadFor<AccessLevel | undefined>(!!projectPath && !!parentAgentId, [projectPath, parentAgentId], async () => {
    const d = (await window.clubhouse.agent.getDurableConfig(projectPath!, parentAgentId!))?.quickAgentDefaults;
    return d?.access ?? (d?.freeAgentMode !== undefined ? accessFromLegacy(d.freeAgentMode, undefined) : undefined);
  }, undefined);
  return { start: parentLevel ?? defaultAccess, defaultAccess };
}
