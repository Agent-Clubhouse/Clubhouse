import type { PluginManifest, PluginPermission } from '../../shared/plugin-types';
import { ACCEPTED_PERMISSIONS_KEY, ACCEPTED_PERMISSIONS_STARTED_KEY, permissionsNeedingApproval } from '../../shared/plugin-types';
import { isPermissionList } from '../../shared/marketplace-types';
import { isRecord } from '../../shared/records';
import { rendererLog } from './renderer-logger';
import { readSystemValue, writeSystemValue } from './system-storage';

/**
 * Which permissions the person accepted for each external plugin, and which
 * they turned down. It is one of the host's own values, beside the list of
 * plugins that are on, so a plugin's storage API can't reach it and
 * uninstalling a plugin doesn't delete it by itself. It remembers answers; it
 * doesn't keep plugins apart from each other or from the app (#2080).
 */
interface Answer { accepted: string[]; declined?: string[] }

let answers = new Map<string, Answer>();
/** True once the plugins that were on at the first start have been recorded. After that, a missing record means it was lost. */
let started = false;
let unreadable = false;
let loading: Promise<void> | null = null;
let changes: Promise<void> = Promise.resolve();

const warn = (message: string, err?: unknown) => rendererLog('core:plugins', 'warn', message, {
  ...(err !== undefined && { meta: { error: err instanceof Error ? err.message : String(err) } }),
});

/** The entries of a stored record that have the right shape. */
function parseAnswers(stored: unknown): Map<string, Answer> {
  const plugins = isRecord(stored) && isRecord(stored.plugins) ? stored.plugins : {};
  const parsed = new Map<string, Answer>();
  for (const [id, answer] of Object.entries(plugins)) {
    if (!isRecord(answer) || !isPermissionList(answer.accepted)) continue;
    parsed.set(id, { accepted: answer.accepted, ...(isPermissionList(answer.declined) && { declined: answer.declined }) });
  }
  return parsed;
}

function load(): Promise<void> {
  return loading ??= (async () => {
    try {
      const stored = await readSystemValue(ACCEPTED_PERMISSIONS_KEY);
      const marker = await readSystemValue(ACCEPTED_PERMISSIONS_STARTED_KEY);
      answers = parseAnswers(stored);
      started = marker !== undefined || (stored !== undefined && !(isRecord(stored) && stored.started === false));
      if (started && stored === undefined) warn('The record of accepted plugin permissions is missing. Plugins that need approval will ask again.');
    } catch (err) {
      // telemetry-exempt: logged below. Never taken for a first start: plugins that need approval ask again.
      started = true;
      unreadable = true;
      warn('Could not read the record of accepted plugin permissions. Plugins that need approval will ask again.', err);
    }
  })();
}

/** Changes the record in memory, then saves it. A record that can't be read is never written over. */
function change(apply: () => void): Promise<void> {
  changes = changes.then(async () => {
    await load();
    if (unreadable) {
      try {
        answers = new Map([...parseAnswers(await readSystemValue(ACCEPTED_PERMISSIONS_KEY)), ...answers]);
        unreadable = false;
      } catch { /* telemetry-exempt: reported below, once the change applies in this window */ }
    }
    apply();
    try {
      if (unreadable) throw new Error('The saved record still can’t be read');
      await writeSystemValue(ACCEPTED_PERMISSIONS_KEY, { started, plugins: Object.fromEntries(answers) });
    } catch (err) {
      // telemetry-exempt: logged; the plugins ask again after a restart
      warn('Could not save the answer about plugin permissions. It applies until restart.', err);
    }
  });
  return changes;
}

/**
 * On the first start that keeps this record, accepts what the plugins that are
 * on ask for now, so none of them asks about permissions it already had.
 */
export async function recordPluginsAlreadyOn(pluginsOn: () => Promise<PluginManifest[]>): Promise<void> {
  await load();
  if (started) return;
  let manifests: PluginManifest[];
  try {
    manifests = await pluginsOn();
  } catch (err) {
    // telemetry-exempt: logged; the plugins ask again
    warn('Could not record the permissions of the plugins that are on. They will ask for approval.', err);
    return;
  }
  await change(() => {
    started = true;
    for (const { id, permissions } of manifests) {
      if (!answers.has(id)) answers.set(id, { accepted: permissions ?? [] });
    }
  });
  try {
    await writeSystemValue(ACCEPTED_PERMISSIONS_STARTED_KEY, true);
  } catch (err) {
    // telemetry-exempt: logged; the plugins ask again
    warn('Could not save that plugin permissions are recorded', err);
  }
}

/** The permissions this plugin asks for that need the person's approval and don't have it. */
export async function permissionsToApprove(manifest: PluginManifest): Promise<PluginPermission[]> {
  if (permissionsNeedingApproval(manifest.permissions, []).length === 0) return [];
  await load();
  return permissionsNeedingApproval(manifest.permissions, answers.get(manifest.id)?.accepted ?? []);
}

/** Whether the person already turned down all of these permissions for this plugin. */
export const wereDeclined = (pluginId: string, permissions: string[]): boolean =>
  permissions.every((p) => answers.get(pluginId)?.declined?.includes(p));

/** Whether the person has ever answered for this plugin. */
export async function hasAnswer(pluginId: string): Promise<boolean> {
  await load();
  return answers.has(pluginId);
}

export const acceptPermissions = (pluginId: string, permissions: string[]): Promise<void> =>
  change(() => { answers.set(pluginId, { accepted: [...permissions] }); });

export const declinePermissions = (pluginId: string, permissions: string[]): Promise<void> =>
  change(() => { answers.set(pluginId, { accepted: answers.get(pluginId)?.accepted ?? [], declined: [...permissions] }); });

/** Lets the plugin ask again for what was turned down. */
export async function forgetDecline(pluginId: string): Promise<void> {
  await load();
  const answer = answers.get(pluginId);
  if (answer?.declined) await change(() => { answers.set(pluginId, { accepted: answer.accepted }); });
}

/** Drops everything recorded for a plugin that was uninstalled, so it has to be accepted again. */
export async function forgetPlugin(pluginId: string): Promise<void> {
  await load();
  if (answers.has(pluginId) || unreadable) await change(() => { answers.delete(pluginId); });
}

/** @internal — only for tests */
export function _resetAcceptedPermissions(): void {
  answers = new Map();
  started = false;
  unreadable = false;
  loading = null;
  changes = Promise.resolve();
}
