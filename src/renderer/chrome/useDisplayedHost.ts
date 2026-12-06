import { useDispatcherDebugStore, useDispatcherWorkOpen } from '../features/dispatcher/dispatcherDebug';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAnnexClientStore, type SatelliteConnection } from '../stores/annexClientStore';
import { useRemoteDispatcherSelection } from '../features/dispatcher/remoteDispatcherSelection';
import { useFollowedLead, useLeadStore } from '../features/dispatcher/leadStore';
import { useDispatcherAgentId, useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';
import { useChromeStore } from './chromeStore';
import { useChromeFlagStore } from './chromeFlag';
import { hostOf } from './hosts';

interface DisplayedHostInput {
  enabled: boolean;
  host: string | null;
  tab: string;
  dispatcherOpen: boolean;
  project: string | null;
  newAgent: { projectId?: string } | null;
  tour: boolean;
  dispatcher: string | null;
  work: boolean;
  machine: string | null;
  local: boolean;
  followedMachine: string | null;
  satellites: Pick<SatelliteConnection, 'id' | 'fingerprint'>[];
}

export function resolveDisplayedHost(input: DisplayedHostInput): string | null {
  if (!input.enabled) return input.host;
  if (input.tour) return null;
  if (input.newAgent) return input.newAgent.projectId ? hostOf(input.newAgent.projectId) : input.host;
  if (input.tab === 'settings' || input.tab === 'help' || input.tab.startsWith('plugin:app:')) return null;
  if (input.dispatcherOpen && input.dispatcher) {
    const target = input.machine ?? (input.local || input.work ? null : input.followedMachine);
    return target ? input.satellites.find(s => s.fingerprint.toLowerCase() === target.toLowerCase())?.id ?? null : null;
  }
  return input.project ? hostOf(input.project) : input.host;
}

/** Synchronous read of the displayed computer, optionally substituting the tab from before entering Settings. */
export function getDisplayedHost(tabOverride?: string): string | null {
  const ui = useUIStore.getState();
  const dispatcherState = useDispatcherStore.getState();
  const debug = useDispatcherDebugStore.getState();
  const remoteDispatcher = useRemoteDispatcherSelection.getState();
  const lead = useLeadStore.getState().state;
  return resolveDisplayedHost({
    enabled: useChromeFlagStore.getState().enabled,
    host: ui.activeHostId,
    tab: tabOverride ?? ui.explorerTab,
    dispatcherOpen: ui.dispatcherOpen,
    project: useProjectStore.getState().activeProjectId,
    newAgent: useChromeStore.getState().newAgent,
    tour: useWelcomeTourStore.getState().open,
    dispatcher: dispatcherState.project ? dispatcherState.state?.chatAgentId ?? null : null,
    work: debug.on && debug.workOpen,
    machine: remoteDispatcher.machine,
    local: remoteDispatcher.local,
    followedMachine: lead?.following ? lead.lead?.machine ?? null : null,
    satellites: useAnnexClientStore.getState().satellites,
  });
}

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
  return resolveDisplayedHost({
    enabled,
    host,
    tab,
    dispatcherOpen,
    project,
    newAgent,
    tour,
    dispatcher,
    work,
    machine,
    local,
    followedMachine: followed?.state.lead?.machine ?? null,
    satellites,
  });
}
