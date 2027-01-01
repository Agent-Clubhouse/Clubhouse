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
    // telemetry-exempt: a failed status read keeps what is shown; main handles the error
  }
}

let generation = 0;
let activeMutation: number | undefined;
let pendingWrites: Promise<void> | undefined;
let confirmed = { generation: 0, settings: DEFAULT_SETTINGS };

function confirm(operation: number, settings: AnnexSettings): void {
  if (operation >= confirmed.generation) confirmed = { generation: operation, settings };
}

/** Main orders the writes. Track their outcomes separately from any follow-up readback. */
function trackWrite(write: Promise<unknown>): Promise<void> | undefined {
  const previous = pendingWrites;
  const settled = Promise.allSettled([previous, write]).then(() => {
    if (pendingWrites === settled) pendingWrites = undefined;
  });
  pendingWrites = settled;
  return previous;
}

async function readSettingsAfterFailure(
  operation: number,
  previous: Promise<void> | undefined,
): Promise<AnnexSettings | undefined> {
  if (operation !== generation) return;
  // Prior writes can still supply a confirmed fallback if the readback fails.
  await previous;
  if (operation !== generation) return;
  try {
    const saved = await window.clubhouse.annex.getSettings();
    if (saved && operation === generation) confirm(operation, saved);
  } catch {
    // telemetry-exempt: use the last confirmed settings and let the caller surface the mutation failure.
  }
  return operation === generation ? confirmed.settings : undefined;
}

export const useAnnexStore = create<AnnexStoreState>((set) => ({
  settings: DEFAULT_SETTINGS,
  status: DEFAULT_STATUS,
  devices: [],

  loadSettings: async () => {
    const duringMutation = activeMutation !== undefined;
    const operation = duringMutation ? generation : ++generation;
    try {
      const [settings, status] = await Promise.all([
        window.clubhouse.annex.getSettings(),
        window.clubhouse.annex.getStatus(),
      ]);
      if (operation !== generation) return;
      // A read begun during a mutation may describe the previous settings.
      if (!duringMutation) confirm(operation, settings || DEFAULT_SETTINGS);
      set({
        ...(!duringMutation && { settings: confirmed.settings }),
        status: status || DEFAULT_STATUS,
      });
    } catch {
      // telemetry-exempt: a failed read keeps what is shown; main handles the error
    }
  },

  saveSettings: async (settings: AnnexSettings) => {
    const operation = ++generation;
    activeMutation = operation;
    const attempted = { ...settings };
    const write = Promise.resolve()
      .then(() => window.clubhouse.annex.saveSettings(attempted))
      .then(() => { confirm(operation, attempted); });
    const previous = trackWrite(write);
    set({ settings: attempted });
    try {
      await write;
    } catch {
      // telemetry-exempt: main reports persistence errors and the latest failure shows a toast.
      const saved = await readSettingsAfterFailure(operation, previous);
      if (saved && operation === generation) {
        set({ settings: saved });
        useToastStore.getState().addToast('Couldn’t save Annex settings. Try again.', 'error');
      }
    } finally {
      if (activeMutation === operation) activeMutation = undefined;
    }
  },

  loadStatus: () => showStatus(() => window.clubhouse.annex.getStatus()),
  regeneratePin: () => showStatus(() => window.clubhouse.annex.regeneratePin()),
  allowPairingAgain: () => showStatus(async () => {
    await window.clubhouse.annex.unlockPairing();
    return window.clubhouse.annex.getStatus();
  }),

  purgeServerConfig: async () => {
    const operation = ++generation;
    activeMutation = operation;
    const write = Promise.resolve()
      .then(() => window.clubhouse.annex.purgeServerConfig())
      .then(() => {
        // Main preserves the saved names, and resets the rest even if readback fails.
        const { alias, deviceName } = confirmed.settings;
        confirm(operation, { ...DEFAULT_SETTINGS, alias, deviceName });
      });
    const previous = trackWrite(write);
    try {
      try {
        await write;
      } catch (error) {
        const saved = await readSettingsAfterFailure(operation, previous);
        if (saved && operation === generation) set({ settings: saved });
        // The reset UI must still see the original failure.
        throw error;
      }
      if (operation !== generation) return;
      set({ settings: confirmed.settings, status: DEFAULT_STATUS, devices: [] });
      try {
        const settings = await window.clubhouse.annex.getSettings();
        if (settings && operation === generation) {
          confirm(operation, { ...DEFAULT_SETTINGS, ...settings });
          set({ settings: confirmed.settings });
        }
      } catch {
        // telemetry-exempt: the reset finished and the reset baseline is already shown.
      }
    } finally {
      if (activeMutation === operation) activeMutation = undefined;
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
      // telemetry-exempt: returned to the caller as a failed rename
      return false;
    }
  },

  loadDevices: async () => {
    try {
      const devices = await window.clubhouse.annex.listDevices();
      set({ devices: Array.isArray(devices) ? devices : [] });
    } catch {
      // telemetry-exempt: a failed read keeps the current device list
    }
  },

  removeDevice: async (fingerprint: string) => {
    try {
      await window.clubhouse.annex.removeDevice(fingerprint);
      // The fresh list arrives via onDevicesChanged; drop it here too so the row goes at once.
      set((state) => ({ devices: state.devices.filter((d) => d.fingerprint !== fingerprint) }));
    } catch {
      // telemetry-exempt: main handles the error; the row stays until the next device list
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
