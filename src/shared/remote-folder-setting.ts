import { HOST_OPERATION_LIMITS, isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

/**
 * Folder settings that use a native folder picker locally: the Goobers instance root and plugin
 * settings declared as directories. A remote person types a path on the selected host; the host
 * decides whether it is acceptable. The controller's own filesystem is never read or sent.
 *
 *   read    GET  /api/v1/folder-settings                  -> FolderSettingsView
 *   review  POST /api/v1/folder-settings/reviews          -> FolderSettingAdmission
 *   submit  POST /api/v1/folder-settings/operations       -> FolderSettingReceipt (202)
 *   status  GET  /api/v1/folder-settings/operations/:id   -> FolderSettingReceipt
 *
 * Host checks for a non-empty value: absolute, no control characters, exists, is a directory and is
 * readable by the host app. An empty value clears the setting, as editing the local field does. The
 * Goobers row also reports the same instance-root check the local field shows; like local, that
 * result does not block saving.
 */
export type FolderSettingTarget =
  | { kind: 'goobers.instanceRoot' }
  | { kind: 'plugin.directory'; pluginId: string; /** 'app' or a project id, as plugin settings are stored. */ scope: string; key: string };
export interface FolderSettingRow {
  target: FolderSettingTarget;
  label: string;
  /** Where the setting applies, in the host's words: 'App' or a project name. */
  scope: string;
  description?: string;
  value: string;
  revision: string;
  /** Goobers only: the host's instance-root check for `value`, the text the local field shows. */
  check?: { ok: boolean; message?: string };
}
export interface FolderSettingsView { version: 1; settings: FolderSettingRow[]; truncated: boolean }
export interface FolderSettingChange { target: FolderSettingTarget; revision: string; expected: string; value: string }
export interface FolderSettingSummary { value: string }
export type FolderSettingAdmission = HostOperationAdmission<FolderSettingSummary>;
export type FolderSettingReceipt = HostOperationReceipt<FolderSettingTarget>;

export const FOLDER_SETTING_LIMITS = { pathChars: 4096, rows: 200, bodyBytes: 16 * 1024, responseBytes: 256 * 1024, records: HOST_OPERATION_LIMITS.records } as const;
export const FOLDER_SETTING_ERROR_PREFIX = 'folder_setting';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const segment = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,200}$/.test(v) && v !== '.' && v !== '..';
export const hasControlCharacter = (value: string): boolean => [...value].some(c => { const code = c.charCodeAt(0); return code < 32 || code === 127; });
export const isFolderSettingTarget = (v: unknown): v is FolderSettingTarget => object(v) && (v.kind === 'goobers.instanceRoot'
  ? Object.keys(v).length === 1
  : v.kind === 'plugin.directory' && Object.keys(v).every(k => ['kind', 'pluginId', 'scope', 'key'].includes(k))
    && segment(v.pluginId) && segment(v.scope) && segment(v.key));
export const sameFolderSettingTarget = (a: FolderSettingTarget, b: FolderSettingTarget) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const canonical = (t: FolderSettingTarget) => t.kind === 'goobers.instanceRoot' ? [t.kind] : [t.kind, t.pluginId, t.scope, t.key];
export const isFolderSettingValue = (v: unknown): v is string => typeof v === 'string' && v.length <= FOLDER_SETTING_LIMITS.pathChars && !hasControlCharacter(v);

export function isFolderSettingsView(v: unknown): v is FolderSettingsView {
  return object(v) && v.version === 1 && typeof v.truncated === 'boolean' && Array.isArray(v.settings) && v.settings.length <= FOLDER_SETTING_LIMITS.rows
    && Object.keys(v).every(k => ['version', 'settings', 'truncated'].includes(k))
    && v.settings.every(r => object(r) && isFolderSettingTarget(r.target) && typeof r.label === 'string' && r.label.length > 0 && r.label.length <= 300
      && typeof r.scope === 'string' && r.scope.length > 0 && r.scope.length <= 300
      && (r.description === undefined || typeof r.description === 'string' && r.description.length <= 1000)
      && isFolderSettingValue(r.value) && isRevision(r.revision)
      && (r.check === undefined || object(r.check) && typeof r.check.ok === 'boolean' && (r.check.message === undefined || typeof r.check.message === 'string' && r.check.message.length <= 1000)))
    && new Set(v.settings.map(r => JSON.stringify(canonical((r as FolderSettingRow).target)))).size === v.settings.length;
}
const isSummary = (s: unknown): s is FolderSettingSummary => object(s) && Object.keys(s).length === 1 && isFolderSettingValue(s.value);
export function isFolderSettingAdmission(v: unknown, change: FolderSettingChange): v is FolderSettingAdmission {
  // The host may canonicalize a typed path, but an empty request must stay a clear and a path must stay a path.
  return isHostOperationAdmission(v, isSummary) && (change.value === '') === (v.summary.value === '');
}
export function isFolderSettingReceipt(v: unknown, target: FolderSettingTarget, operation: string): v is FolderSettingReceipt {
  return isHostOperationReceipt(v, operation, FOLDER_SETTING_ERROR_PREFIX, isFolderSettingTarget) && sameFolderSettingTarget(v.subject, target);
}
