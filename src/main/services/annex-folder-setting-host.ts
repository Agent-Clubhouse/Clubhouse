import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import type { PluginManifest } from '../../shared/plugin-types';
import { FOLDER_SETTING_ERROR_PREFIX as PREFIX, FOLDER_SETTING_LIMITS as LIMIT, hasControlCharacter, isFolderSettingTarget, isFolderSettingValue,
  type FolderSettingRow, type FolderSettingSummary, type FolderSettingTarget, type FolderSettingsView } from '../../shared/remote-folder-setting';
import { isRevision } from '../../shared/remote-host-operation';
import * as projects from './project-store';
import * as pluginManifests from './plugin-manifest-registry';
import { defaultEnabledPluginIds } from '../../shared/builtin-plugin-defaults';
import { getSettingsForRenderer as getExperimentalSettings } from './experimental-settings';
import { readKey as readPluginStorage, writeKey as writePluginStorage } from './plugin-storage';
import { goobersService, validateInstanceRoot } from './goobers-service';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';

const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const settingsStorageKey = (scope: string, pluginId: string) => `settings-${scope}-${pluginId}`;

export interface FolderSettingRequest { target: FolderSettingTarget; revision: string; expected: string; value: string }
export function parseFolderSettingChange(raw: unknown): FolderSettingRequest {
  if (!object(raw) || Object.keys(raw).some(k => !['target', 'revision', 'expected', 'value'].includes(k)) || !isFolderSettingTarget(raw.target)
    || !isRevision(raw.revision) || !isFolderSettingValue(raw.expected) || !isFolderSettingValue(raw.value)) return fail('invalid');
  return { target: raw.target, revision: raw.revision, expected: raw.expected, value: raw.value };
}

/**
 * The host's own check of a typed path. Nothing is read from the controller; the answer depends
 * only on this computer's filesystem. Returns the normalized absolute path to save.
 */
export async function validateHostFolder(typed: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  // On Windows a path that starts with two separators is a UNC or device path (\\server\share, \\?\, \\.\).
  // Resolving one can open an outbound SMB connection, so it is refused before any filesystem call.
  if (platform === 'win32' && /^[\\/]{2}/.test(typed)) return fail('path_invalid');
  if (!typed || typed.length > LIMIT.pathChars || hasControlCharacter(typed) || !path.isAbsolute(typed)) return fail('path_invalid');
  const resolved = path.resolve(typed);
  let real: string;
  try { real = await fsp.realpath(resolved); } catch { return fail('path_not_found'); }
  let stat;
  try { stat = await fsp.stat(real); } catch { return fail('path_not_found'); }
  if (!stat.isDirectory()) return fail('not_a_directory');
  try { await fsp.access(real, fsConstants.R_OK); } catch { return fail('path_unreadable'); }
  return resolved;
}

async function savedList(key: string): Promise<string[] | undefined> {
  const stored = await readPluginStorage({ pluginId: '_system', scope: 'global', key });
  if (stored === undefined) return undefined;
  if (!Array.isArray(stored) || stored.some(id => typeof id !== 'string')) throw new Error('unreadable enablement');
  return stored as string[];
}
async function pluginEnabled(manifest: PluginManifest, scope: string): Promise<boolean> {
  // The window merges the defaults into the saved app list at every start, so they count even when it was saved without them.
  const goobers = getExperimentalSettings().goobers === true;
  const app = new Set([...(await savedList('app-enabled') ?? []), ...defaultEnabledPluginIds(goobers)]);
  if (!app.has(manifest.id)) return false;
  if (scope === 'app') return true;
  // A saved project list is used as it is. Without one, every bundled project plugin is on.
  const saved = await savedList(`project-enabled-${scope}`);
  return saved ? saved.includes(manifest.id) : pluginManifests.isBuiltinPluginId(manifest.id);
}

// Resolved when used: importing the route must not read native state.
const defaults = {
  goobers: {
    supported: () => goobersService.isSupportedPlatform,
    read: () => goobersService.getInstanceRoot(),
    write: (value: string) => goobersService.saveInstanceRoot(value),
    validate: (root: string) => validateInstanceRoot(root),
  },
  projects: () => projects.peekProjectsChecked({ strict: true }),
  manifests: (): PluginManifest[] => pluginManifests.listAllManifests(),
  readSettings: (scope: string, pluginId: string) => readPluginStorage({ pluginId: '_system', scope: 'global', key: settingsStorageKey(scope, pluginId) }),
  writeSettings: (scope: string, pluginId: string, value: Record<string, unknown>) =>
    writePluginStorage({ pluginId: '_system', scope: 'global', key: settingsStorageKey(scope, pluginId), value }),
  validatePath: (typed: string) => validateHostFolder(typed),
  /**
   * Whether the plugin is on where the local settings page would show it: at app level for an app row,
   * and at both app and project level for a project row (app-first, as plugins load). Read from the same
   * saved lists the window loads, with the same defaults when a list was never saved. Throws if unreadable.
   */
  enabled: (manifest: PluginManifest, scope: string) => pluginEnabled(manifest, scope),
};
export type FolderSettingHostDeps = typeof defaults;
type State = { value: string; revision: string; label: string; scope: string; description?: string; check?: FolderSettingRow['check']; stored?: Record<string, unknown> };

export function createFolderSettingHost(overrides: Partial<FolderSettingHostDeps> = {}, onApplied: (target: FolderSettingTarget, value: string) => void = () => undefined) {
  const deps: FolderSettingHostDeps = { ...defaults, ...overrides, goobers: { ...defaults.goobers, ...overrides.goobers } };
  const declared = (manifest: PluginManifest | undefined, key: string) => manifest?.contributes?.settings?.find(s => s.key === key && s.type === 'directory');

  async function pluginState(target: Extract<FolderSettingTarget, { kind: 'plugin.directory' }>, current: () => void): Promise<State> {
    const manifest = deps.manifests().find(m => m.id === target.pluginId);
    let scope = 'App';
    const setting = declared(manifest, target.key);
    if (!manifest || !setting) return fail('target_unavailable');
    if (target.scope === 'app' ? manifest.scope === 'project' : manifest.scope === 'app') return fail('target_unavailable');
    // A plugin that is off is not on the local settings page either; its setting is not offered or changed from here.
    let on: boolean;
    try { on = await deps.enabled(manifest, target.scope); } catch { return fail('storage_unavailable'); }
    current();
    if (!on) return fail('target_unavailable');
    if (target.scope !== 'app') {
      const registry = await deps.projects(); current();
      const matches = registry.projects.filter(p => p.id === target.scope);
      if (!registry.readable || target.scope === 'dispatcher' || matches.length !== 1) return fail('target_unavailable');
      scope = (matches[0].displayName || matches[0].name).slice(0, 300);
    }
    let stored: unknown;
    try { stored = await deps.readSettings(target.scope, target.pluginId); } catch { return fail('storage_unavailable'); }
    current();
    if (stored !== undefined && !object(stored)) return fail('storage_unavailable');
    const values = (stored ?? {}) as Record<string, unknown>;
    const raw = values[target.key] ?? setting.default;
    const value = typeof raw === 'string' && isFolderSettingValue(raw) ? raw : '';
    return { value, stored: values, label: `${manifest.name}: ${setting.label}`.slice(0, 300), scope, ...(setting.description && { description: setting.description }),
      revision: hash([target, stored === undefined ? null : stored]) };
  }
  async function state(target: FolderSettingTarget, current: () => void): Promise<State> {
    if (target.kind === 'plugin.directory') return pluginState(target, current);
    if (!deps.goobers.supported()) return fail('target_unavailable');
    const value = deps.goobers.read();
    const result = value ? await deps.goobers.validate(value) : undefined; current();
    return { value, label: 'Goobers instance root', scope: 'App', description: 'The folder that holds the Goobers instance.', revision: hash([target, value]),
      ...(result && { check: result.ok ? { ok: true } : { ok: false, message: result.error?.message?.slice(0, 1000) } }) };
  }

  async function view(current: () => void): Promise<FolderSettingsView> {
    current();
    const rows: FolderSettingRow[] = []; let truncated = false;
    const add = async (target: FolderSettingTarget) => {
      if (rows.length >= LIMIT.rows) { truncated = true; return; }
      try {
        const s = await state(target, current);
        rows.push({ target, label: s.label, scope: s.scope, ...(s.description && { description: s.description }), value: s.value, revision: s.revision, ...(s.check && { check: s.check }) });
      } catch (error) { if (!(error instanceof HostOperationError)) throw error; current(); /* A row the host cannot read is left out, never guessed. */ }
    };
    if (deps.goobers.supported()) await add({ kind: 'goobers.instanceRoot' });
    const registry = await deps.projects(); current();
    for (const manifest of deps.manifests()) {
      const settings = (manifest.contributes?.settings ?? []).filter(s => s.type === 'directory');
      for (const setting of settings) {
        if (manifest.scope !== 'project') await add({ kind: 'plugin.directory', pluginId: manifest.id, scope: 'app', key: setting.key });
        if (manifest.scope !== 'app' && registry.readable) for (const project of registry.projects) {
          if (project.id !== 'dispatcher') await add({ kind: 'plugin.directory', pluginId: manifest.id, scope: project.id, key: setting.key });
        }
      }
    }
    return { version: 1, settings: rows, truncated };
  }

  const adapter: HostOperationAdapter<FolderSettingRequest, FolderSettingTarget, FolderSettingSummary> = {
    parse: parseFolderSettingChange,
    async prepare(request, current) {
      const before = await state(request.target, current);
      if (before.revision !== request.revision || before.value !== request.expected) return fail('stale');
      const value = request.value === '' ? '' : await deps.validatePath(request.value); current();
      if (value === before.value) return fail('unchanged');
      return { subject: structuredClone(request.target), summary: { value }, close: async () => undefined,
        async apply(fence) {
          fence();
          const latest = await state(request.target, fence);
          if (latest.revision !== request.revision) return fail('stale');
          // Re-check the path only after the last await that could let it change; nothing else awaits before the write.
          const final = value === '' ? '' : await deps.validatePath(request.value);
          if (final !== value) return fail('path_changed');
          fence();
          try {
            if (request.target.kind === 'goobers.instanceRoot') await deps.goobers.write(value);
            else await deps.writeSettings(request.target.scope, request.target.pluginId, { ...(latest.stored ?? {}), [request.target.key]: value });
          } catch { return { applied: null, error: `${PREFIX}_outcome_unknown` }; }
          try {
            const after = await state(request.target, () => undefined);
            if (after.value !== value) return { applied: null, error: `${PREFIX}_outcome_unknown` };
            try { onApplied(structuredClone(request.target), value); } catch { /* Open windows catch up on reload; the saved value stands. */ }
            return { applied: true };
          } catch { return { applied: null, error: `${PREFIX}_outcome_unknown` }; }
        } };
    },
  };
  return { view, adapter };
}

/** `onApplied` tells open windows about a plugin setting, which they hold in memory. */
export function createAnnexFolderSettings(
  onApplied: (target: FolderSettingTarget, value: string) => void, overrides: Partial<FolderSettingHostDeps> = {},
) {
  const host = createFolderSettingHost(overrides, onApplied);
  return { read: host.view, operations: new AnnexHostOperations(PREFIX, host.adapter) };
}
