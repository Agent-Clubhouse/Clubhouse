import { AGENT_COLORS } from './name-generator';
import type { TelemetryAcknowledgements, TelemetryConfirmation } from './telemetry/settings-types';

/** Explicit local controls only; never turn a submitted key into an arbitrary file write. */
export const REMOTE_APP_SETTING_DEFINITIONS = [
  { key: 'experimental.chat', label: 'Chat', group: 'App', kind: 'boolean' },
  { key: 'experimental.richChatContent', label: 'Rich chat content', group: 'Phone features', kind: 'boolean' },
  { key: 'experimental.themeGradients', label: 'Theme gradients', group: 'App', kind: 'boolean' },
  { key: 'experimental.newChrome', label: 'New layout', group: 'App', kind: 'boolean' },
  { key: 'experimental.goobers', label: 'Goobers', group: 'Experimental', kind: 'boolean' },
  { key: 'experimental.dispatcherDebug', label: 'Dispatcher debug view', group: 'Experimental', kind: 'boolean' },
  { key: 'experimental.antigravityProvider', label: 'Antigravity CLI', group: 'Experimental', kind: 'boolean' },
  { key: 'annex.enableServer', label: 'Allow remote control', group: 'Annex', kind: 'boolean' },
  { key: 'annex.enableClient', label: 'Connect to other computers', group: 'Annex', kind: 'boolean' },
  { key: 'annex.networkEnabled', label: 'Annex Network', group: 'Annex', kind: 'boolean' },
  { key: 'annex.loopbackOnly', label: 'Only accept connections from this computer', group: 'Annex', kind: 'boolean' },
  { key: 'annex.acceptHandoffs', label: 'Accept handoffs from other computers', group: 'Annex', kind: 'boolean' },
  { key: 'annex.autoReconnect', label: 'Reconnect automatically', group: 'Annex', kind: 'boolean' },
  { key: 'annex.alias', label: 'Device name', group: 'Annex', kind: 'text' },
  { key: 'annex.color', label: 'Color', group: 'Annex', kind: 'text' },
  { key: 'annex.reachableAs', label: 'Also reachable at', group: 'Annex', kind: 'text' },
  { key: 'telemetry.azure.enabled', label: 'Application Insights export', group: 'Telemetry', kind: 'boolean' },
  { key: 'telemetry.otlp.enabled', label: 'OTLP export', group: 'Telemetry', kind: 'boolean' },
  { key: 'telemetry.framebriar.enabled', label: 'Developer telemetry export', group: 'Telemetry', kind: 'boolean' },
  { key: 'app.restart', label: 'Restart Clubhouse', group: 'App', kind: 'action' },
  { key: 'annex.reset', label: 'Reset Annex Network', group: 'Annex', kind: 'action' },
] as const;
export type RemoteAppSettingKey = typeof REMOTE_APP_SETTING_DEFINITIONS[number]['key'];
export type RemoteSettingValue = boolean | string;
export interface RemoteAppSetting {
  key: RemoteAppSettingKey;
  revision: string;
  stored: RemoteSettingValue | null;
  effective: RemoteSettingValue;
  source: 'saved' | 'default' | 'unreadable';
  writable: boolean;
  reason?: string;
}
export interface RemoteAppSettings {
  version: 1;
  revision: string;
  /** Retained for clients of the original #4032 endpoint. */
  richChatContent: { stored: boolean | null; effective: boolean; source: 'saved' | 'default' | 'unreadable' };
  startup: { safeMode: boolean; instanceId?: string };
  /** Each row fences the persisted sources that can affect that setting. */
  catalog?: RemoteAppSetting[];
  annexRuntime?: { effectiveScope: 'loopback' | 'selected_interface' | 'network'; processRestricted: boolean; serverListening?: boolean };
  result?: { status: 'completed' | 'needs_confirmation' | 'refused'; message?: string; needs?: TelemetryConfirmation[]; host?: string; hosts?: string[]; followHost?: string };
}

export type RemoteAppSettingsPatch =
  | { version: 1; expectedRevision: string; richChatContent: boolean }
  | { version: 1; expectedRevision: string; key: RemoteAppSettingKey; value: RemoteSettingValue; acknowledgements?: TelemetryAcknowledgements };

export function validRemoteSettingValue(key: RemoteAppSettingKey, value: unknown): value is RemoteSettingValue {
  const definition = REMOTE_APP_SETTING_DEFINITIONS.find((row) => row.key === key);
  if (!definition) return false;
  if (definition.kind === 'action') return value === true;
  if (definition.kind === 'boolean') return typeof value === 'boolean';
  if (key === 'annex.color') return AGENT_COLORS.some((color) => color.id === value);
  const limit = key === 'annex.reachableAs' ? 1024 : 200;
  return typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
}

export function parseRemoteAppSettingsPatch(raw: unknown): RemoteAppSettingsPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1 || typeof value.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedRevision)) return null;
  if (Object.keys(value).length === 3 && typeof value.richChatContent === 'boolean') {
    return { version: 1, expectedRevision: value.expectedRevision, richChatContent: value.richChatContent };
  }
  if (typeof value.key !== 'string' || !REMOTE_APP_SETTING_DEFINITIONS.some((row) => row.key === value.key)) return null;
  const key = value.key as RemoteAppSettingKey;
  if (Object.keys(value).some((field) => !['version', 'expectedRevision', 'key', 'value', 'acknowledgements'].includes(field)) || !validRemoteSettingValue(key, value.value)) return null;
  let acknowledgements: TelemetryAcknowledgements | undefined;
  if ('acknowledgements' in value) {
    if (!key.startsWith('telemetry.') || !value.acknowledgements || typeof value.acknowledgements !== 'object' || Array.isArray(value.acknowledgements)) return null;
    const ack = value.acknowledgements as Record<string, unknown>;
    if (Object.entries(ack).some(([name, v]) => name === 'host' || name === 'followHost'
      ? typeof v !== 'string' || v.length > 300 || /[\u0000-\u001f\u007f]/.test(v)
      : name === 'consent' || name === 'weakStorage' ? typeof v !== 'boolean' : true)) return null;
    acknowledgements = { ...ack };
  }
  return { version: 1, expectedRevision: value.expectedRevision, key, value: value.value, ...(acknowledgements && { acknowledgements }) };
}

/** Reject malformed or newer controls before a renderer can offer a write. */
export function isRemoteAppSettings(value: unknown): value is RemoteAppSettings {
  if (!value || typeof value !== 'object') return false;
  const v = value as RemoteAppSettings;
  if (v.version !== 1 || !/^[a-f0-9]{64}$/.test(v.revision) || typeof v.richChatContent?.effective !== 'boolean'
    || ![true, false, null].includes(v.richChatContent.stored) || !['saved', 'default', 'unreadable'].includes(v.richChatContent.source)
    || typeof v.startup?.safeMode !== 'boolean' || v.startup.instanceId !== undefined && (typeof v.startup.instanceId !== 'string' || v.startup.instanceId.length > 100)) return false;
  if (v.catalog !== undefined) {
    if (!Array.isArray(v.catalog) || v.catalog.length > REMOTE_APP_SETTING_DEFINITIONS.length || new Set(v.catalog.map((row) => row?.key)).size !== v.catalog.length) return false;
    for (const row of v.catalog) {
      const definition = REMOTE_APP_SETTING_DEFINITIONS.find((d) => d.key === row?.key);
      if (!definition || !/^[a-f0-9]{64}$/.test(row.revision) || !['saved', 'default', 'unreadable'].includes(row.source) || typeof row.writable !== 'boolean'
        || (row.source === 'unreadable' ? row.writable || !['boolean', 'string'].includes(typeof row.effective) : definition.kind === 'action' ? typeof row.effective !== 'boolean' : !validRemoteSettingValue(row.key, row.effective))
        || row.stored !== null && !validRemoteSettingValue(row.key, row.stored) || row.reason !== undefined && (typeof row.reason !== 'string' || row.reason.length > 1000)) return false;
    }
  }
  if (v.result && (!['completed', 'needs_confirmation', 'refused'].includes(v.result.status)
    || v.result.needs !== undefined && (!Array.isArray(v.result.needs) || v.result.needs.some((n) => !['consent', 'destination', 'weak_storage'].includes(n)))
    || v.result.hosts !== undefined && (!Array.isArray(v.result.hosts) || v.result.hosts.length > 10 || v.result.hosts.some((host) => typeof host !== 'string' || host.length > 300)))) return false;
  return true;
}
