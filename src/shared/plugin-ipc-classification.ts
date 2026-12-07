/**
 * Classification of `IPC.PLUGIN` channels and guarded host-IPC namespaces (#4939).
 *
 * Separates host-only management channels (which must never be exposed through
 * `PluginBroker` to isolated plugins) from legacy plugin-data channels (which
 * stay host-sender-guarded now and become built-in only once isolation flips).
 */
import { IPC } from './ipc-channels';

export type PluginIpcChannel = (typeof IPC.PLUGIN)[keyof typeof IPC.PLUGIN];

export type PluginIpcChannelCategory =
  | 'host-management'
  | 'legacy-plugin-data'
  | 'host-event';

export interface PluginIpcChannelClassification {
  category: PluginIpcChannelCategory;
  /** Whether a future `PluginBroker` method may ever mirror this channel's capability. */
  brokerEligible: boolean;
  reason: string;
}

/**
 * Exhaustive classification of every channel in `IPC.PLUGIN`.
 * Compile-time keyed by `PluginIpcChannel` so new `IPC.PLUGIN` entries must be classified.
 */
export const PLUGIN_IPC_CHANNEL_CLASSIFICATION: Readonly<
  Record<PluginIpcChannel, PluginIpcChannelClassification>
> = {
  // ── Host-only management channels (never broker methods) ─────────────
  [IPC.PLUGIN.DISCOVER_COMMUNITY]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host plugin discovery scans the user plugins directory on disk.',
  },
  [IPC.PLUGIN.STARTUP_MARKER_WRITE]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host safe-mode crash-loop marker managed exclusively by the app shell.',
  },
  [IPC.PLUGIN.STARTUP_MARKER_CLEAR]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host safe-mode crash-loop marker managed exclusively by the app shell.',
  },
  [IPC.PLUGIN.SAFE_MODE_ACTIVE]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host safe-mode state queried by the app shell.',
  },
  [IPC.PLUGIN.UNINSTALL]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Deletes plugin files and unregisters trusted manifests; human host management only.',
  },
  [IPC.PLUGIN.LIST_PROJECT_INJECTIONS]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Audits project-level plugin injections during host management/uninstall.',
  },
  [IPC.PLUGIN.CLEANUP_PROJECT_INJECTIONS]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Removes project-level plugin injections during host management/uninstall.',
  },
  [IPC.PLUGIN.LIST_ORPHANED_PLUGIN_IDS]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Lists orphaned plugin IDs in a project during host cleanup.',
  },
  [IPC.PLUGIN.LOAD_MODULE_SOURCE]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host dev-mode loader bridge for reading plugin modules from disk.',
  },
  [IPC.PLUGIN.REFRESH_MANIFEST_FROM_DISK]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Reloads trusted plugin manifest policy in main; host lifecycle only.',
  },

  // ── Legacy plugin-data channels (host-guarded; replaced by broker for isolated plugins) ──
  [IPC.PLUGIN.STORAGE_READ]: {
    category: 'legacy-plugin-data',
    brokerEligible: true,
    reason: 'Legacy caller-pluginId KV read (#1682); isolated plugins use port-bound broker storage.',
  },
  [IPC.PLUGIN.STORAGE_WRITE]: {
    category: 'legacy-plugin-data',
    brokerEligible: true,
    reason: 'Legacy caller-pluginId KV write (#1682); isolated plugins use port-bound broker storage.',
  },
  [IPC.PLUGIN.STORAGE_DELETE]: {
    category: 'legacy-plugin-data',
    brokerEligible: true,
    reason: 'Legacy caller-pluginId KV delete (#1682); isolated plugins use port-bound broker storage.',
  },
  [IPC.PLUGIN.STORAGE_LIST]: {
    category: 'legacy-plugin-data',
    brokerEligible: true,
    reason: 'Legacy caller-pluginId KV list (#1682); isolated plugins use port-bound broker storage.',
  },
  [IPC.PLUGIN.MKDIR]: {
    category: 'legacy-plugin-data',
    brokerEligible: true,
    reason: 'Legacy caller-pluginId plugin-dir mkdir (#1682); isolated plugins use port-bound broker files.',
  },

  // ── Host-broadcast events (main -> app windows, not invoke handlers) ──
  [IPC.PLUGIN.SETTING_SYNCED]: {
    category: 'host-event',
    brokerEligible: false,
    reason: 'Main-to-window broadcast notifying app windows of a synced plugin setting.',
  },
  [IPC.PLUGIN.BROKER_HOST_REQUEST]: {
    category: 'host-event',
    brokerEligible: false,
    reason: 'Main-to-host-window forward channel carrying main-authenticated pluginId for broker-host methods (#4939).',
  },
  [IPC.PLUGIN.BROKER_HOST_REPLY]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host-window-only reply channel for PluginBroker forwarded host-state methods (#4939); never broker-eligible.',
  },
  [IPC.PLUGIN.ISOLATED_ACTIVATE]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host-window-only activation channel that registers opaque sandbox hosts and mints PluginBroker ports (#4939 step 4).',
  },
  [IPC.PLUGIN.ISOLATED_DEACTIVATE]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host-window-only teardown channel that revokes isolated plugin ports and stops watchdog tracking (#4939 step 4).',
  },
  [IPC.PLUGIN.ISOLATED_RETIRED]: {
    category: 'host-event',
    brokerEligible: false,
    reason: 'Main-to-host-window event notifying PluginFrameHost that the watchdog retired an isolated plugin (#4939 step 4).',
  },
  [IPC.PLUGIN.SET_PENDING_APPROVAL]: {
    category: 'host-management',
    brokerEligible: false,
    reason: 'Host-window-only lifecycle hook mirroring pending-approval state into PluginBroker (#4939 step 4).',
  },
};

/**
 * Typed list of `IPC.PLUGIN` host-management channels.
 * These channels are strictly host-only and must never be exposed as `PluginBroker` methods.
 */
export const HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS: readonly PluginIpcChannel[] = (
  Object.entries(PLUGIN_IPC_CHANNEL_CLASSIFICATION) as [PluginIpcChannel, PluginIpcChannelClassification][]
)
  .filter(([, meta]) => meta.category === 'host-management')
  .map(([channel]) => channel);

const HOST_ONLY_PLUGIN_MANAGEMENT_SET = new Set<string>(HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS);

export function isHostOnlyPluginManagementChannel(channel: string): boolean {
  return HOST_ONLY_PLUGIN_MANAGEMENT_SET.has(channel);
}

export interface HostSenderGuardExemption {
  readonly kind: 'handle' | 'on';
  readonly channel: string;
  /** One-line reason proving a legitimate non-main-frame sender exists for this channel. */
  readonly reason: string;
}

/**
 * Explicit typed exemption list for main-process `ipcMain.handle` and
 * `ipcMain.on` registrations not wrapped by `assertHostSender` / `isHostSender`
 * (#4939). Every registered channel must be host-guarded unless listed here
 * with a code-proven reason.
 *
 * Currently empty: all legitimate callers are the main app window and
 * agent/canvas popout windows, both of which load `MAIN_WINDOW_WEBPACK_ENTRY`
 * in a `BrowserWindow` main frame.
 */
export const HOST_SENDER_GUARD_EXEMPTIONS: readonly HostSenderGuardExemption[] = [];

const HOST_SENDER_GUARD_EXEMPTION_KEYS = new Set<string>(
  HOST_SENDER_GUARD_EXEMPTIONS.map((entry) => `${entry.kind}:${entry.channel}`),
);

export function isHostSenderGuardExempt(kind: 'handle' | 'on', channel: string): boolean {
  return HOST_SENDER_GUARD_EXEMPTION_KEYS.has(`${kind}:${channel}`);
}
