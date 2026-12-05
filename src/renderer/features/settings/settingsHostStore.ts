import { create } from 'zustand';
import { useAnnexClientStore, type SatelliteConnection } from '../../stores/annexClientStore';
import { useUIStore } from '../../stores/uiStore';
import { getDisplayedHost } from '../../chrome/useDisplayedHost';
import { hostOf } from '../../chrome/hosts';
import { satelliteName } from '../../hooks/useSatelliteName';

interface SettingsHostState {
  /** Which computer Settings is editing: null for this computer, or a paired satellite id. */
  hostId: string | null;
  setHostId: (hostId: string | null) => void;
}

function findSatellite(satellites: SatelliteConnection[], hostId: string | null): SatelliteConnection | null {
  if (!hostId) return null;
  return satellites.find((s) => s.id === hostId || (s.fingerprint && s.fingerprint === hostId)) ?? null;
}

function normalizeHostId(hostId: string | null): string | null {
  if (!hostId) return null;
  const sat = findSatellite(useAnnexClientStore.getState().satellites, hostId);
  return sat ? sat.id : null;
}

export const useSettingsHostStore = create<SettingsHostState>((set, get) => ({
  hostId: null,
  setHostId: (requested) => {
    const next = normalizeHostId(requested);
    if (get().hostId !== next) {
      set({ hostId: next });
    }
    const ui = useUIStore.getState();
    if (ui.settingsContext !== 'app' && hostOf(ui.settingsContext) !== next) {
      ui.setSettingsContext('app');
    }
  },
}));

// When entering Settings, default to the computer currently displayed on screen (#4700).
useUIStore.subscribe((state, prev) => {
  const enteredSettings = state.explorerTab === 'settings' && prev.explorerTab !== 'settings';
  const contextChangedToProject = state.settingsContext !== prev.settingsContext && state.settingsContext !== 'app';
  if (enteredSettings) {
    const target = contextChangedToProject
      ? hostOf(state.settingsContext)
      : getDisplayedHost(prev.explorerTab);
    const normalized = normalizeHostId(target);
    if (useSettingsHostStore.getState().hostId !== normalized) {
      useSettingsHostStore.setState({ hostId: normalized });
    }
    if (state.settingsContext !== 'app' && hostOf(state.settingsContext) !== normalized) {
      useUIStore.getState().setSettingsContext('app');
    }
  } else if (state.explorerTab === 'settings' && contextChangedToProject) {
    const normalized = normalizeHostId(hostOf(state.settingsContext));
    if (useSettingsHostStore.getState().hostId !== normalized) {
      useSettingsHostStore.setState({ hostId: normalized });
    }
  }
});

// If the selected paired computer is unpaired, fall back to this computer.
useAnnexClientStore.subscribe((state) => {
  const current = useSettingsHostStore.getState().hostId;
  if (current && !findSatellite(state.satellites, current)) {
    useSettingsHostStore.getState().setHostId(null);
  }
});

export interface ResolvedSettingsHost {
  satellite: SatelliteConnection | null;
  hostId: string | null;
  fingerprint: string | null;
  hostName: string;
  connected: boolean;
}

export function useSettingsHost(): ResolvedSettingsHost {
  const hostId = useSettingsHostStore((s) => s.hostId);
  const satellites = useAnnexClientStore((s) => s.satellites);
  const satellite = findSatellite(satellites, hostId);
  if (!satellite) {
    return { satellite: null, hostId: null, fingerprint: null, hostName: 'this computer', connected: true };
  }
  return {
    satellite,
    hostId: satellite.id,
    fingerprint: satellite.fingerprint || satellite.id,
    hostName: satelliteName(satellite) || 'Other computer',
    connected: satellite.state === 'connected' && !satellite.needsPairing,
  };
}

/** Label for a paired computer option, adding a fingerprint tail only when aliases collide. */
export function settingsComputerOptionLabel(
  satellite: Pick<SatelliteConnection, 'id' | 'alias' | 'fingerprint' | 'state' | 'needsPairing' | 'snapshot'>,
  all: ReadonlyArray<Pick<SatelliteConnection, 'id' | 'alias' | 'fingerprint' | 'snapshot'>>,
): string {
  const base = satelliteName(satellite) || 'Other computer';
  const duplicates = all.filter((other) => (satelliteName(other) || 'Other computer').toLowerCase() === base.toLowerCase());
  const tail = duplicates.length > 1 && satellite.fingerprint
    ? ` (${satellite.fingerprint.replace(/:/g, '').toUpperCase().slice(-4)})`
    : '';
  const status = satellite.needsPairing ? ' (needs pairing)' : satellite.state !== 'connected' ? ' (offline)' : '';
  return `${base}${tail}${status}`;
}
