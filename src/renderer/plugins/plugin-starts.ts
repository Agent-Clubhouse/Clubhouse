/** The starts of a plugin that are under way or running, whether they still count, and letting go of them. */
import type { Disposable, PluginContext, PluginManifest, PluginModule, PluginRegistryEntry } from '../../shared/plugin-types';
import { useProjectStore } from '../stores/projectStore';
import type { OpenProject } from './open-project';
import { endContext } from './plugin-api-shared';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { unregisterPackThemes } from './plugin-pack-themes';
import { usePluginStore } from './plugin-store';
import { PLUGIN_DEACTIVATE_TIMEOUT_MS, withTimeout } from './plugin-timeouts';
import { rendererLog } from './renderer-logger';

export const activeContexts = new Map<string, PluginContext>();

export const runsInApp = ({ scope }: PluginManifest) => scope === 'app' || scope === 'dual';
export const runsInProjects = ({ scope }: PluginManifest) => scope === 'project' || scope === 'dual';

/** The context keys running for a plugin: app-level, and one per project. */
export function activeContextKeys(pluginId: string): string[] {
  return [...activeContexts.keys()].filter((key) => key === pluginId || key.startsWith(`${pluginId}:`));
}

/** Removes what a context that ends for good subscribed to and registered. */
export function disposeSubscriptions(ctx: PluginContext): void {
  const { pluginId } = ctx;
  endContext(ctx);
  // Emptied in place: the plugin's API adds to this same array.
  for (const sub of ctx.subscriptions.splice(0).reverse()) {
    try {
      sub.dispose();
    } catch (err) { // telemetry-exempt: a third-party plugin dispose error, logged; the other subscriptions still dispose.
      rendererLog('core:plugins', 'error', `Error disposing subscription for ${pluginId}`, {
        meta: { pluginId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/** One start of a plugin, from activatePluginNow's first checks until it runs or was undone. */
export interface PluginStart {
  entry: PluginRegistryEntry;
  projectId?: string;
  projectPath?: string;
  ctx?: PluginContext;
  /** Its context was stopped, or a newer start of the same context began. */
  cancelled?: boolean;
  /** It ended without a running context. */
  undone?: boolean;
  /** It got as far as its module's activate(), so deactivate() is due. */
  entered?: boolean;
  /** The module it activates. */
  mod?: PluginModule;
  /** Hotkeys registered for it from the manifest. */
  hotkeys: Disposable[];
  /** The starts its approval check stopped, itself included, when nothing was left to approve in the end. */
  stopped?: PluginStart[];
}

/** The starts that haven't ended yet. */
export const startsUnderWay = new Set<PluginStart>();
/** The start each running context came from. */
export const contextStarts = new WeakMap<PluginContext, PluginStart>();

/** Whether a plugin is on: in the app and, for a project, there too. Built-ins are listed like any other plugin. */
export function isOn(pluginId: string, projectId?: string): boolean {
  const { appEnabled, projectEnabled } = usePluginStore.getState();
  return appEnabled.includes(pluginId) && (!projectId || !!projectEnabled[projectId]?.includes(pluginId));
}

/**
 * Whether a plugin changed while this start was under way: it was cancelled or
 * turned off, another manifest was registered, or it now waits for approval,
 * can't run or is gone.
 */
export function wasOvertaken({ entry, projectId, cancelled }: PluginStart): boolean {
  const { id } = entry.manifest;
  if (cancelled || !isOn(id, projectId)) return true;
  if (entry.source === 'builtin') return false;
  const now = usePluginStore.getState().plugins[id];
  if (!now || now.status === 'pending-approval' || now.status === 'disabled' || now.status === 'incompatible') return true;
  return JSON.stringify(now.manifest) !== JSON.stringify(entry.manifest);
}

/** The starts a plugin runs from: those of its running contexts first, then those under way that still count. */
export function liveStarts(pluginId: string): PluginStart[] {
  const running = activeContextKeys(pluginId).flatMap((key): PluginStart | PluginStart[] => contextStarts.get(activeContexts.get(key)!) ?? []);
  const underWay = [...startsUnderWay].filter((start) => start.entry.manifest.id === pluginId && !start.undone && !wasOvertaken(start));
  return [...running, ...underWay];
}

/** Cancels the starts under way for one context. What they subscribed to goes at once; the rest when they end. */
export function cancelStarts(pluginId: string, projectId?: string): void {
  for (const start of startsUnderWay) {
    if (start.entry.manifest.id !== pluginId || start.projectId !== projectId) continue;
    start.cancelled = true;
    if (start.ctx) disposeSubscriptions(start.ctx);
  }
}

/**
 * Lets go of what a start that ended shared with the plugin's other starts, and
 * calls its module's deactivate() unless one of them uses the same module. One
 * that fails or hangs is logged, and the plugin is stopped either way.
 * Everything but deactivate() is done before this returns.
 */
export async function releaseStart(start: PluginStart): Promise<void> {
  const { entry, mod } = start;
  const { id } = entry.manifest;
  const store = usePluginStore.getState();
  const others = liveStarts(id).filter((other) => other !== start);
  if (others.length === 0) {
    pluginHotkeyRegistry.clearPlugin(id);
    if (entry.manifest.kind === 'pack') {
      // A refresh may have registered a newer manifest, with other themes.
      const themes = [entry.manifest, store.plugins[id]?.manifest].flatMap((manifest) => manifest?.contributes?.themes ?? []);
      unregisterPackThemes(id, [...new Map(themes.map((theme) => [theme.id, theme])).values()]);
    }
    if (entry.source !== 'builtin') store.removePluginModule(id);
  } else if (entry.source !== 'builtin' && mod && store.modules[id] === mod) {
    // Panels use the module of a start that is still live.
    const next = others.find((other) => other.mod)?.mod;
    if (next) store.setPluginModule(id, next);
    else store.removePluginModule(id);
  }
  if (start.entered && mod?.deactivate && !others.some((other) => other.entered && other.mod === mod)) {
    try {
      await withTimeout(`deactivate for "${id}"`, PLUGIN_DEACTIVATE_TIMEOUT_MS, async () => { await mod.deactivate?.(); });
    } catch (err) {
      // telemetry-exempt: logged; the plugin is stopped either way
      rendererLog('core:plugins', 'error', `Error in deactivate for ${id}`, {
        meta: { pluginId: id, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/**
 * Undoes what a start that didn't lead to a running context registered. The
 * plugin's status, and any other start of it, stay as they are.
 */
export async function undoStart(start: PluginStart): Promise<void> {
  const { entry: { manifest: { id } }, ctx, hotkeys } = start;
  if (wasOvertaken(start)) rendererLog('core:plugins', 'info', `Stopping ${id}: it changed while it was starting`, { meta: { pluginId: id } });
  start.undone = true;
  if (ctx) disposeSubscriptions(ctx);
  for (const hotkey of hotkeys) hotkey.dispose();
  await releaseStart(start);
}

export function activationContextKey(pluginId: string, projectId?: string): string {
  return projectId ? `${pluginId}:${projectId}` : pluginId;
}

/** The open project as a list, empty when there is none or its path isn't known. */
export const inOpenProject = ({ activeProjectId, activeProjectPath }: OpenProject = {}): Array<[string, string]> =>
  activeProjectId && activeProjectPath ? [[activeProjectId, activeProjectPath]] : [];

/** Whether a project's plugins may still start: no other project was opened. With none open, the last one's keep running. */
export function isStillOpen(projectId: string): boolean {
  const { activeProjectId } = useProjectStore.getState();
  return !activeProjectId || activeProjectId === projectId;
}

export function getActiveContext(pluginId: string, projectId?: string): PluginContext | undefined {
  return activeContexts.get(activationContextKey(pluginId, projectId));
}
