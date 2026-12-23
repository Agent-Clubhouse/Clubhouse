import { initializeMarketplaceHostBridge } from './marketplace-host-bridge';
import type { Disposable, PluginContext, PluginModule, PluginManifest, PluginRegistryEntry, PluginSource, PluginThemeDeclaration } from '../../shared/plugin-types';
import type { ThemeDefinition, ThemeColors, HljsColors, TerminalColors, ThemeFonts, ThemeGradients } from '../../shared/types';
import { pluginIdConflict, usePluginStore } from './plugin-store';
import { readDisabledBuiltins, readSystemValue, saveAppEnabled } from './system-storage';
import {
  _resetAcceptedPermissions, acceptPermissions, declinePermissions, forgetDecline, hasAnswer,
  permissionsToApprove, recordPluginsAlreadyOn, wereDeclined,
} from './accepted-permissions';
import { setContextManifest } from './context-manifests';
import type { OpenProject } from './open-project';
import { useProjectStore } from '../stores/projectStore';
import { validateManifest } from './manifest-validator';
import { isSameManifest } from '../../shared/manifest-validator';
import { createPluginAPI, computeWorkspaceRoot } from './plugin-api-factory';
import { endContext, forgetPermissionViolations, handlePermissionViolation } from './plugin-api-shared';
import { isPluginIsolationEnabled } from './isolation/gate';
import { IsolatedPluginModuleError, pluginFrameHost } from './isolation/frame-host';
import { installIsolatedHostBridge } from './isolation/host-forwarder';
import { pluginCommandRegistry } from './plugin-commands';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { getBuiltinPlugins, getDefaultEnabledIds } from './builtin';
import { preRegisterFromManifest } from './canvas-widget-registry';
import { rendererLog } from './renderer-logger';
import { dynamicImportModule } from './dynamic-import';
import { buildPluginModuleUrl } from '../../shared/plugin-protocol-url';
import { registerTheme, unregisterTheme } from '../themes';
import { RETIRED_EXPERIMENTAL_FLAGS, stripRetiredPluginIds } from './retired-plugins';
import { ATTR, isTelemetryEnabled, tel } from '../telemetry';
import type { Classification } from '../telemetry/facade';

export type PluginEffectFence = (() => Promise<void>) & { refreshManifest?: () => Promise<unknown> };
export class PluginEffectFenceError extends Error { constructor() { super('Reviewed plugin authority or artifact changed'); } }
async function checkPluginEffect(fence?: PluginEffectFence) {
  if (!fence) return;
  try { await fence(); } catch { throw new PluginEffectFenceError(); }
}

/**
 * The `engine.api` an incompatible manifest declares, kept on its registry
 * entry so Settings and the removed-API notice can name the version (0 if none).
 */
function declaredApiVersion(rawManifest: unknown): number {
  const engine = (rawManifest as { engine?: { api?: unknown } } | null)?.engine;
  return typeof engine?.api === 'number' ? engine.api : 0;
}

/**
 * True, with a warning logged, when a discovered plugin's id already belongs to
 * a built-in plugin or another folder. The plugin that has the id is left alone.
 */
function skipForIdConflict(pluginId: string, source: PluginSource, pluginPath: string): boolean {
  const conflict = pluginIdConflict(usePluginStore.getState().plugins, pluginId, pluginPath);
  if (!conflict) return false;
  rendererLog('core:plugins', 'warn', `Skipping plugin at ${pluginPath}: ${conflict}`, {
    meta: { pluginId, pluginPath, source },
  });
  return true;
}

/** The registry entry an incompatible plugin gets, so it appears in Settings. */
function incompatibleManifest(id: string, rawManifest: unknown): PluginManifest {
  const raw = rawManifest as Record<string, unknown> | null;
  return {
    id,
    name: raw?.name as string || 'Unknown Plugin',
    version: raw?.version as string || '0.0.0',
    engine: { api: declaredApiVersion(rawManifest) },
    scope: 'project',
  };
}

/** Registers a manifest's canvas widgets, so they appear in the context menu before activation. */
function preRegisterCanvasWidgets(manifest: PluginManifest): void {
  for (const widget of manifest.contributes?.canvasWidgets ?? []) preRegisterFromManifest(manifest.id, widget);
}

const PERMISSIONS_DECLINED = 'New permissions were not approved. To be asked again, turn the plugin off and then on.';

/** Holds or releases a plugin's access in the main process. */
async function setHeldInMain(pluginId: string, held: boolean): Promise<void> {
  if (isPluginIsolationEnabled()) await window.clubhouse.plugin.setPendingApproval?.(pluginId, held);
}

/**
 * Keeps an external plugin from starting while it asks for permissions the
 * person hasn't accepted: it waits for approval, or stays off when they already
 * said no to the same ones. Returns whether it was kept from starting. If not,
 * `start.stopped` gets what this stopped before the permissions were accepted.
 */
async function holdForApproval(pluginId: string, fence?: PluginEffectFence, start?: PluginStart): Promise<boolean> {
  let entry: PluginRegistryEntry | undefined = usePluginStore.getState().plugins[pluginId];
  if (!entry || entry.source === 'builtin') return false;
  let missing = await permissionsToApprove(entry.manifest);
  await checkPluginEffect(fence);
  if (missing.length > 0) {
    const stopped = [...(start && !start.cancelled ? [start] : []), ...liveStarts(pluginId)];
    // Nothing of it keeps running meanwhile.
    await stopPlugin(pluginId, fence);
    // It may have been approved, replaced or removed while it stopped.
    entry = usePluginStore.getState().plugins[pluginId];
    if (!entry || entry.status === 'incompatible') return true;
    missing = await permissionsToApprove(entry.manifest);
    if (start && missing.length === 0) start.stopped = stopped;
  }
  if (missing.length === 0) {
    await setHeldInMain(pluginId, false);
    return false;
  }
  const store = usePluginStore.getState();
  if (wereDeclined(pluginId, missing)) {
    store.setPendingPermissions(pluginId, undefined);
    store.setPluginStatus(pluginId, 'disabled', PERMISSIONS_DECLINED);
  } else {
    store.setPluginStatus(pluginId, 'pending-approval');
    store.setPendingPermissions(pluginId, missing);
  }
  rendererLog('core:plugins', 'info', `Not starting ${pluginId}: it asks for permissions that aren't approved`, {
    meta: { pluginId, permissions: missing },
  });
  await setHeldInMain(pluginId, true);
  return true;
}

/**
 * With isolation on, the main process starts a plugin from its own manifest.
 * Reads that again and registers it here when it isn't the one checked before.
 * Returns whether the plugin may start; a read that fails is tried again later.
 */
async function confirmManifestInMain(start: PluginStart, projectPath?: string): Promise<boolean> {
  const { entry, projectId } = start;
  const { id } = entry.manifest;
  let inMain: PluginManifest | null;
  try {
    inMain = await withTimeout(`manifest read for "${id}"`, PLUGIN_IPC_TIMEOUT_MS, () => window.clubhouse.plugin.refreshManifestFromDisk(id));
  } catch (err) {
    // telemetry-exempt: shown on the plugin's row
    if (wasOvertaken(start)) return false;
    usePluginStore.getState().setPluginStatus(id, 'errored', `Could not read the plugin's manifest again: ${err instanceof Error ? err.message : String(err)}`);
    recordActivationFailure(id, projectId, projectPath);
    return false;
  }
  // None in main: its own start refuses the plugin.
  if (!inMain || isSameManifest(inMain, entry.manifest)) return true;
  const { valid, manifest, errors } = validateManifest(inMain);
  const store = usePluginStore.getState();
  if (!valid || !manifest) {
    store.setPluginStatus(id, 'incompatible', errors.join('; '));
    return false;
  }
  store.registerPlugin(manifest, entry.source, entry.pluginPath, 'registered');
  return !await holdForApproval(id, undefined, start);
}

/**
 * The person is turning a plugin on. For a local plugin they never answered
 * for, that accepts the permissions it asks for. Any other plugin asks first,
 * including one whose permissions they turned down before. That it was asked
 * is saved, so a later first start doesn't count it as already accepted.
 */
export async function answerByTurningOn(pluginId: string): Promise<void> {
  forgetPermissionViolations(pluginId);
  const entry = usePluginStore.getState().plugins[pluginId];
  if (!entry || entry.source === 'builtin' || entry.status === 'incompatible') return;
  if (await hasAnswer(pluginId)) {
    await forgetDecline(pluginId);
  } else if (entry.source === 'community') {
    await acceptPermissions(pluginId, entry.manifest.permissions ?? []);
    if (entry.status === 'pending-approval') {
      usePluginStore.getState().setPendingPermissions(pluginId, undefined);
      usePluginStore.getState().setPluginStatus(pluginId, 'registered');
    }
  } else {
    await acceptPermissions(pluginId, []);
  }
  await holdForApproval(pluginId);
}

const activeContexts = new Map<string, PluginContext>();

const runsInApp = ({ scope }: PluginManifest) => scope === 'app' || scope === 'dual';
const runsInProjects = ({ scope }: PluginManifest) => scope === 'project' || scope === 'dual';

/** The context keys running for a plugin: app-level, and one per project. */
function activeContextKeys(pluginId: string): string[] {
  return [...activeContexts.keys()].filter((key) => key === pluginId || key.startsWith(`${pluginId}:`));
}

// Host-state forwarding for isolated plugins (#4939 step 6). Installs on the
// first isolated activation only, so nothing runs while isolation is off.
pluginFrameHost.setOnFirstUse(() => installIsolatedHostBridge(pluginFrameHost));

/** Clean up host-side context tracking when the main watchdog retires an isolated frame. */
function cleanupRetiredIsolatedContext(contextKey: string, pluginId: string): void {
  cleanupRetiredIsolatedSubscriptions(contextKey, pluginId);
  // As in deactivatePlugin: once no context remains, drop the plugin's hotkeys,
  // including manifest default bindings that point at the retired frame.
  if (activeContextKeys(pluginId).length === 0) pluginHotkeyRegistry.clearPlugin(pluginId);
}

function cleanupRetiredIsolatedSubscriptions(contextKey: string, pluginId: string): void {
  const ctx = activeContexts.get(contextKey);
  if (!ctx) return;
  disposeSubscriptions(ctx);
  activeContexts.delete(contextKey);
  usePluginStore.getState().bumpContextRevision();
}

/** Removes what a context that ends for good subscribed to and registered. */
function disposeSubscriptions(ctx: PluginContext): void {
  const { pluginId } = ctx;
  endContext(ctx);
  // Emptied in place: the plugin's API adds to this same array.
  for (const sub of ctx.subscriptions.splice(0).reverse()) {
    try {
      sub.dispose();
    } catch (err) {
      rendererLog('core:plugins', 'error', `Error disposing subscription for ${pluginId}`, {
        meta: { pluginId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/** One start of a plugin, from activatePluginNow's first checks until it runs or was undone. */
interface PluginStart {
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
const startsUnderWay = new Set<PluginStart>();
/** The start each running context came from. */
const contextStarts = new WeakMap<PluginContext, PluginStart>();

/** The latest isolated start per context key, which is the one a frame under that key belongs to. */
const latestIsolatedStart = new Map<string, PluginStart>();

/** Whether a plugin is on: in the app and, for a project, there too. Built-ins are listed like any other plugin. */
function isOn(pluginId: string, projectId?: string): boolean {
  const { appEnabled, projectEnabled } = usePluginStore.getState();
  return appEnabled.includes(pluginId) && (!projectId || !!projectEnabled[projectId]?.includes(pluginId));
}

/**
 * Whether a plugin changed while this start was under way: it was cancelled or
 * turned off, another manifest was registered, or it now waits for approval,
 * can't run or is gone.
 */
function wasOvertaken({ entry, projectId, cancelled }: PluginStart): boolean {
  const { id } = entry.manifest;
  if (cancelled || !isOn(id, projectId)) return true;
  if (entry.source === 'builtin') return false;
  const now = usePluginStore.getState().plugins[id];
  if (!now || now.status === 'pending-approval' || now.status === 'disabled' || now.status === 'incompatible') return true;
  return JSON.stringify(now.manifest) !== JSON.stringify(entry.manifest);
}

/** The starts a plugin runs from: those of its running contexts first, then those under way that still count. */
function liveStarts(pluginId: string): PluginStart[] {
  const running = activeContextKeys(pluginId).flatMap((key) => contextStarts.get(activeContexts.get(key)!) ?? []);
  const underWay = [...startsUnderWay].filter((start) => start.entry.manifest.id === pluginId && !start.undone && !wasOvertaken(start));
  return [...running, ...underWay];
}

/** Cancels the starts under way for one context. What they subscribed to goes at once; the rest when they end. */
function cancelStarts(pluginId: string, projectId?: string): void {
  for (const start of startsUnderWay) {
    if (start.entry.manifest.id !== pluginId || start.projectId !== projectId) continue;
    start.cancelled = true;
    if (start.ctx) disposeSubscriptions(start.ctx);
  }
}

/** Runs one step of stopping a plugin. A step that fails or hangs is logged, and the rest goes on. */
async function runStopStep(pluginId: string, step: string, work: () => unknown): Promise<void> {
  try {
    await withTimeout(`${step} for "${pluginId}"`, PLUGIN_DEACTIVATE_TIMEOUT_MS, async () => { await work(); });
  } catch (err) {
    // telemetry-exempt: logged; the plugin is stopped either way
    rendererLog('core:plugins', 'error', `Error in ${step} for ${pluginId}`, {
      meta: { pluginId, error: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * Lets go of what a start that ended shared with the plugin's other starts, and
 * calls its module's deactivate() unless one of them uses the same module.
 * Everything but deactivate() is done before this returns.
 */
async function releaseStart(start: PluginStart): Promise<void> {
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
    await runStopStep(id, 'deactivate', () => mod.deactivate?.());
  }
}

/**
 * Undoes a start that didn't lead to a running context: what it registered, and
 * its frame unless a newer start of the same context has it by now. The
 * plugin's status, and any other start of it, stay as they are.
 */
async function undoStart(start: PluginStart): Promise<void> {
  const { entry: { manifest: { id } }, projectId, ctx, hotkeys } = start;
  if (wasOvertaken(start)) rendererLog('core:plugins', 'info', `Stopping ${id}: it changed while it was starting`, { meta: { pluginId: id } });
  start.undone = true;
  if (ctx) disposeSubscriptions(ctx);
  for (const hotkey of hotkeys) hotkey.dispose();
  await releaseStart(start);
  const contextKey = activationContextKey(id, projectId);
  if (latestIsolatedStart.get(contextKey) === start) {
    await runStopStep(id, 'frame removal', () => pluginFrameHost.deactivateIsolated(contextKey));
  }
}

// ── Activation timeouts ───────────────────────────────────────────────
// Activation awaits several IPC round-trips into the main process. If the
// main process is busy (e.g. mid app-update) one of those can hang forever,
// which used to leave the plugin — and any canvas widget it provides —
// spinning until a full app restart. Each await is bounded instead.

/** Timeout for a single IPC round-trip during activation. */
export const PLUGIN_IPC_TIMEOUT_MS = 10_000;
/** Timeout for the plugin's own activate() hook. */
export const PLUGIN_ACTIVATE_TIMEOUT_MS = 20_000;
/** Timeout for one step of stopping a plugin, such as its own deactivate() hook. */
export const PLUGIN_DEACTIVATE_TIMEOUT_MS = 10_000;

export class PluginActivationTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'PluginActivationTimeoutError';
  }
}

/**
 * Bound a promise by `timeoutMs`. The AbortSignal is handed to `work` so
 * abort-aware callees can bail early; IPC calls that ignore it are simply
 * abandoned — the timeout still unblocks activation either way.
 */
export async function withTimeout<T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PluginActivationTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── Activation retry / backoff ────────────────────────────────────────
// A plugin that errors during activation used to be skipped permanently, so
// a transient failure was indistinguishable from a broken plugin and only a
// restart recovered. Failures are now retried with exponential backoff.

/** Max activation attempts (initial attempt + retries) before giving up. */
export const MAX_ACTIVATION_ATTEMPTS = 4;
/** Base delay for exponential backoff between activation retries. */
export const ACTIVATION_RETRY_BASE_MS = 1_000;
/** Upper bound on a single backoff delay. */
export const ACTIVATION_RETRY_MAX_MS = 30_000;

interface ActivationAttempt {
  projectId?: string;
  projectPath?: string;
}

interface ActivationFailure extends ActivationAttempt {
  attempts: number;
  nextEligibleAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Last activation arguments per context key — lets a manual retry re-dispatch. */
const lastActivationAttempt = new Map<string, ActivationAttempt>();
/**
 * Most recent activation arguments per plugin id, regardless of context. A
 * canvas widget knows only the plugin id, so this is how a manual retry
 * recovers the project context of the attempt that failed.
 */
const lastAttemptByPlugin = new Map<string, ActivationAttempt>();
/** Failure bookkeeping per context key. */
const activationFailures = new Map<string, ActivationFailure>();

function activationContextKey(pluginId: string, projectId?: string): string {
  return projectId ? `${pluginId}:${projectId}` : pluginId;
}

/** Backoff delay for the Nth attempt (1-based), capped. */
export function activationRetryDelay(attempts: number): number {
  return Math.min(ACTIVATION_RETRY_BASE_MS * 2 ** (attempts - 1), ACTIVATION_RETRY_MAX_MS);
}

/**
 * Record a failed activation and schedule an automatic retry unless the
 * attempt budget is exhausted.
 */
function recordActivationFailure(pluginId: string, projectId?: string, projectPath?: string): void {
  const key = activationContextKey(pluginId, projectId);
  const prev = activationFailures.get(key);
  if (prev?.timer) clearTimeout(prev.timer);
  const attempts = (prev?.attempts ?? 0) + 1;

  if (attempts >= MAX_ACTIVATION_ATTEMPTS) {
    activationFailures.set(key, { attempts, nextEligibleAt: Infinity, projectId, projectPath });
    rendererLog('core:plugins', 'error', `Giving up on activating "${pluginId}" after ${attempts} attempts`, {
      meta: { pluginId, projectId, attempts },
    });
    return;
  }

  const delay = activationRetryDelay(attempts);
  const timer = setTimeout(() => {
    const record = activationFailures.get(key);
    if (record) record.timer = undefined;
    void activatePlugin(pluginId, projectId, projectPath);
  }, delay);
  // Don't hold the process open for a retry (no-op in the renderer).
  (timer as unknown as { unref?: () => void }).unref?.();

  activationFailures.set(key, {
    attempts,
    nextEligibleAt: Date.now() + delay,
    projectId,
    projectPath,
    timer,
  });
  rendererLog('core:plugins', 'warn', `Scheduling activation retry for "${pluginId}" in ${delay}ms`, {
    meta: { pluginId, projectId, attempts, delay },
  });
}

/** Clear failure bookkeeping after a successful activation. */
function clearActivationFailure(pluginId: string, projectId?: string): void {
  const key = activationContextKey(pluginId, projectId);
  const record = activationFailures.get(key);
  if (record?.timer) clearTimeout(record.timer);
  activationFailures.delete(key);
}

/**
 * User-initiated retry (e.g. from a stuck canvas widget). Clears the backoff
 * state and the errored status so activation can run again immediately.
 * Returns false when there's nothing to retry, or the plugin is off.
 */
export function retryPluginActivation(pluginId: string, projectId?: string): boolean {
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];
  if (!entry) return false;

  // Fall back to the project context of the last attempt when the caller
  // (e.g. a canvas widget) only knows the plugin id.
  const fallback = lastAttemptByPlugin.get(pluginId);
  const resolvedProjectId = projectId ?? fallback?.projectId;
  const resolvedKey = activationContextKey(pluginId, resolvedProjectId);
  const resolvedAttempt = lastActivationAttempt.get(resolvedKey) ?? fallback;

  if (entry.manifest.scope === 'project' && !resolvedProjectId) return false;
  // One that is off stays off until it is turned on in Settings.
  if (!isOn(pluginId, resolvedProjectId)) return false;

  clearActivationFailure(pluginId, resolvedProjectId);
  if (entry.status === 'errored') {
    store.setPluginStatus(pluginId, 'registered');
  }
  rendererLog('core:plugins', 'info', `Manual activation retry for "${pluginId}"`, {
    meta: { pluginId, projectId: resolvedProjectId },
  });
  void activatePlugin(pluginId, resolvedProjectId, resolvedAttempt?.projectPath);
  return true;
}

// ── Plugin system ready gate ─────────────────────────────────────────
// Resolves when initializePluginSystem() completes (including safe mode).
// Consumers (e.g. project switch in App.tsx) should await this before
// attempting to activate project-scoped plugins.
let _pluginSystemReadyResolve: () => void;
export let pluginSystemReady: Promise<void> = new Promise<void>((resolve) => {
  _pluginSystemReadyResolve = resolve;
});

// ── Pack plugin helpers ───────────────────────────────────────────────

/** Build a namespaced theme ID for a plugin-contributed theme. */
function packThemeId(pluginId: string, themeId: string): string {
  return `plugin:${pluginId}:${themeId}`;
}

/** Convert a plugin theme declaration to a ThemeDefinition and register it. */
function registerPackThemes(pluginId: string, themes: PluginThemeDeclaration[]): void {
  for (const decl of themes) {
    const def: ThemeDefinition = {
      id: packThemeId(pluginId, decl.id),
      name: decl.name,
      type: decl.type,
      colors: decl.colors as ThemeColors,
      hljs: decl.hljs as HljsColors,
      terminal: decl.terminal as TerminalColors,
      ...(decl.fonts ? { fonts: decl.fonts as ThemeFonts } : {}),
      ...(decl.gradients ? { gradients: decl.gradients as ThemeGradients } : {}),
    };
    registerTheme(def);
  }
}

/** Unregister all themes contributed by a plugin. */
function unregisterPackThemes(pluginId: string, themes: PluginThemeDeclaration[]): void {
  for (const decl of themes) {
    unregisterTheme(packThemeId(pluginId, decl.id));
  }
}

/**
 * Returns IDs of built-in plugins eligible for project-level activation.
 * Includes ALL project/dual-scoped builtins — the app-first gate in
 * handleProjectSwitch() controls actual activation via appEnabled.
 */
export function getBuiltinProjectPluginIds(): string[] {
  return getBuiltinPlugins()
    .filter(({ manifest }) => runsInProjects(manifest))
    .map(({ manifest }) => manifest.id);
}

/** What `read` gives, or `fallback` when it fails. */
async function readOr<T>(fallback: T, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    // telemetry-exempt: a setting that can't be read keeps its default.
    return fallback;
  }
}

/** The manifests on disk of the external plugins among `enabledIds`; the first folder with an id has it. */
async function externalPluginsOn(enabledIds: string[]): Promise<PluginManifest[]> {
  const { plugins } = usePluginStore.getState();
  if (enabledIds.every((id) => plugins[id]?.source === 'builtin')) return [];
  const found = new Map<string, PluginManifest>();
  for (const { manifest: raw, pluginPath } of await window.clubhouse.plugin.discoverCommunity()) {
    const { valid, manifest } = validateManifest(raw);
    if (!valid || !manifest || found.has(manifest.id) || !enabledIds.includes(manifest.id)) continue;
    if (!pluginIdConflict(plugins, manifest.id, pluginPath)) found.set(manifest.id, manifest);
  }
  return [...found.values()];
}

export async function initializePluginSystem(): Promise<void> {
  initializeMarketplaceHostBridge();
  const store = usePluginStore.getState();

  // Main decides safe mode at startup (crash-loop dialog or --safe-mode).
  if (await window.clubhouse.plugin.isSafeModeActive()) {
    store.setSafeModeActive(true);
    rendererLog('core:plugins', 'warn', 'Safe mode active — no plugins will be loaded');
    _pluginSystemReadyResolve();
    return;
  }

  rendererLog('core:plugins', 'info', 'Initializing plugin system');

  try {
    // Saved experimental flags, for the canvas migration and the cleanup of old ones below
    const experimentalFlags = await readOr<Record<string, boolean>>({}, () => window.clubhouse.app.getExperimentalSettings());

    // Register built-in plugins
    const builtins = getBuiltinPlugins();
    const defaults = getDefaultEnabledIds();
    const turnedOff = await readOr<ReadonlySet<unknown>>(new Set(), readDisabledBuiltins);
    for (const { manifest, module: mod } of builtins) {
      store.registerPlugin(manifest, 'builtin', '', 'registered');
      // Built-in manifests are loaded by initializeTrustedManifests in the main
      // process at startup — no IPC registration needed.
      store.setPluginModule(manifest.id, mod);
      // Only auto-enable default plugins at app level (app-level acts as availability gate for all scopes),
      // and leave the ones the person turned off as they are
      if (defaults.has(manifest.id) && !turnedOff.has(manifest.id)) {
        store.enableApp(manifest.id);
      }
    }

    const externalEnabled = await readOr(false, async () => await readSystemValue('external-plugins-enabled') === true);
    store.setExternalPluginsEnabled(externalEnabled);
    store.setShowBetaPlugins(await readOr(false, async () => (await window.clubhouse.marketplace.getMarketplaceSettings())?.showBetaPlugins === true));

    // Discover community plugins (only when external plugins are enabled)
    if (externalEnabled) {
      try {
        const communityPlugins = await window.clubhouse.plugin.discoverCommunity();
        for (const { manifest: rawManifest, pluginPath, fromMarketplace } of communityPlugins) {
          const source = fromMarketplace ? 'marketplace' as const : 'community' as const;
          const result = validateManifest(rawManifest);
          if (result.valid && result.manifest) {
            if (skipForIdConflict(result.manifest.id, source, pluginPath)) continue;
            store.registerPlugin(result.manifest, source, pluginPath, 'registered');
            preRegisterCanvasWidgets(result.manifest);
            // Notify main process to load trusted manifest from disk
            window.clubhouse.plugin.refreshManifestFromDisk(result.manifest.id);
            // Log deprecation warnings for plugins on old API versions
            if (result.warnings.length > 0) {
              rendererLog('core:plugins', 'warn', `Plugin "${result.manifest.name}" (${result.manifest.id}): ${result.warnings.join('; ')}`, {
                meta: { pluginId: result.manifest.id, warnings: result.warnings },
              });
            }
          } else {
            rendererLog('core:plugins', 'warn', `Community plugin incompatible: ${pluginPath}`, {
              meta: { pluginPath, errors: result.errors },
            });
            // Register as incompatible so it appears in settings
            const derivedId = (rawManifest as Record<string, unknown>)?.id as string || pluginPath.replace(/\/+$/, '').split('/').pop() || '';
            if (!derivedId) {
              rendererLog('core:plugins', 'warn', `Skipping plugin with empty ID: ${pluginPath}`, { meta: { pluginPath } });
              continue;
            }
            if (skipForIdConflict(derivedId, source, pluginPath)) continue;
            store.registerPlugin(incompatibleManifest(derivedId, rawManifest), source, pluginPath, 'incompatible', result.errors.join('; '));
          }
        }
      } catch (err) {
        rendererLog('core:plugins', 'error', 'Community plugin discovery failed', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    // Load persisted enabled lists
    // App-level config — merge with auto-enabled builtins so new builtins are always included
    let enabledListRead = false;
    try {
      const appConfig = await readSystemValue('app-enabled') as string[] | undefined;
      enabledListRead = true;
      if (Array.isArray(appConfig)) {
        // Drop removed built-ins (e.g. the Hub) so they don't linger as dead IDs.
        const { ids: persisted, changed } = stripRetiredPluginIds(
          appConfig,
          (id) => id in usePluginStore.getState().plugins,
        );
        // Merge: persisted list + any auto-enabled builtins not already present
        const currentAppEnabled = usePluginStore.getState().appEnabled;
        const merged = [...new Set([...persisted, ...currentAppEnabled])];
        store.loadAppPluginConfig(merged);
        if (changed) {
          await saveAppEnabled();
          rendererLog('core:plugins', 'info', 'Removed retired built-in plugins from app-enabled list');
        }
      }
    } catch {
      // No saved config — auto-enabled builtins remain
    }

    // Migration: canvas was previously auto-enabled in-memory via the
    // experimental 'canvas' flag but never persisted to the app-enabled
    // storage.  v0.38 removed the flag path, so existing users who had
    // canvas enabled lost their enablement.  Sub-plugins (group-project)
    // require MCP which is configured via MCP settings.
    if (experimentalFlags && experimentalFlags.canvas) {
      const migrationState = usePluginStore.getState();
      if (!migrationState.appEnabled.includes('canvas')) {
        migrationState.enableApp('canvas');
        rendererLog('core:plugins', 'info', 'Migrated canvas from experimental flag to app-enabled');
      }
      // Persist the migrated state
      try {
        await saveAppEnabled();
      } catch { /* best effort */ }
    }

    // Clean up stale experimental flags in a single pass.
    // - 'canvas': migrated to app-enabled above
    // - 'mcp': the Clubhouse MCP always runs now, with no setting (D69)
    // - retired features (Assistant, Agent Queue, Sessions): removed outright
    // - 'annex', 'clubhouseMcp', 'review': graduated long ago, and nothing reads them
    {
      const staleKeys = ['canvas', 'mcp', 'annex', 'clubhouseMcp', 'review', ...RETIRED_EXPERIMENTAL_FLAGS];
      const keysToRemove = staleKeys.filter((k) => experimentalFlags && k in experimentalFlags);
      if (keysToRemove.length > 0) {
        try {
          const cleaned = { ...experimentalFlags };
          for (const k of keysToRemove) delete cleaned[k];
          await window.clubhouse.app.saveExperimentalSettings(cleaned);
          for (const k of keysToRemove) {
            rendererLog('core:plugins', 'info', `Cleared stale '${k}' experimental flag`);
          }
        } catch { /* best effort */ }
      }
    }

    // Activate app-scoped and dual-scoped plugins that are in appEnabled.
    // Re-read the store to get the CURRENT state — the `store` reference
    // captured at the top of this function is stale after all the
    // registerPlugin / loadAppPluginConfig calls above.
    const currentState = usePluginStore.getState();
    const appEnabled = currentState.appEnabled;

    // Pre-register canvas widgets from enabled built-in plugin manifests so
    // they appear in the context menu immediately — before project-scoped
    // plugins have been activated via handleProjectSwitch().
    // Only pre-register for plugins that are actually in appEnabled.
    const appEnabledSet = new Set(appEnabled);
    for (const { manifest } of builtins) {
      if (appEnabledSet.has(manifest.id)) preRegisterCanvasWidgets(manifest);
    }

    // Settle permissions before anything starts. Also read when external plugins
    // are off, so turning them on later doesn't ask about what they already had.
    // Without the list of plugins that are on, that waits for the next start.
    if (enabledListRead) await recordPluginsAlreadyOn(() => externalPluginsOn(appEnabled));
    for (const pluginId of appEnabled) await holdForApproval(pluginId);

    // Activate plugins — write startup marker after manifest pre-registration
    // succeeds (above) but before activation, so a crash during init triggers
    // safe mode on the next launch without false-positives from invalid manifests.
    await window.clubhouse.plugin.startupMarkerWrite(appEnabled);

    for (const pluginId of appEnabled) {
      const entry = currentState.plugins[pluginId];
      if (entry && runsInApp(entry.manifest)) await activatePlugin(pluginId);
    }

    // Clear startup marker after successful init
    await window.clubhouse.plugin.startupMarkerClear();

    const state = usePluginStore.getState();
    const pluginCount = Object.keys(state.plugins).length;
    const activeCount = Object.values(state.plugins).filter((p) => p.status === 'activated').length;
    rendererLog('core:plugins', 'info', 'Plugin system initialized', {
      meta: { pluginCount, activeCount, appEnabled: state.appEnabled },
    });
  } catch (err) {
    rendererLog('core:plugins', 'error', 'Plugin system initialization failed', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  } finally {
    _pluginSystemReadyResolve();
  }
}

/**
 * Activate a plugin, measured as `clubhouse.plugin.activate` (spec §4.10).
 * Built-in plugin ids are sent as-is; any other plugin is `other` plus a
 * salted id hash. No span when there is nothing to activate.
 */
export async function activatePlugin(
  pluginId: string,
  projectId?: string,
  projectPath?: string,
  fence?: PluginEffectFence,
): Promise<void> {
  const entry = usePluginStore.getState().plugins[pluginId];
  const contextKey = activationContextKey(pluginId, projectId);
  if (!entry || !isTelemetryEnabled() || !willAttemptActivation(entry, contextKey, projectId)) {
    return activatePluginNow(pluginId, projectId, projectPath, fence);
  }
  const builtin = entry.source === 'builtin';
  const attempt = (activationFailures.get(activationContextKey(pluginId, projectId))?.attempts ?? 0) + 1;
  return tel.flow('clubhouse.plugin.activate', {
    attrs: [
      ATTR.pluginRef(builtin ? (pluginId as Parameters<typeof ATTR.pluginRef>[0]) : 'other'),
      ...(builtin ? [] : [ATTR.pluginIdHash(pluginId)]),
      ATTR.pluginOrigin(builtin ? 'builtin' : entry.source === 'marketplace' ? 'marketplace' : 'sideloaded'),
      ATTR.pluginScope(entry.manifest.scope),
      ATTR.pluginApiVersion(String(entry.manifest.engine?.api ?? 'none')),
      ATTR.attempt(attempt),
    ],
  }, () => activatePluginNow(pluginId, projectId, projectPath, fence), {
    classify: () => classifyActivation(pluginId, contextKey),
  });
}

/**
 * Mirrors activatePluginNow's early returns, so the span covers real
 * attempts only: not already-active contexts, blocked statuses, a plugin that is off, a project
 * plugin without a project, or an errored plugin whose retry is still
 * backing off or out of attempts (those would re-report the old error).
 */
function willAttemptActivation(entry: PluginRegistryEntry, contextKey: string, projectId?: string): boolean {
  if (activeContexts.has(contextKey)) return false;
  if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'pending-approval') return false;
  if (!isOn(entry.manifest.id, projectId)) return false;
  if (entry.manifest.scope === 'project' && !projectId) return false;
  if (entry.status === 'errored') {
    const failure = activationFailures.get(activationContextKey(entry.manifest.id, projectId));
    if ((failure?.attempts ?? 0) >= MAX_ACTIVATION_ATTEMPTS) return false;
    if (failure && Date.now() < failure.nextEligibleAt) return false;
  }
  return true;
}

/** The activation outcome, from the plugin's state once activatePluginNow settled. */
export function classifyActivation(pluginId: string, contextKey: string): Classification {
  if (activeContexts.has(contextKey)) return 'ok';
  const entry = usePluginStore.getState().plugins[pluginId];
  if (entry?.status !== 'errored') return { outcome: 'skipped' };
  const detail = entry.error ?? '';
  if (/module-graph resolution|Failed to load module/i.test(detail)) return { error: 'module_resolve_failed' };
  if (/did not export/i.test(detail)) return { error: 'invalid_export' };
  if (/timed out|timeout/i.test(detail)) return { error: 'activation_timeout' };
  return { error: 'activate_threw' };
}

async function activatePluginNow(
  pluginId: string,
  projectId?: string,
  projectPath?: string,
  fence?: PluginEffectFence,
): Promise<void> {
  if (fence) await checkPluginEffect(fence);
  const entry = usePluginStore.getState().plugins[pluginId];
  if (!entry) {
    rendererLog('core:plugins', 'error', `Cannot activate unknown plugin: ${pluginId}`);
    return;
  }

  if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'pending-approval') {
    rendererLog('core:plugins', 'warn', `Skipping activation of ${pluginId}: ${entry.status}`, {
      meta: { pluginId, status: entry.status, error: entry.error },
    });
    return;
  }

  // Read now, not by the caller: it may have been turned off since a list was read.
  if (!isOn(pluginId, projectId)) {
    rendererLog('core:plugins', 'debug', `Not starting ${pluginId}: it is off`, { meta: { pluginId, projectId } });
    return;
  }

  // An errored plugin is retryable: activation failures are often transient
  // (busy main process during an app update). Skip only while a backoff is
  // still pending or the attempt budget is spent.
  if (entry.status === 'errored') {
    const failure = activationFailures.get(activationContextKey(pluginId, projectId));
    const attempts = failure?.attempts ?? 0;
    if (attempts >= MAX_ACTIVATION_ATTEMPTS) {
      rendererLog('core:plugins', 'warn', `Skipping activation of ${pluginId}: errored, retries exhausted`, {
        meta: { pluginId, status: entry.status, error: entry.error, attempts },
      });
      return;
    }
    if (failure && Date.now() < failure.nextEligibleAt) {
      rendererLog('core:plugins', 'debug', `Deferring activation of ${pluginId}: retry already scheduled`, {
        meta: { pluginId, attempts, nextEligibleAt: failure.nextEligibleAt },
      });
      return;
    }
    if (failure?.timer) {
      clearTimeout(failure.timer);
      failure.timer = undefined;
    }
  }

  if (entry.manifest.scope === 'project' && !projectId) {
    rendererLog('core:plugins', 'warn', `Skipping activation of project-scoped plugin "${pluginId}" without project context`);
    return;
  }

  // The newest start of a context wins; an older one that is still under way undoes itself.
  // It counts from here, before anything is awaited, so stopping the plugin finds it.
  // One that is already running stays, also in the moment before its start has ended.
  if (!activeContexts.has(activationContextKey(pluginId, projectId))) cancelStarts(pluginId, projectId);
  const start: PluginStart = { entry, projectId, projectPath, hotkeys: [] };
  startsUnderWay.add(start);
  let result: StartResult;
  try {
    result = await runStart(start, projectPath, fence);
  } finally {
    if (result !== 'running') await undoStart(start);
    // Stopping the plugin cancels the start until here, so one that was stopped shows no error.
    const error = result && result !== 'running' && !wasOvertaken(start) ? result.error : undefined;
    startsUnderWay.delete(start);
    if (error !== undefined) {
      usePluginStore.getState().setPluginStatus(pluginId, 'errored', error);
      // Tried again later, unless a reviewed request started it.
      if (!fence) recordActivationFailure(pluginId, projectId, projectPath);
    }
  }
  for (const stopped of start.stopped ?? []) {
    if (liveStarts(pluginId).some((other) => other.projectId === stopped.projectId)) continue;
    if (stopped.projectId && !isStillOpen(stopped.projectId)) continue;
    await activatePluginNow(pluginId, stopped.projectId, stopped.projectPath, fence);
  }
}

/** Adds the default hotkeys of the manifest's commands, for those the plugin registered without registerWithHotkey(). */
function registerManifestHotkeys({ entry: { manifest }, hotkeys }: PluginStart): void {
  for (const { id, title, defaultBinding, global } of manifest.contributes?.commands ?? []) {
    const fullId = `${manifest.id}:${id}`;
    if (!defaultBinding || pluginHotkeyRegistry.getBinding(manifest.id, id) || !pluginCommandRegistry.has(fullId)) continue;
    hotkeys.push(pluginHotkeyRegistry.register(
      manifest.id, id, title, (...args: unknown[]) => pluginCommandRegistry.execute(fullId, ...args), defaultBinding, { global },
    ));
  }
}

/** How a start ended: with a running context, with an error to show, or neither. */
type StartResult = 'running' | { error: string } | undefined;

/** Carries out a start that activatePluginNow let through. Unless it says 'running', the caller undoes the start. */
async function runStart(start: PluginStart, projectPath?: string, fence?: PluginEffectFence): Promise<StartResult> {
  const { projectId } = start;
  let { entry } = start;
  const pluginId = entry.manifest.id;
  const contextKey = activationContextKey(pluginId, projectId);

  if (entry.source !== 'builtin' && await holdForApproval(pluginId, fence, start)) return;
  if (activeContexts.has(contextKey) || wasOvertaken(start)) return;
  const store = usePluginStore.getState();

  // Remember the arguments so a user-initiated retry can re-dispatch with the
  // same project context.
  lastActivationAttempt.set(contextKey, { projectId, projectPath });
  lastAttemptByPlugin.set(pluginId, { projectId, projectPath });

  const useIsolatedRuntime = entry.manifest.kind !== 'pack' && entry.source !== 'builtin' && isPluginIsolationEnabled();
  // A reviewed request already compared the manifest it was given.
  if (useIsolatedRuntime && !fence) {
    if (!await confirmManifestInMain(start, projectPath)) return;
    start.entry = entry = usePluginStore.getState().plugins[pluginId] ?? entry;
  }

  const ctx: PluginContext = {
    pluginId,
    pluginPath: entry.pluginPath,
    scope: entry.manifest.scope,
    projectId,
    projectPath,
    subscriptions: [],
    settings: {},
  };
  start.ctx = ctx;
  setContextManifest(ctx, entry.manifest);

  // Load settings — try in-memory store first, then persist from disk
  const settingsKey = projectId ? `${projectId}:${pluginId}` : `app:${pluginId}`;
  let savedSettings = store.pluginSettings[settingsKey];
  if (!savedSettings) {
    try {
      const scope = projectId || 'app';
      const persisted = await withTimeout(
        `settings read for "${pluginId}"`,
        PLUGIN_IPC_TIMEOUT_MS,
        () => readSystemValue(`settings-${scope}-${pluginId}`),
      ) as Record<string, unknown> | undefined;
      if (persisted && typeof persisted === 'object') {
        await checkPluginEffect(fence);
        store.loadPluginSettings(settingsKey, persisted);
        savedSettings = persisted;
      }
    } catch (err) {
      if (err instanceof PluginEffectFenceError) throw err;
      // No persisted settings (or the read hung) — use defaults rather than
      // blocking activation forever.
      if (err instanceof PluginActivationTimeoutError) {
        rendererLog('core:plugins', 'warn', `Timed out reading settings for plugin "${pluginId}"`, {
          meta: { pluginId, projectId, timeoutMs: PLUGIN_IPC_TIMEOUT_MS },
        });
      }
    }
  }
  if (savedSettings) {
    ctx.settings = { ...savedSettings };
  }

  const registerModule = (module: PluginModule) => {
    start.mod = module;
    store.setPluginModule(pluginId, module);
  };

  try {
    let mod: PluginModule | undefined;
    await checkPluginEffect(fence);
    if (wasOvertaken(start)) return;
    const isPack = entry.manifest.kind === 'pack';

    if (useIsolatedRuntime) {
      const activationMode = (!projectId && entry.manifest.scope === 'dual') ? 'app' as const : undefined;
      latestIsolatedStart.set(contextKey, start);

      try {
        await withTimeout(
          `activate() for "${pluginId}"`,
          PLUGIN_ACTIVATE_TIMEOUT_MS,
          async (signal) => {
            await checkPluginEffect(fence);
            return pluginFrameHost.activateIsolated({
              contextKey,
              pluginId,
              manifest: entry.manifest,
              ctx,
              mode: activationMode ?? (ctx.scope === 'app' ? 'app' : 'project'),
              projectId,
              projectPath,
              signal,
              onPermissionViolation: handlePermissionViolation,
              onFrameRetired: cleanupRetiredIsolatedContext,
            });
          },
        );
      } catch (err) {
        if (err instanceof PluginEffectFenceError) throw err;
        if (err instanceof IsolatedPluginModuleError && err.phase === 'module') {
          rendererLog('core:plugins', 'error', `Failed to load isolated module for plugin "${pluginId}"`, {
            meta: { pluginId, error: err.message, stack: err.stack },
          });
          return { error: `Failed to load module due to module-graph resolution: ${err.message}` };
        }
        throw err;
      }

      await checkPluginEffect(fence);
      if (wasOvertaken(start)) return;
      // Commands were registered in its frame.
      registerManifestHotkeys(start);

      await checkPluginEffect(fence);
      if (wasOvertaken(start)) return;
      store.setPluginStatus(pluginId, 'activated');
      contextStarts.set(ctx, start);
      activeContexts.set(contextKey, ctx);
      clearActivationFailure(pluginId, projectId);
      store.bumpContextRevision();
      return 'running';
    }

    if (isPack) {
      // Pack plugins have no main.js — use an empty synthetic module.
      mod = {};
      registerModule(mod);

      // Register pack contributions
      if (entry.manifest.contributes?.themes) {
        registerPackThemes(pluginId, entry.manifest.contributes.themes);
      }

      rendererLog('core:plugins', 'info', `Pack plugin "${pluginId}" activated`, {
        meta: { pluginId, themes: entry.manifest.contributes?.themes?.length ?? 0 },
      });
    } else if (entry.source === 'builtin') {
      // Built-in plugins already have their module set during registration
      mod = store.modules[pluginId];
      if (!mod) {
        rendererLog('core:plugins', 'error', `Built-in plugin ${pluginId} has no module`);
        return;
      }
      start.mod = mod;
    } else {
      // Dynamic import for community plugins.
      // Strip leading "./" from manifest.main so joining doesn't create an
      // unresolvable "./"-prefixed segment (kept from #1499).
      const mainPath = (entry.manifest.main || 'main.js').replace(/^\.\//, '');
      const fullModulePath = `${entry.pluginPath}/${mainPath}`;

      // Serve the module over the custom same-origin `clubhouse-plugin:` scheme
      // (Part B). Unlike a file:// URL or a pathless blob URL, this lets the
      // module's relative/bare imports resolve in both dev and prod. The
      // Date.now() version is embedded in the URL path so a re-import after a
      // plugin rebuild busts the cache for the entry AND its sibling modules.
      const moduleUrl = buildPluginModuleUrl(fullModulePath, Date.now());

      try {
        await checkPluginEffect(fence);
        mod = await dynamicImportModule(moduleUrl);
        await checkPluginEffect(fence);
        if (wasOvertaken(start)) return;
      } catch (err) {
      if (err instanceof PluginEffectFenceError) throw err;
        if (wasOvertaken(start)) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        const errStack = err instanceof Error ? err.stack : undefined;
        rendererLog('core:plugins', 'error', `Failed to load module for plugin "${pluginId}"`, {
          meta: { pluginId, modulePath: fullModulePath, moduleUrl, error: errMsg, stack: errStack },
        });
        return { error: `Failed to load module due to module-graph resolution: ${errMsg}` };
      }

      // Validate that the loaded module has expected exports
      if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
        const errMsg = `Plugin module at "${fullModulePath}" did not export a valid module object`;
        rendererLog('core:plugins', 'error', errMsg, { meta: { pluginId, modulePath: fullModulePath } });
        return { error: errMsg };
      }

      await checkPluginEffect(fence);
      registerModule(mod);
    }

    if (!isPack) {
      // Create the API — for dual plugins activated at app level, set mode explicitly
      const activationMode = (!projectId && entry.manifest.scope === 'dual') ? 'app' as const : undefined;
      await checkPluginEffect(fence);
      const api = createPluginAPI(ctx, activationMode, entry.manifest);

      if (entry.manifest.permissions?.includes('files')) {
        // Raw plugin data-directory operations require files permission (#1682).
        try {
          const dataDirRelative = projectId ? `files/${projectId}` : 'files';
          await withTimeout(
            `data directory mkdir for "${pluginId}"`,
            PLUGIN_IPC_TIMEOUT_MS,
            async () => { await checkPluginEffect(fence); return window.clubhouse.plugin.mkdir(pluginId, 'global', dataDirRelative); },
          );
        } catch (error) {
          if (error instanceof PluginEffectFenceError) throw error;
          // Best-effort — don't block activation if mkdir fails or hangs
          rendererLog('core:plugins', 'warn', `Failed to create data directory for plugin "${pluginId}"`);
        }
      }

      // Ensure the workspace directory exists if the plugin has workspace permission
      if (entry.manifest.permissions?.includes('workspace')) {
        try {
          const workspaceDir = computeWorkspaceRoot(pluginId);
          await withTimeout(
            `workspace mkdir for "${pluginId}"`,
            PLUGIN_IPC_TIMEOUT_MS,
            async () => { await checkPluginEffect(fence); return window.clubhouse.file.mkdir(workspaceDir); },
          );
        } catch (error) {
          if (error instanceof PluginEffectFenceError) throw error;
          rendererLog('core:plugins', 'warn', `Failed to create workspace directory for plugin "${pluginId}"`);
        }
      }

      // Call activate if it exists. A hung activate() would otherwise leave the
      // plugin's widgets on a placeholder spinner indefinitely — bound it so the
      // failure surfaces and the retry path can run.
      await checkPluginEffect(fence);
      if (wasOvertaken(start)) return;
      start.entered = true;
      const activate = mod.activate?.bind(mod);
      if (activate) {
        await withTimeout(`activate() for "${pluginId}"`, PLUGIN_ACTIVATE_TIMEOUT_MS, async () => {
          try {
            await activate(ctx, api);
          } finally {
            // It may end long after it was stopped or timed out, with more subscriptions by then.
            if (start.cancelled || start.undone) disposeSubscriptions(ctx);
          }
        });
      }

      // Before its hotkeys, which a newer start would otherwise take for its own
      await checkPluginEffect(fence);
      if (wasOvertaken(start)) return;
      registerManifestHotkeys(start);
    }

    // Update status
    await checkPluginEffect(fence);
    if (wasOvertaken(start)) return;
    store.setPluginStatus(pluginId, 'activated');
    contextStarts.set(ctx, start);
    activeContexts.set(contextKey, ctx);
    clearActivationFailure(pluginId, projectId);
    store.bumpContextRevision();
    return 'running';
  } catch (err) {
    if (err instanceof PluginEffectFenceError) throw err;
    const errMsg = err instanceof Error ? err.message : String(err);
    const errStack = err instanceof Error ? err.stack : undefined;
    rendererLog('core:plugins', 'error', `Error activating plugin "${pluginId}"`, {
      meta: { pluginId, source: entry.source, error: errMsg, stack: errStack },
    });
    // A detailed error: message on first line, stack on subsequent lines
    return { error: errStack ? `Activation failed: ${errMsg}\n${errStack}` : `Activation failed: ${errMsg}` };
  }
}

export async function deactivatePlugin(pluginId: string, projectId?: string, fence?: PluginEffectFence): Promise<void> {
  if (fence) await checkPluginEffect(fence);
  const contextKey = activationContextKey(pluginId, projectId);
  const ctx = activeContexts.get(contextKey);

  // Cancel any pending activation retry or start for this context regardless of
  // whether a context exists — a deactivated plugin should not be revived by one.
  clearActivationFailure(pluginId, projectId);
  cancelStarts(pluginId, projectId);

  if (!ctx) return;

  // The context goes before anything is awaited, so a start that comes meanwhile
  // doesn't take it for running.
  const start = contextStarts.get(ctx);
  activeContexts.delete(contextKey);
  disposeSubscriptions(ctx);
  const now = usePluginStore.getState();
  now.bumpContextRevision();
  // One that was disabled keeps saying why.
  if (activeContextKeys(pluginId).length === 0 && now.plugins[pluginId]?.status !== 'disabled') {
    now.setPluginStatus(pluginId, 'deactivated');
  }
  // Its isolated frame, if it has one, closes side by side with the rest.
  await Promise.all([
    start && releaseStart(start),
    pluginFrameHost.hasActiveFrame(contextKey)
      && runStopStep(pluginId, 'frame removal', () => pluginFrameHost.deactivateIsolated(contextKey)),
  ]);
  await checkPluginEffect(fence);
}

/**
 * Stops a plugin everywhere: app-wide and in every project, with the retries
 * and starts under way. It doesn't turn the plugin off; do that first, so
 * nothing starts it again meanwhile. The contexts stop side by side, so one
 * that hangs doesn't keep the others running. With a `fence`, throws when it fails.
 */
export async function stopPlugin(pluginId: string, fence?: PluginEffectFence): Promise<void> {
  const ofPlugin = (key: string) => key === pluginId || key.startsWith(`${pluginId}:`);
  const projectIds = new Set<string | undefined>([undefined]);
  for (const key of activeContextKeys(pluginId)) projectIds.add(activeContexts.get(key)?.projectId);
  for (const [key, { projectId }] of activationFailures) if (ofPlugin(key)) projectIds.add(projectId);
  for (const start of startsUnderWay) if (start.entry.manifest.id === pluginId) projectIds.add(start.projectId);
  const stopped = await Promise.allSettled([...projectIds].map((projectId) => deactivatePlugin(pluginId, projectId, fence)));
  for (const each of stopped) if (each.status === 'rejected' && each.reason instanceof PluginEffectFenceError) throw each.reason;
}

/** The open project as a list, empty when there is none or its path isn't known. */
const inOpenProject = ({ activeProjectId, activeProjectPath }: OpenProject = {}): Array<[string, string]> =>
  activeProjectId && activeProjectPath ? [[activeProjectId, activeProjectPath]] : [];

/** Whether a project's plugins may still start: no other project was opened. With none open, the last one's keep running. */
function isStillOpen(projectId: string): boolean {
  const { activeProjectId } = useProjectStore.getState();
  return !activeProjectId || activeProjectId === projectId;
}

/** Runs `start` for the app and for each of `projects` (id and path), as the plugin's scope allows. A plugin that is off there doesn't start. */
async function startInScope(
  pluginId: string,
  projects: Iterable<[string, string | undefined]>,
  start: (projectId?: string, projectPath?: string) => Promise<void>,
): Promise<void> {
  const manifest = usePluginStore.getState().plugins[pluginId]?.manifest;
  if (!manifest) return;
  if (runsInApp(manifest)) await start();
  if (!runsInProjects(manifest)) return;
  for (const [projectId, projectPath] of projects) {
    if (isStillOpen(projectId)) await start(projectId, projectPath);
  }
}

/**
 * Starts a plugin that was just turned on or approved, app-wide and in the open
 * project, where it is on. Other projects start it when they are opened.
 */
export function startPlugin(pluginId: string, open?: OpenProject): Promise<void> {
  return startInScope(pluginId, inOpenProject(open), (projectId, projectPath) => activatePlugin(pluginId, projectId, projectPath));
}

export async function handleProjectSwitch(
  oldProjectId: string | null,
  newProjectId: string,
  newProjectPath: string,
): Promise<void> {
  const store = usePluginStore.getState();

  // Deactivate project-scoped and dual-scoped plugins for the old project
  if (oldProjectId) {
    const oldEnabled = store.projectEnabled[oldProjectId] || [];
    for (const pluginId of oldEnabled) {
      const entry = store.plugins[pluginId];
      if (entry && runsInProjects(entry.manifest)) await deactivatePlugin(pluginId, oldProjectId);
    }
  }

  // Activate project-scoped and dual-scoped plugins for the new project.
  // One that is off in the app doesn't start (app-first gate).
  const newEnabled = store.projectEnabled[newProjectId] || [];
  for (const pluginId of newEnabled) {
    const entry = store.plugins[pluginId];
    if (entry && runsInProjects(entry.manifest)) await activatePlugin(pluginId, newProjectId, newProjectPath);
  }
}

export function getActiveContext(pluginId: string, projectId?: string): PluginContext | undefined {
  return activeContexts.get(activationContextKey(pluginId, projectId));
}

/**
 * Hot-reload a community plugin after its files have been updated on disk.
 * This tears down the running plugin instance (all contexts), re-reads the
 * manifest, clears the cached module, and re-activates the plugin where it is
 * on: app-wide, in the projects it was running in, and in the open project.
 * Other projects start it when they are opened, also one that was running if
 * another was opened meanwhile. App/project enabled state and
 * plugin settings are preserved across the reload.
 *
 * Built-in plugins cannot be hot-reloaded.
 *
 * With `restoreActiveOnly`, only the contexts running now come back. If one of
 * them fails, the whole plugin is left stopped and `errored`, without throwing.
 */
export async function hotReloadPlugin(
  pluginId: string,
  fence?: PluginEffectFence,
  opts?: OpenProject & { restoreActiveOnly?: boolean },
): Promise<void> {
  await checkPluginEffect(fence);
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];

  if (!entry) {
    rendererLog('core:plugins', 'error', `Cannot hot-reload unknown plugin: ${pluginId}`);
    return;
  }

  if (entry.source === 'builtin') {
    rendererLog('core:plugins', 'warn', `Cannot hot-reload built-in plugin: ${pluginId}`);
    return;
  }

  rendererLog('core:plugins', 'info', `Hot-reloading plugin: ${pluginId}`);

  // 1. Remember which contexts are running, with their project paths
  const wasActive = activeContextKeys(pluginId).map((key) => {
    const { projectId, projectPath } = activeContexts.get(key)!;
    return { projectId, projectPath };
  });

  // 2. Stop them, and the starts under way
  await stopPlugin(pluginId, fence);

  // If the plugin had no active contexts, ensure module cleanup
  if (wasActive.length === 0) {
    await checkPluginEffect(fence);
    store.removePluginModule(pluginId);
  }

  // 3. Re-read manifest from disk (with retry for in-flight file writes)
  let discovered: { manifest: unknown; pluginPath: string; fromMarketplace: boolean } | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    await checkPluginEffect(fence);
    const communityPlugins = await window.clubhouse.plugin.discoverCommunity().catch(async (err: unknown) => {
      // It is stopped by now, so its row says why.
      const error = `Could not read the plugins folder: ${err instanceof Error ? err.message : String(err)}. Restart Clubhouse to try again.`;
      // Here and below: a start may have come while the folder was read. Stopped first, so the row keeps the reason.
      await stopPlugin(pluginId, fence);
      await checkPluginEffect(fence);
      usePluginStore.getState().setPluginStatus(pluginId, 'errored', error);
      throw new Error(error);
    });
    await checkPluginEffect(fence);
    discovered = communityPlugins.find(
      (p: { pluginPath: string }) => p.pluginPath === entry.pluginPath
    );
    if (discovered) break;
    // Brief pause before retry in case files are still being written
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  if (!discovered) {
    rendererLog('core:plugins', 'error', `Plugin ${pluginId} no longer found at ${entry.pluginPath}`);
    await stopPlugin(pluginId, fence);
    await checkPluginEffect(fence);
    store.setPluginStatus(pluginId, 'errored', 'Plugin files not found after update');
    return;
  }

  const validation = validateManifest(discovered.manifest);
  if (!validation.valid || !validation.manifest) {
    rendererLog('core:plugins', 'error', `Updated plugin ${pluginId} has invalid manifest`, {
      meta: { errors: validation.errors },
    });
    // Keep the refused update's API version on the entry, so Settings and the
    // removed-API notice name the version that was refused, not the old one.
    await stopPlugin(pluginId, fence);
    await checkPluginEffect(fence);
    store.registerPlugin(
      { ...entry.manifest, engine: { ...entry.manifest.engine, api: declaredApiVersion(discovered.manifest) } },
      entry.source, entry.pluginPath, 'incompatible', validation.errors.join('; '),
    );
    return;
  }

  // The plugin keeps its id across an update; a different id is a different plugin.
  if (validation.manifest.id !== pluginId) {
    const error = `Updated manifest has id "${validation.manifest.id}", expected "${pluginId}"`;
    rendererLog('core:plugins', 'error', `Cannot reload plugin ${pluginId}: ${error}`, { meta: { pluginId } });
    await stopPlugin(pluginId, fence);
    await checkPluginEffect(fence);
    store.registerPlugin(entry.manifest, entry.source, entry.pluginPath, 'incompatible', error);
    return;
  }

  // 4. Re-register with updated manifest. A marketplace update can replace a
  //    local plugin, so where it came from is read again too.
  await checkPluginEffect(fence);
  // A start that came while the folder was read runs the old version: it stops, and starts again below.
  for (const { projectId, projectPath } of liveStarts(pluginId)) wasActive.push({ projectId, projectPath });
  store.registerPlugin(validation.manifest, discovered.fromMarketplace ? 'marketplace' : 'community', entry.pluginPath, 'registered');
  await stopPlugin(pluginId, fence);

  // 5. Elevated/dangerous permissions (including 'storage', #4939 / #1682) that
  //    aren't accepted yet require user approval before re-activation.
  if (await holdForApproval(pluginId, fence)) {
    // A remote refresh never admits or approves escalated permissions. Local approval controls own the next step.
    if (!fence) await window.clubhouse.plugin.refreshManifestFromDisk(pluginId);
    return;
  }

  // Refresh trusted manifest from disk (main process re-reads it)
  await checkPluginEffect(fence);
  if (fence) {
    if (!fence.refreshManifest) throw new PluginEffectFenceError();
    const inMain = await fence.refreshManifest();
    if (inMain && !isSameManifest(inMain, validation.manifest)) throw new PluginEffectFenceError();
  } else await window.clubhouse.plugin.refreshManifestFromDisk(pluginId);
  await checkPluginEffect(fence);

  if (opts?.restoreActiveOnly) {
    for (const { projectId, projectPath } of wasActive) {
      // The new manifest may no longer have this scope.
      if (validation.manifest.scope === (projectId ? 'app' : 'project')) continue;
      if (projectId && !isStillOpen(projectId)) continue;
      await activatePlugin(pluginId, projectId, projectPath, fence);
      const after = usePluginStore.getState().plugins[pluginId];
      if (after?.status !== 'errored') continue;
      // Also cancels the retry for each context, so none comes back on its own.
      await stopPlugin(pluginId, fence);
      store.removePluginModule(pluginId);
      store.setPluginStatus(pluginId, 'errored', after.error);
      return;
    }
    return;
  }

  // 6. Re-activate app-wide, in the projects it was running in and in the open
  //    one, wherever it is still on. Each project comes with its own path.
  const activationErrors: string[] = [];

  // Helper to attempt activation and track errors
  const tryActivate = async (projectId?: string, projectPath?: string) => {
    await activatePlugin(pluginId, projectId, projectPath, fence);
    const postEntry = usePluginStore.getState().plugins[pluginId];
    if (postEntry?.status === 'errored') {
      const label = projectId ? `project ${projectId}` : 'app';
      activationErrors.push(`${label}: ${postEntry.error || 'unknown error'}`);
      // Reset status so subsequent activations aren't skipped, and drop the
      // backoff state — a hot reload is a fresh start for the attempt budget.
      usePluginStore.getState().setPluginStatus(pluginId, 'registered');
      clearActivationFailure(pluginId, projectId);
    }
  };

  const projects = new Map<string, string | undefined>();
  for (const { projectId, projectPath } of wasActive) if (projectId) projects.set(projectId, projectPath);
  for (const [projectId, projectPath] of inOpenProject(opts)) projects.set(projectId, projectPath);
  await startInScope(pluginId, projects, tryActivate);

  const finalEntry = usePluginStore.getState().plugins[pluginId];

  if (activationErrors.length > 0) {
    rendererLog('core:plugins', 'warn', `Plugin ${pluginId} hot-reloaded with activation errors`, {
      meta: { newVersion: finalEntry?.manifest.version, status: finalEntry?.status, errors: activationErrors },
    });
    throw new Error(`Hot-reload activation failed: ${activationErrors.join('; ')}`);
  }

  rendererLog('core:plugins', 'info', `Plugin ${pluginId} hot-reloaded successfully`, {
    meta: { newVersion: finalEntry?.manifest.version, status: finalEntry?.status },
  });
}

/**
 * Approve the elevated/dangerous permissions a plugin waits for. This is
 * remembered and clears the pending-approval state. A plugin that is on then
 * starts: app-wide, and in the open project; other projects start it when they
 * are opened. One that is off stays off.
 *
 * `listed` is what the person saw. Nothing is approved when the plugin asks for
 * something else by now; its row shows the new list.
 */
export async function approvePluginPermissions(pluginId: string, opts?: OpenProject & { listed?: readonly string[] }): Promise<void> {
  const entry = usePluginStore.getState().plugins[pluginId];

  if (!entry || entry.status !== 'pending-approval') {
    rendererLog('core:plugins', 'warn', `Cannot approve permissions for ${pluginId}: not pending`);
    return;
  }
  const pending = entry.pendingPermissions ?? [];
  if (opts?.listed && (opts.listed.length !== pending.length || pending.some((p) => !opts.listed!.includes(p)))) {
    rendererLog('core:plugins', 'warn', `Not approving permissions for ${pluginId}: it asks for something else now`);
    return;
  }

  await acceptPermissions(pluginId, entry.manifest.permissions ?? []);

  // The plugin may have changed, or been answered for, while that was saved.
  const now = usePluginStore.getState().plugins[pluginId];
  if (now?.status !== 'pending-approval' || await holdForApproval(pluginId)) return;
  const store = usePluginStore.getState();
  store.setPendingPermissions(pluginId, undefined);
  store.setPluginStatus(pluginId, 'registered');

  rendererLog('core:plugins', 'info', `Permissions approved for ${pluginId}`);

  await startPlugin(pluginId, opts);
}

/**
 * Reject the elevated/dangerous permissions a plugin waits for. This is
 * remembered and disables the plugin.
 */
export function rejectPluginPermissions(pluginId: string): void {
  const store = usePluginStore.getState();
  const entry = store.plugins[pluginId];

  if (!entry || entry.status !== 'pending-approval') return;

  store.setPendingPermissions(pluginId, undefined);
  store.setPluginStatus(pluginId, 'disabled', PERMISSIONS_DECLINED);
  void declinePermissions(pluginId, entry.pendingPermissions ?? []);

  rendererLog('core:plugins', 'info', `Permissions rejected for ${pluginId}, plugin disabled`);
}

export interface RefreshResult {
  /** Plugin IDs that were newly discovered. */
  discovered: string[];
  /** Plugin IDs that were re-registered with an updated manifest. */
  refreshed: string[];
  /** Plugin IDs that were activated (were enabled but not active). */
  activated: string[];
  /** Plugin IDs whose API version is no longer supported. */
  incompatible: string[];
  /** Plugin IDs that were running and could not be reloaded; they are now stopped. */
  failed?: string[];
}

/**
 * Refresh ALL community plugins from disk — not just new ones.
 *
 * Re-discovers every community plugin, updates manifests for already-
 * registered plugins, and activates any that are in the enabled list
 * but not currently active (e.g. after an app update or failed init).
 *
 * When called with an `activeProject` context (Mission 69), also
 * activates project-scoped plugins for that project. Without the
 * context, project-scope plugins are only registered — they won't
 * activate until the user navigates away from and back to the project.
 *
 * Plugins whose API version is no longer supported are flagged as
 * incompatible with an explicit error message rather than silently
 * dropped.
 *
 * With `reloadActive`, running local (sideloaded) plugins are also restarted so
 * their code is imported again (#1679). Only the "Reload Local Plugins" button
 * asks for this; the other callers must not restart anything.
 */
export async function refreshCommunityPlugins(opts?: {
  activeProjectId?: string;
  activeProjectPath?: string;
  reloadActive?: boolean;
}): Promise<RefreshResult> {
  const store = usePluginStore.getState();
  const result: RefreshResult = { discovered: [], refreshed: [], activated: [], incompatible: [] };

  if (!store.externalPluginsEnabled) return result;

  const communityPlugins = await window.clubhouse.plugin.discoverCommunity();
  const foundPaths = new Set(communityPlugins.map((p: { pluginPath: string }) => p.pluginPath));

  for (const { manifest: rawManifest, pluginPath, fromMarketplace } of communityPlugins) {
    const id = (rawManifest as Record<string, unknown>)?.id as string | undefined;
    if (!id) continue;

    // A renamed folder: the one that registered this id is gone, so this one takes over.
    const owner = usePluginStore.getState().plugins[id];
    if (owner && owner.source !== 'builtin' && !foundPaths.has(owner.pluginPath)) {
      await releaseMissingPlugin(id, owner.pluginPath);
    }

    const source = fromMarketplace ? 'marketplace' as const : 'community' as const;
    if (skipForIdConflict(id, source, pluginPath)) continue;
    const validation = validateManifest(rawManifest);
    const existing = store.plugins[id];

    // Runs before the manifest is re-registered below: hotReloadPlugin reads the
    // new one from disk itself and checks it against the one registered now.
    // Packs have no code to import.
    if (opts?.reloadActive && source === 'community' && existing?.source === 'community'
      && existing.manifest.kind !== 'pack' && activeContextKeys(id).length > 0) {
      try {
        await hotReloadPlugin(id, undefined, { restoreActiveOnly: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        rendererLog('core:plugins', 'error', `Failed to reload plugin "${id}"`, {
          meta: { pluginId: id, error: message },
        });
        usePluginStore.getState().setPluginStatus(id, 'errored', `Reload failed: ${message}`);
      }
      const status = usePluginStore.getState().plugins[id]?.status;
      if (status === 'errored') {
        (result.failed ??= []).push(id);
        continue;
      }
      if (status === 'pending-approval') {
        result.refreshed.push(id);
        continue;
      }
    }

    if (validation.valid && validation.manifest) {
      // A running plugin that now asks for more stops until that is approved.
      const asksForMore = (await permissionsToApprove(validation.manifest)).length > 0;
      if (asksForMore) await stopPlugin(id);

      // Preserve activated status for plugins that are already running
      const isActive = usePluginStore.getState().plugins[id]?.status === 'activated';
      store.registerPlugin(validation.manifest, source, pluginPath, isActive ? 'activated' : 'registered');
      window.clubhouse.plugin.refreshManifestFromDisk(validation.manifest.id);

      if (existing) {
        result.refreshed.push(id);
      } else {
        result.discovered.push(id);
        rendererLog('core:plugins', 'info', `Discovered new plugin: ${id}`, {
          meta: { pluginPath, source },
        });
      }

      if (asksForMore && usePluginStore.getState().appEnabled.includes(id) && await holdForApproval(id)) continue;

      // For already-active pack plugins, re-register themes so the
      // theme registry reflects any manifest changes (new colors, added/
      // removed themes).  The registry is separate from the store, so
      // just preserving the 'activated' status above is not enough.
      if (isActive && validation.manifest.kind === 'pack') {
        // Register over the existing entries, then drop only the themes the new
        // manifest removed. Unregistering first would leave the active theme
        // missing for a moment and the theme store would fall back (#2096).
        const nextThemes = validation.manifest.contributes?.themes ?? [];
        registerPackThemes(id, nextThemes);
        const nextIds = new Set(nextThemes.map((t) => t.id));
        const removed = (existing?.manifest.contributes?.themes ?? []).filter((t) => !nextIds.has(t.id));
        unregisterPackThemes(id, removed);
      }

      // Activate if the plugin is in app-enabled but not yet active
      if (!isActive && runsInApp(validation.manifest) && usePluginStore.getState().appEnabled.includes(id)) {
        await activatePlugin(id);
        if (usePluginStore.getState().plugins[id]?.status === 'activated') result.activated.push(id);
      }

      // Mission 69: When called with an active project context, also
      // activate project-scoped (and dual-scoped) plugins at project
      // level if the user has them enabled for that project. Without
      // this, after toggling the external master flag from off→on and
      // running "Reload Local Plugins", project-scope plugins remain
      // dormant until the user navigates away and back to the project.
      if (opts?.activeProjectId && runsInProjects(validation.manifest)) {
        const fresh = usePluginStore.getState();
        const projectKey = `${id}:${opts.activeProjectId}`;
        if (fresh.appEnabled.includes(id) && fresh.projectEnabled[opts.activeProjectId]?.includes(id) && isStillOpen(opts.activeProjectId) && !activeContexts.has(projectKey)) {
          await activatePlugin(id, opts.activeProjectId, opts.activeProjectPath);
          if (activeContexts.has(projectKey) && !result.activated.includes(id)) {
            result.activated.push(id);
          }
        }
      }
    } else {
      // Plugin is incompatible — register with error details
      store.registerPlugin(incompatibleManifest(id, rawManifest), source, pluginPath, 'incompatible', validation.errors.join('; '));
      result.incompatible.push(id);

      if (existing && existing.status !== 'incompatible') {
        // Plugin was previously working — this is a newly broken plugin
        rendererLog('core:plugins', 'warn', `Plugin "${id}" is now incompatible`, {
          meta: { pluginId: id, pluginPath, errors: validation.errors },
        });
      }
    }
  }

  if (result.discovered.length || result.activated.length || result.incompatible.length || result.failed) {
    rendererLog('core:plugins', 'info', 'Community plugins refreshed', {
      meta: { ...result },
    });
  }

  return result;
}

/** Stop a plugin whose folder is gone and free its id. Where it is enabled is kept. */
async function releaseMissingPlugin(pluginId: string, pluginPath: string): Promise<void> {
  rendererLog('core:plugins', 'info', `Releasing plugin "${pluginId}": its folder is gone`, { meta: { pluginId, pluginPath } });
  await stopPlugin(pluginId);
  usePluginStore.getState().releasePlugin(pluginId);
}

/** @internal — only for tests */
export function _resetActiveContexts(): void {
  activeContexts.clear();
  startsUnderWay.clear();
  latestIsolatedStart.clear();
  _resetAcceptedPermissions();
  _resetActivationRetries();
  pluginFrameHost.reset();
}

/** @internal — only for tests */
export function _resetActivationRetries(): void {
  for (const record of activationFailures.values()) {
    if (record.timer) clearTimeout(record.timer);
  }
  activationFailures.clear();
  lastActivationAttempt.clear();
  lastAttemptByPlugin.clear();
}

/** @internal — only for tests */
export function _resetPluginSystemReady(): void {
  pluginSystemReady = new Promise<void>((resolve) => {
    _pluginSystemReadyResolve = resolve;
  });
}
