import { useDispatcherWorkOpen } from '../features/dispatcher/dispatcherDebug';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useRemoteDispatcherSelection } from '../features/dispatcher/remoteDispatcherSelection';
import { useFollowedLead } from '../features/dispatcher/leadStore';
import { useDispatcherAgentId } from '../features/dispatcher/dispatcherStore';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';
import { useChromeStore } from './chromeStore';
import { useChromeFlagStore } from './chromeFlag';
import { hostOf } from './hosts';

/** The computer whose content is visible, rather than the host retained underneath an app page. */
export function useDisplayedHost(): string | null {
  const enabled = useChromeFlagStore(s => s.enabled);
  const host = useUIStore(s => s.activeHostId);
  const tab = useUIStore(s => s.explorerTab);
  const dispatcherOpen = useUIStore(s => s.dispatcherOpen);
  const project = useProjectStore(s => s.activeProjectId);
  const newAgent = useChromeStore(s => s.newAgent);
  const tour = useWelcomeTourStore(s => s.open);
  const dispatcher = useDispatcherAgentId();
  const work = useDispatcherWorkOpen();
  const machine = useRemoteDispatcherSelection(s => s.machine);
  const local = useRemoteDispatcherSelection(s => s.local);
  const followed = useFollowedLead();
  const satellites = useAnnexClientStore(s => s.satellites);
  if (!enabled) return host;
  if (tour) return null;
  if (newAgent) return newAgent.projectId ? hostOf(newAgent.projectId) : host;
  if (tab === 'settings' || tab === 'help' || tab.startsWith('plugin:app:')) return null;
  if (dispatcherOpen && dispatcher) {
    const target = machine ?? (local || work ? null : followed?.state.lead?.machine);
    return target ? satellites.find(s => s.fingerprint.toLowerCase() === target.toLowerCase())?.id ?? null : null;
  }
  return project ? hostOf(project) : host;
}
