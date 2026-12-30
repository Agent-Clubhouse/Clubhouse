import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'node:util';
import { ACCEPTED_PERMISSIONS_KEY, permissionsNeedingApproval, type PluginManifest } from '../../shared/plugin-types';
import { isRecord } from '../../shared/records';
import { isValidPluginId, validateBuiltinManifest, validateManifest } from '../../shared/manifest-validator';
import { manifest as filesManifest } from '../../renderer/plugins/builtin/files/manifest';
import { manifest as terminalManifest } from '../../renderer/plugins/builtin/terminal/manifest';
import { manifest as browserManifest } from '../../renderer/plugins/builtin/browser/manifest';
import { manifest as gitManifest } from '../../renderer/plugins/builtin/git/manifest';
import { manifest as canvasManifest } from '../../renderer/plugins/builtin/canvas/manifest';
import { manifest as stickyNoteManifest } from '../../renderer/plugins/builtin/sticky-note/manifest';
import { manifest as groupProjectManifest } from '../../renderer/plugins/builtin/group-project/manifest';
import { appLog } from './log-service';
import { discoverCommunityPlugins, getCommunityPluginsDir, type DiscoveredPlugin } from './plugin-discovery';
import { getGlobalPluginDataDir } from './plugin-storage';
import { isPermissionList, REMOVED_PLUGIN_API_VERSIONS } from '../../shared/marketplace-types';
import { isRetiredPlugin } from '../../shared/retired-plugins';
import { notices, postNotice } from './one-time-notices';
import { fillBufferSync } from '../util/fill-buffer';

/**
 * Server-side (main process) registry for plugin manifests.
 *
 * Security policy is sourced exclusively from trusted main-process data.
 * Built-in manifests are loaded from bundled sources and community manifests
 * are read and validated from disk at startup. The renderer may request a
 * refresh by plugin ID via IPC, but never supplies manifest data — the main
 * process always re-reads from disk.
 *
 * Only one registration path exists:
 *
 * `registerTrustedManifest` / `initializeTrustedManifests` / `refreshManifest`
 * — called by the main process when reading manifests from disk (discovery,
 * hot-reload).  Preserves all fields including security-sensitive ones like
 * `allowedCommands`.
 *
 * The renderer has no path to inject or alter security policy.
 */

/** Manifests registered from a trusted source (disk reads in main process). */
const trustedManifests = new Map<string, PluginManifest>();

/**
 * The folder that owns each community plugin id: the first one found with it.
 * Another folder with the same id is skipped until the owner is gone.
 */
const communityOwnerPaths = new Map<string, string>();

const builtinManifestById = new Map<string, PluginManifest>([
  [terminalManifest.id, terminalManifest],
  [filesManifest.id, filesManifest],
  [browserManifest.id, browserManifest],
  [gitManifest.id, gitManifest],
  [canvasManifest.id, canvasManifest],
  [groupProjectManifest.id, groupProjectManifest],
  [stickyNoteManifest.id, stickyNoteManifest],
]);

let manifestsEnabled = true;

function readExternalPluginsEnabled(): boolean {
  const externalPluginsFlagPath = path.join(
    getGlobalPluginDataDir(),
    '_system',
    'kv',
    'external-plugins-enabled.json',
  );

  try {
    return JSON.parse(fs.readFileSync(externalPluginsFlagPath, 'utf-8')) === true;
  } catch {
    // telemetry-exempt: absent or unreadable opt-in flags disable external plugins.
    return false;
  }
}

function validateTrustedManifest(rawManifest: unknown, bundled = false): {
  manifest: PluginManifest | undefined;
  errors: string[];
} {
  const result = bundled ? validateBuiltinManifest(rawManifest) : validateManifest(rawManifest);
  return { manifest: result.valid ? result.manifest : undefined, errors: result.errors };
}

/** The folder that owns `pluginId`, or the first with that id when the owner is gone or not known yet. */
async function findCommunityPlugin(pluginId: string): Promise<DiscoveredPlugin | undefined> {
  const matches = (await discoverCommunityPlugins()).filter(({ manifest }) => manifest?.id === pluginId);
  const ownerPath = communityOwnerPaths.get(pluginId);
  return matches.find(({ pluginPath }) => pluginPath === ownerPath) ?? matches[0];
}

export async function initializeTrustedManifests(): Promise<void> {
  clear();
  manifestsEnabled = process.env.CLUBHOUSE_SAFE_MODE !== '1';

  if (!manifestsEnabled) return;

  for (const manifest of builtinManifestById.values()) {
    registerTrustedManifest(manifest.id, manifest);
  }

  if (!readExternalPluginsEnabled()) return;

  const refused = new Map<string, { name: string; api: number }>();
  for (const { manifest: rawManifest, pluginPath } of await discoverCommunityPlugins()) {
    const declaredId: unknown = rawManifest?.id;
    if (isValidPluginId(declaredId)) {
      if (builtinManifestById.has(declaredId) || communityOwnerPaths.has(declaredId)) {
        appLog('core:plugins', 'warn', 'Skipping community plugin: its id is already in use', {
          meta: { pluginId: declaredId, pluginPath, ownerPath: communityOwnerPaths.get(declaredId) ?? 'built-in' },
        });
        continue;
      }
      communityOwnerPaths.set(declaredId, pluginPath);
    }

    const { manifest, errors } = validateTrustedManifest(rawManifest);
    if (manifest) {
      registerTrustedManifest(manifest.id, manifest);
      continue;
    }

    const raw = rawManifest as unknown as { id?: string; name?: string; engine?: { api?: unknown } } | null;
    const id = raw?.id || pluginPath.replace(/\/+$/, '').split('/').pop() || '';
    const api = typeof raw?.engine?.api === 'number' ? raw.engine.api : 0;
    if (id && REMOVED_PLUGIN_API_VERSIONS.includes(api) && !isRetiredPlugin(id) && !notices.isKnown(`removed-plugin-api:${id}`)) {
      refused.set(id, { name: raw?.name || 'Unknown Plugin', api });
    }
    appLog('core:plugins', 'warn', 'Skipping invalid community plugin manifest for security policy', {
      meta: { pluginPath, errors },
    });
  }
  if (refused.size > 0) {
    const lead = refused.size === 1
      ? 'This plugin uses a plugin API version removed in Clubhouse 1.0, so it no longer loads'
      : 'These plugins use plugin API versions removed in Clubhouse 1.0, so they no longer load';
    const names = [...refused.values()].map(entry => `${entry.name} (API ${entry.api})`).join(', ');
    const onceIds = [...refused.keys()].map(id => `removed-plugin-api:${id}`);
    postNotice({ id: `removed-plugin-api:${JSON.stringify(onceIds)}`, onceIds, text: `${lead}: ${names}. Settings > Plugins has the details.`, kind: 'info', once: true });
  }
}

export async function refreshManifest(pluginId: string, current?: () => void): Promise<void> {
  current?.();
  if (!manifestsEnabled) {
    trustedManifests.delete(pluginId);
    return;
  }

  const builtinManifest = builtinManifestById.get(pluginId);
  if (builtinManifest) {
    registerTrustedManifest(pluginId, builtinManifest);
    return;
  }

  if (!readExternalPluginsEnabled()) {
    trustedManifests.delete(pluginId);
    return;
  }

  const discovered = await findCommunityPlugin(pluginId);
  current?.();
  if (discovered) communityOwnerPaths.set(pluginId, discovered.pluginPath);
  else communityOwnerPaths.delete(pluginId);
  const trustedCommunityManifest = discovered && validateTrustedManifest(discovered.manifest).manifest;
  if (!trustedCommunityManifest) {
    trustedManifests.delete(pluginId);
    return;
  }

  registerTrustedManifest(pluginId, trustedCommunityManifest);
}

/**
 * Register a manifest from a trusted source (main-process disk read).
 * Preserves all fields including security-sensitive ones.
 */
export function registerTrustedManifest(pluginId: string, manifest: PluginManifest): void {
  // All policy writes, including future callers, use the same gates. Reserved
  // host namespaces (_system and _agentconfig*) cannot be manifest IDs: the
  // shared validator's lowercase/digit/hyphen allowlist excludes them.
  if (!manifestsEnabled || (!builtinManifestById.has(pluginId) && !readExternalPluginsEnabled())) {
    trustedManifests.delete(pluginId);
    return;
  }
  // Only the bundled manifest itself may register under a built-in id.
  const builtinManifest = builtinManifestById.get(pluginId);
  if (builtinManifest && manifest !== builtinManifest) {
    appLog('core:plugins', 'warn', 'Plugin manifest registration refused: the id belongs to a built-in plugin', { meta: { pluginId } });
    return;
  }
  const validated = validateTrustedManifest(manifest, builtinManifest !== undefined).manifest;
  if (!isValidPluginId(pluginId) || !validated || validated.id !== pluginId) {
    trustedManifests.delete(pluginId);
    appLog('core:plugins', 'warn', 'Plugin manifest registration refused');
    return;
  }
  trustedManifests.set(pluginId, validated);
}

/**
 * Get the manifest for a plugin from the trusted registry.
 */
export function getManifest(pluginId: string): PluginManifest | undefined {
  const manifest = trustedManifests.get(pluginId);
  if (!manifest || !manifestsEnabled) return undefined;
  // The external support switch can change without restarting. Read the same
  // persisted flag Settings writes, so stale registrations confer no access.
  if (!builtinManifestById.has(pluginId) && !readExternalPluginsEnabled()) return undefined;
  return manifest;
}

/** First-paint reads are bounded and confined to the admitted owner or host KV. */
function readBootJson(root: string, file: string): unknown {
  try {
    const parent = fs.realpathSync(path.dirname(file));
    const relative = path.relative(fs.realpathSync(root), parent);
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return undefined;
    const resolved = path.join(parent, path.basename(file));
    const entry = fs.lstatSync(resolved, { bigint: true });
    if (!entry.isFile() || entry.size > 1024n * 1024n) return undefined;
    const handle = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const before = fs.fstatSync(handle, { bigint: true });
      if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino || before.size > 1024n * 1024n) return undefined;
      const bytes = Buffer.alloc(Number(before.size));
      if (fillBufferSync(handle, bytes) !== bytes.length) return undefined;
      const after = fs.lstatSync(resolved, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return undefined;
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    // telemetry-exempt: unavailable evidence leaves the selected palette unverified.
    return undefined;
  }
}

/** Only an unchanged, enabled theme pack owned by an admitted disk manifest. */
export function getBootThemePack(pluginId: string): PluginManifest | undefined {
  if (!manifestsEnabled || process.env.CLUBHOUSE_SAFE_MODE === '1') return undefined;
  const owner = communityOwnerPaths.get(pluginId);
  const admitted = trustedManifests.get(pluginId);
  if (!owner || admitted?.kind !== 'pack' || admitted.scope === 'project') return undefined;
  const dataDir = getGlobalPluginDataDir();
  const readHostKey = (key: string) => readBootJson(dataDir, path.join(dataDir, '_system', 'kv', `${key}.json`));
  if (readHostKey('external-plugins-enabled') !== true) return undefined;
  const enabled = readHostKey('app-enabled');
  if (!Array.isArray(enabled) || !enabled.every((id) => typeof id === 'string') || !enabled.includes(pluginId)) return undefined;
  const current = validateTrustedManifest(readBootJson(getCommunityPluginsDir(), path.join(owner, 'manifest.json'))).manifest;
  if (!current || !isDeepStrictEqual(current, admitted)) return undefined;
  if (permissionsNeedingApproval(current.permissions, []).length) {
    const stored = readHostKey(ACCEPTED_PERMISSIONS_KEY);
    const answer = isRecord(stored) && isRecord(stored.plugins) && Object.prototype.hasOwnProperty.call(stored.plugins, pluginId)
      ? stored.plugins[pluginId] : undefined;
    const accepted = isRecord(answer) && isPermissionList(answer.accepted) ? answer.accepted : [];
    if (permissionsNeedingApproval(current.permissions, accepted).length) return undefined;
  }
  return current;
}

/**
 * Get allowed commands for a plugin.
 * Only returns commands from trusted (disk-sourced) manifests.
 */
export function getAllowedCommands(pluginId: string): string[] {
  return getManifest(pluginId)?.allowedCommands ?? [];
}

/** Whether the id is a plugin bundled with the app, as opposed to one found on disk. */
export function isBuiltinPluginId(pluginId: string): boolean {
  return builtinManifestById.has(pluginId);
}

/**
 * List all registered manifests (built-in + community).
 * Used by the annex snapshot to advertise installed plugins.
 */
export function listAllManifests(): PluginManifest[] {
  return Array.from(trustedManifests.values()).filter((manifest) => getManifest(manifest.id) !== undefined);
}

export function unregisterManifest(pluginId: string): boolean {
  communityOwnerPaths.delete(pluginId);
  return trustedManifests.delete(pluginId);
}

export function clear(): void {
  trustedManifests.clear();
  communityOwnerPaths.clear();
  manifestsEnabled = true;
}
