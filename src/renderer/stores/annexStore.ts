import { create } from 'zustand';
import { useToastStore } from './toastStore';
import type { AnnexDevice, AnnexSettings, AnnexStatus } from '../../shared/types';

const DEFAULT_SETTINGS: AnnexSettings = {
  enableServer: false,
  enableClient: false,
  loopbackOnly: false,
  deviceName: '',
  alias: '',
  icon: 'computer',
  color: 'indigo',
  autoReconnect: true,
};

const DEFAULT_STATUS: AnnexStatus = {
  advertising: false,
  port: 0,
  pin: '',
  connectedCount: 0,
  fingerprint: '',
  alias: '',
  icon: 'computer',
  color: 'indigo',
};

interface AnnexStoreState {
  settings: AnnexSettings;
  status: AnnexStatus;
  loadSettings: () => Promise<void>;
  saveSettings: (settings: AnnexSettings) => Promise<void>;
  loadStatus: () => Promise<void>;
  regeneratePin: () => Promise<void>;
  /** Reopens pairing after too many wrong PINs paused it. */
  allowPairingAgain: () => Promise<void>;
  purgeServerConfig: () => Promise<void>;
  /** Every paired device, whichever way it's paired, with where it stands (#3057). */
  devices: AnnexDevice[];
  loadDevices: () => Promise<void>;
  /** Removes a device and ends its connections at once, whichever way it's paired. */
  removeDevice: (fingerprint: string) => Promise<void>;
  /** Renames a network member everywhere (#3067). */
  renameDevice: (fingerprint: string, name: string) => Promise<boolean>;
}

/** Shows the status `read` returns. A failed read keeps what is shown: main handles the error. */
async function showStatus(read: () => Promise<AnnexStatus>): Promise<void> {
  try {
    const status = await read();
    useAnnexStore.setState({ status: status || DEFAULT_STATUS });
  } catch {
    // Keep what is shown
  }
}

let pendingSave: { settings: AnnexSettings; confirmed: Promise<AnnexSettings> } | undefined;

export const useAnnexStore = create<AnnexStoreState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  status: DEFAULT_STATUS,
  devices: [],

  loadSettings: async () => {
    const before = get().settings;
    const saving = pendingSave;
    try {
      const [settings, status] = await Promise.all([
        window.clubhouse.annex.getSettings(),
        window.clubhouse.annex.getStatus(),
      ]);
      set({
        ...(!saving && get().settings === before && { settings: settings || DEFAULT_SETTINGS }),
        status: status || DEFAULT_STATUS,
      });
    } catch {
      // Keep defaults
    }
  },

  saveSettings: async (settings: AnnexSettings) => {
    const before = get().settings;
    const previousSave = pendingSave?.settings === before ? pendingSave : undefined;
    const attempted = { ...settings };
    const confirmed = Promise.resolve()
      .then(() => window.clubhouse.annex.saveSettings(attempted))
      .then(() => attempted, async () => {
        // Main serializes whole-settings writes. Wait for the prior outcome
        // before restoring anything, since its optimistic settings may fail too.
        const saved = await (previousSave?.confirmed ?? before);
        if (pendingSave === save && get().settings === attempted) {
          set({ settings: saved });
          useToastStore.getState().addToast('Couldn’t save Annex settings. Try again.', 'error');
        }
        return saved;
      });
    const save = { settings: attempted, confirmed };
    pendingSave = save;
    set({ settings: attempted });
    await confirmed;
    if (pendingSave === save) pendingSave = undefined;
  },

  loadStatus: () => showStatus(() => window.clubhouse.annex.getStatus()),
  regeneratePin: () => showStatus(() => window.clubhouse.annex.regeneratePin()),
  allowPairingAgain: () => showStatus(async () => {
    await window.clubhouse.annex.unlockPairing();
    return window.clubhouse.annex.getStatus();
  }),

  purgeServerConfig: async () => {
    // A reset that didn't finish rejects, so the caller can't take it for done.
    await window.clubhouse.annex.purgeServerConfig();
    set({ status: DEFAULT_STATUS, devices: [] });
    try {
      // Main keeps the names through a reset, so show what it saved rather than blank defaults.
      const settings = await window.clubhouse.annex.getSettings();
      set({ settings: settings ? { ...DEFAULT_SETTINGS, ...settings } : DEFAULT_SETTINGS });
    } catch {
      // The reset itself finished; the next settings load shows what main saved.
    }
  },

  renameDevice: async (fingerprint: string, name: string) => {
    try {
      const ok = await window.clubhouse.annex.renameDevice(fingerprint, name);
      if (!ok) return false;
      // The fresh list arrives via onDevicesChanged; show the name at once.
      set((state) => ({ devices: state.devices.map((d) => (d.fingerprint === fingerprint ? { ...d, alias: name } : d)) }));
      return true;
    } catch {
      return false;
    }
  },

  loadDevices: async () => {
    try {
      const devices = await window.clubhouse.annex.listDevices();
      set({ devices: Array.isArray(devices) ? devices : [] });
    } catch {
      // Keep the current list
    }
  },

  removeDevice: async (fingerprint: string) => {
    try {
      await window.clubhouse.annex.removeDevice(fingerprint);
      // The fresh list arrives via onDevicesChanged; drop it here too so the row goes at once.
      set((state) => ({ devices: state.devices.filter((d) => d.fingerprint !== fingerprint) }));
    } catch {
      // Error handled in main
    }
  },
}));

/** Keep `devices` fresh from main's broadcasts. */
export function subscribeAnnexDevices(): () => void {
  return window.clubhouse.annex.onDevicesChanged((devices) => {
    useAnnexStore.setState({ devices });
  });
}

/** Listen for status updates pushed from main process. */
export function initAnnexListener(): () => void {
  return window.clubhouse.annex.onStatusChanged((status) => {
    useAnnexStore.setState({ status: status as AnnexStatus });
  });
}
