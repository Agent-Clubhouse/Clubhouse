import { AGENT_COLORS } from './name-generator';
import type { TelemetryAcknowledgements, TelemetryConfirmation } from './telemetry/settings-types';
import { hasAsciiControl } from './ascii-control';
import { allDifferent, either, isBoolean, isString, listOf, nullable, oneOf, openRecord, optional, text, type Check, type Checked } from './shapes';

/** Explicit local controls only; never turn a submitted key into an arbitrary file write. */
export const REMOTE_APP_SETTING_DEFINITIONS = [
  { key: 'experimental.chat', label: 'Chat', group: 'App', kind: 'boolean' },
  { key: 'experimental.richChatContent', label: 'Rich chat content', group: 'Phone features', kind: 'boolean' },
  { key: 'experimental.themeGradients', label: 'Theme gradients', group: 'App', kind: 'boolean' },
  { key: 'experimental.newChrome', label: 'New layout', group: 'App', kind: 'boolean' },
  // The Goobers view was removed (#4720). The row stays because phone clients expect the key; nothing reads it.
  { key: 'experimental.goobers', label: 'Goobers', group: 'Experimental', kind: 'boolean' },
  { key: 'experimental.dispatcherDebug', label: 'Dispatcher debug view', group: 'Experimental', kind: 'boolean' },
  { key: 'experimental.antigravityProvider', label: 'Antigravity CLI', group: 'Experimental', kind: 'boolean' },
  { key: 'experimental.voiceDispatcher', label: 'Voice', group: 'Voice', kind: 'boolean' },
  { key: 'experimental.voiceRemoteCalls', label: 'Allow calls from paired devices', group: 'Voice', kind: 'boolean' },
  // Group voice calls were removed. The row stays because phone clients expect the key; nothing reads it.
  { key: 'experimental.voiceGroupCalls', label: 'Group voice calls', group: 'Experimental', kind: 'boolean' },
  { key: 'annex.on', label: 'Annex Network on this computer', group: 'Annex', kind: 'boolean' },
  { key: 'annex.loopbackOnly', label: 'Only accept connections from this computer', group: 'Annex', kind: 'boolean' },
  { key: 'annex.acceptHandoffs', label: 'Accept handoffs from other computers', group: 'Annex', kind: 'boolean' },
  { key: 'annex.alias', label: 'Device name', group: 'Annex', kind: 'text' },
  { key: 'annex.color', label: 'Color', group: 'Annex', kind: 'text' },
  { key: 'annex.reachableAs', label: 'Also reachable at', group: 'Annex', kind: 'text' },
  { key: 'telemetry.azure.enabled', label: 'Application Insights export', group: 'Telemetry', kind: 'boolean' },
  { key: 'telemetry.otlp.enabled', label: 'OTLP export', group: 'Telemetry', kind: 'boolean' },
  { key: 'telemetry.framebriar.enabled', label: 'Developer telemetry export', group: 'Telemetry', kind: 'boolean' },
  { key: 'update.autoUpdate', label: 'Automatic updates', group: 'Updates', kind: 'boolean' },
  { key: 'update.previewChannel', label: 'Preview channel', group: 'Updates', kind: 'boolean' },
  // The per-CLI Chat or Terminal default of Settings › Agents & providers (#4668), one row per built-in CLI.
  { key: 'chatRuntime.claude-code', label: 'Claude Code view', group: 'Chat', kind: 'choice', choices: ['chat', 'terminal'] },
  { key: 'chatRuntime.codex-cli', label: 'Codex CLI view', group: 'Chat', kind: 'choice', choices: ['chat', 'terminal'] },
  { key: 'chatRuntime.copilot-cli', label: 'GitHub Copilot CLI view', group: 'Chat', kind: 'choice', choices: ['chat', 'terminal'] },
  { key: 'chatRuntime.antigravity-cli', label: 'Antigravity CLI view', group: 'Chat', kind: 'choice', choices: ['chat', 'terminal'] },
  { key: 'app.restart', label: 'Restart Clubhouse', group: 'App', kind: 'action' },
  { key: 'annex.reset', label: 'Reset Annex Network', group: 'Annex', kind: 'action' },
] as const;
export type RemoteAppSettingKey = typeof REMOTE_APP_SETTING_DEFINITIONS[number]['key'];
export type RemoteSettingValue = boolean | string;
/** A list of just that text also passes, as it always has. */
const isRevisionText: Check<string> = (value): value is string => /^[a-f0-9]{64}$/.test(value as string);
const isSource = oneOf('saved', 'default', 'unreadable');
const isValue = either(isBoolean, isString);
const isRow = openRecord({
  key: oneOf(...REMOTE_APP_SETTING_DEFINITIONS.map((row) => row.key)), revision: isRevisionText,
  stored: nullable(isValue), effective: isValue, source: isSource, writable: isBoolean, reason: optional(text(1000)),
});
export type RemoteAppSetting = Checked<typeof isRow>;
const isSettings = openRecord({
  version: oneOf(1), revision: isRevisionText,
  /** Retained for clients of the original #4032 endpoint. */
  richChatContent: openRecord({ stored: nullable(isBoolean), effective: isBoolean, source: isSource }),
  startup: openRecord({ safeMode: isBoolean, instanceId: optional(text(100)) }),
  /** Each row fences the persisted sources that can affect that setting. */
  catalog: optional(listOf(isRow, REMOTE_APP_SETTING_DEFINITIONS.length)),
  annexRuntime: optional(openRecord({ effectiveScope: oneOf('loopback', 'selected_interface', 'network'), processRestricted: isBoolean, serverListening: optional(isBoolean) })),
  result: optional(openRecord({
    status: oneOf('completed', 'needs_confirmation', 'refused'), message: optional(text(1000)),
    needs: optional(listOf(oneOf<TelemetryConfirmation>('consent', 'destination', 'weak_storage'), 3)),
    host: optional(text(300)), hosts: optional(listOf(text(300), 10)), followHost: optional(text(300)),
  })),
});
export type RemoteAppSettings = Checked<typeof isSettings>;

export type RemoteAppSettingsPatch =
  | { version: 1; expectedRevision: string; richChatContent: boolean }
  | { version: 1; expectedRevision: string; key: RemoteAppSettingKey; value: RemoteSettingValue; acknowledgements?: TelemetryAcknowledgements };

export function validRemoteSettingValue(key: RemoteAppSettingKey, value: unknown): value is RemoteSettingValue {
  const definition = REMOTE_APP_SETTING_DEFINITIONS.find((row) => row.key === key);
  if (!definition) return false;
  if (definition.kind === 'action') return value === true;
  if (definition.kind === 'boolean') return typeof value === 'boolean';
  if (definition.kind === 'choice') return typeof value === 'string' && (definition.choices as readonly string[]).includes(value);
  if (key === 'annex.color') return AGENT_COLORS.some((color) => color.id === value);
  const limit = key === 'annex.reachableAs' ? 1024 : 200;
  return typeof value === 'string' && value.length <= limit && !hasAsciiControl(value) && !/[\ud800-\udfff]/u.test(value);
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
      ? typeof v !== 'string' || v.length > 300 || hasAsciiControl(v)
      : name === 'consent' || name === 'weakStorage' ? typeof v !== 'boolean' : true)) return null;
    acknowledgements = { ...ack };
  }
  return { version: 1, expectedRevision: value.expectedRevision, key, value: value.value, ...(acknowledgements && { acknowledgements }) };
}

function rowFits({ key, source, stored, effective, writable }: RemoteAppSetting): boolean {
  const isAction = REMOTE_APP_SETTING_DEFINITIONS.some((row) => row.key === key && row.kind === 'action');
  return (stored === null || validRemoteSettingValue(key, stored))
    && (source === 'unreadable' ? !writable : isAction ? isBoolean(effective) : validRemoteSettingValue(key, effective));
}
/** Reject malformed or newer controls before a renderer can offer a write. */
export const isRemoteAppSettings = (value: unknown): value is RemoteAppSettings => isSettings(value)
  // A gap in the list is not a row, though `every` passes over it.
  && (!value.catalog || allDifferent(value.catalog, (row) => row.key) && !value.catalog.includes(undefined) && value.catalog.every(rowFits))
  && (!value.result?.needs || allDifferent(value.result.needs, (need) => need));

/** A newer host may add controls; retain validated known rows and never offer unknown writes. */
export function parseRemoteAppSettings(value: unknown): RemoteAppSettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  let normalized = raw;
  if (raw.catalog !== undefined) {
    if (!Array.isArray(raw.catalog) || raw.catalog.length > 256 || raw.catalog.some((row) => !row || typeof row !== 'object' || typeof row.key !== 'string' || row.key.length > 200)) return null;
    const catalog = raw.catalog.filter((row) => REMOTE_APP_SETTING_DEFINITIONS.some((definition) => definition.key === row.key));
    normalized = { ...raw, catalog };
  }
  return isRemoteAppSettings(normalized) ? normalized : null;
}

/** Describe remote flag application per row; this is information, never an extra gate. */
export function remoteAppSettingEffect(key: RemoteAppSettingKey): string | undefined {
  if (key === 'experimental.chat') return 'The Chat choice is saved on the selected computer. Its already-open views may need reopening or a restart to reflect the change.';
  if (key === 'experimental.dispatcherDebug') return 'The debug-view choice is saved on the selected computer. Its open Dispatcher view may need reopening or a restart to reflect the change.';
  if (key === 'experimental.newChrome' || key === 'experimental.goobers' || key === 'experimental.antigravityProvider') return 'Restart Clubhouse on the selected computer to fully apply this saved setting.';
  return undefined;
}
