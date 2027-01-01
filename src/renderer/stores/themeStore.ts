import { create } from 'zustand';
import { ThemeId, ThemeDefinition } from '../../shared/types';
import { emphasisSourceForSync, withCompletePalette, type SyncedEmphasis } from '../../shared/theme-colors';
import { THEME_PREVIEW_CHANGED_MESSAGE, isAuthoredPairPalette, selectedThemeSide, themeSidePalette, type PairedAppearance, type ThemeSelectionChange } from '../../shared/theme-pairs';
import { resolveThemeReplacement } from '../../shared/theme-replacements';
import { getTheme, getAllThemeIds, getAllThemes, BUILTIN_THEMES, onRegistryChange } from '../themes';
import { applyTheme } from '../themes/apply-theme';
import { rendererLog } from '../plugins/renderer-logger';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';

/** Notify the main process to update the Windows title bar overlay colors. */
function syncTitleBarOverlay(theme: ThemeDefinition): void {
  window.clubhouse.app.updateTitleBarOverlay({
    color: theme.colors.mantle,
    symbolColor: theme.colors.text,
  }).catch(() => { /* not on Windows or window not available */ });
}

/** Registry themes already include the gradient choice. Resolve again only
 * when the user has switched off a background that influenced the colours. */
export function activeThemePalette(theme: ThemeDefinition, gradientsOn: boolean): ThemeDefinition {
  if (gradientsOn || !theme.gradients) return theme;
  return isAuthoredPairPalette(theme) ? { ...theme, gradients: undefined } : withCompletePalette(theme, false);
}

/**
 * Push the applied theme to main. Main can't look plugin or custom themes up
 * by id, and Annex sends these colors to phones.
 */
function syncActiveThemeToMain(theme: ThemeDefinition, gradientsOn: boolean, selectedId = theme.id, provisional = false): void {
  try {
    const active = activeThemePalette(theme, gradientsOn);
    Promise.resolve(window.clubhouse.app.syncActiveTheme({
      // Match the selection even if its plugin just unloaded. Main only
      // broadcasts updates to the selected ID, including this fallback.
      id: selectedId,
      ...(provisional ? { provisional: true as const } : {}),
      type: theme.type,
      colors: active.colors,
      ...emphasisSourceForSync(active.colors),
      terminal: active.terminal,
      ...(active.gradients ? { gradients: active.gradients } : {}),
      // A pop-out can't look up a plugin or custom theme, so it gets the whole one (#5635).
      ...(isBuiltinTheme(theme.id) ? {} : { definition: popoutDefinition(theme) }),
    })).catch((err: unknown) => {
      // Main rejected it (or isn't ready yet); phones keep the previous theme (#2472).
      rendererLog('core:theme', 'warn', 'Active theme sync failed', {
        meta: { themeId: theme.id, error: err instanceof Error ? err.message : String(err) },
      });
    });
  } catch {
    /* telemetry-exempt: preload bridge not available yet — the next apply resyncs */
  }
}

/** Main-process side effects of applying a theme. */
function syncAppliedTheme(theme: ThemeDefinition, gradientsOn: boolean, selectedId = theme.id, provisional = false): void {
  syncTitleBarOverlay(theme);
  syncActiveThemeToMain(theme, gradientsOn, selectedId, provisional);
}

/** Just the fields applyTheme reads, so the push stays plain data. */
function popoutDefinition(theme: ThemeDefinition): ThemeDefinition & SyncedEmphasis {
  const { id, name, type, colors, hljs, terminal, fontOverride, fonts, gradients } = theme;
  return {
    id, name, type, colors, hljs, terminal, ...emphasisSourceForSync(colors),
    ...(fontOverride ? { fontOverride } : {}),
    ...(fonts ? { fonts } : {}),
    ...(gradients ? { gradients } : {}),
  };
}

function isBuiltinTheme(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTIN_THEMES, id);
}

/** What shows while the selected theme is missing: light for a light one, when that's known. */
function fallbackTheme(type: string | undefined): ThemeDefinition {
  return BUILTIN_THEMES[type === 'light' ? 'catppuccin-latte' : 'catppuccin-mocha'];
}

function isPopoutWindow(): boolean {
  return !!window.clubhouse.window?.isPopout();
}

/**
 * The selected theme as the main window synced it, usable by a pop-out. Main
 * sends it for themes only the main window has registered. Anything that
 * isn't a whole theme for `id` is ignored, and the pop-out falls back as before.
 */
function syncedThemeFor(id: ThemeId, value: unknown): ThemeDefinition | undefined {
  const t = value as Partial<ThemeDefinition> | null | undefined;
  if (!t || typeof t !== 'object' || t.id !== id) return undefined;
  if (!t.colors || typeof t.colors !== 'object' || !t.terminal || typeof t.terminal !== 'object') return undefined;
  if (!t.hljs || typeof t.hljs !== 'object') return undefined;
  return withCompletePalette(t as ThemeDefinition);
}

function pairedPalette(theme: ThemeDefinition, paired?: PairedAppearance): ThemeDefinition {
  const reference = selectedThemeSide(theme.id, paired);
  return reference ? themeSidePalette(reference, theme) : theme;
}

interface ThemeState {
  themeId: ThemeId;
  theme: ThemeDefinition;
  paired?: PairedAppearance;
  changeSelection: (change: ThemeSelectionChange) => Promise<void>;
  /** All available theme IDs (builtins + plugin-contributed). */
  availableThemeIds: ThemeId[];
  /** Whether themes may use their fonts and gradients: the themeGradients flag, on unless saved off. */
  experimentalGradients: boolean;
  loadTheme: () => Promise<void>;
  manifestPending?: boolean;
  finishManifestStartup: (owner?: string) => Promise<void>;
  setTheme: (id: ThemeId) => Promise<void>;
  /** Save the gradient flag in order and apply it after the host commits. */
  setThemeGradients: (on: boolean) => Promise<boolean>;
  /** Refresh the available themes list from the registry. */
  refreshAvailable: () => void;
}

// Only the latest theme read may apply or sync its result.
let themeLoadVersion = 0;
let pluginStartupComplete = false;
const settledManifestOwners = new Set<string>();
let gradientWrites = Promise.resolve(true);

export const useThemeStore = create<ThemeState>((set, get) => ({
  themeId: 'catppuccin-mocha',
  theme: BUILTIN_THEMES['catppuccin-mocha'],
  availableThemeIds: getAllThemeIds(),
  experimentalGradients: true,

  loadTheme: async () => {
    const version = ++themeLoadVersion;
    try {
      const [settings, experimental] = await Promise.all([
        window.clubhouse.app.getTheme(),
        window.clubhouse.app.getExperimentalSettings().catch((): undefined => undefined),
      ]);
      if (version !== themeLoadVersion) return;
      const id = resolveThemeReplacement(settings?.themeId || 'catppuccin-mocha') as ThemeId;
      const popout = isPopoutWindow();
      // A pop-out has no plugin themes: it applies the one main synced (#5635).
      const local = getTheme(id);
      const owner = id.startsWith('plugin:') ? id.split(':')[1] : undefined;
      if (local && owner) settledManifestOwners.add(owner);
      const waitingForOwner = !pluginStartupComplete && !!owner && !settledManifestOwners.has(owner);
      const manifest = !local && (popout || waitingForOwner)
        ? syncedThemeFor(id, settings?.manifestTheme) : undefined;
      const manifestPending = !!manifest && !popout;
      const fromMain = popout && !local ? syncedThemeFor(id, settings?.activeTheme) : undefined;
      const previous = get();
      const side = settings?.themeType ?? (previous.themeId === id && previous.manifestPending ? previous.theme.type : undefined);
      const theme = pairedPalette(local ?? fromMain ?? manifest ?? fallbackTheme(side), settings?.paired);
      const experimentalGradients = experimental ? isGraduatedFlagOn(experimental, 'themeGradients') : previous.experimentalGradients;
      // localStorage is shared with the main window: a pop-out never rewrites the
      // caches the next launch's first paint reads, least of all with a fallback.
      const paired = settings?.paired;
      applyTheme(theme, popout ? { experimentalGradients, paired, persistCache: false } : { experimentalGradients, paired });
      // A pop-out can be showing a fallback for the selected theme. Pushing that
      // would replace the main window's colors in every title bar and on paired
      // phones. The theme main sent is already what main has: only this window's
      // title bar needs it, and pushing it back would start a sync loop.
      if (popout) syncTitleBarOverlay(theme);
      else syncAppliedTheme(theme, experimentalGradients, id, manifestPending);
      set({ themeId: id, theme, paired: settings?.paired, manifestPending, experimentalGradients, availableThemeIds: getAllThemeIds() });
    } catch {
      // telemetry-exempt: an unreadable theme falls back to a default theme
      if (version !== themeLoadVersion) return;
      const { themeId, theme, manifestPending, experimentalGradients } = get();
      if (manifestPending) {
        const fallback = fallbackTheme(theme.type);
        applyTheme(fallback, { experimentalGradients });
        syncAppliedTheme(fallback, experimentalGradients, themeId);
        set({ theme: fallback, manifestPending: false });
        return;
      }
      // Use default on error. A pop-out leaves the shared flash-prevention cache alone.
      if (isPopoutWindow()) applyTheme(BUILTIN_THEMES['catppuccin-mocha'], { persistCache: false });
      else applyTheme(BUILTIN_THEMES['catppuccin-mocha']);
    }
  },

  finishManifestStartup: async (owner) => {
    if (owner) settledManifestOwners.add(owner);
    else pluginStartupComplete = true;
    const { themeId, manifestPending } = get();
    if (manifestPending && (!owner || themeId.startsWith(`plugin:${owner}:`))) {
      await get().loadTheme();
    }
  },

  changeSelection: async (change) => {
    try {
      await window.clubhouse.app.saveTheme(change);
    } catch (err) {
      // telemetry-exempt: the failed save is shown by the caller.
      if (err instanceof Error && err.message.includes(THEME_PREVIEW_CHANGED_MESSAGE)) await get().loadTheme();
      throw err;
    }
    await get().loadTheme();
  },

  setTheme: async (id) => {
    if (get().paired) return get().changeSelection({ themeId: id });
    const theme = getTheme(id);
    if (!theme) return;
    const version = ++themeLoadVersion;
    const themeId = resolveThemeReplacement(id);
    try {
      await window.clubhouse.app.saveTheme({ themeId });
    } catch (err) {
      // telemetry-exempt: refresh the host selection before showing the save failure.
      if (version === themeLoadVersion && err instanceof Error && err.message.includes(THEME_PREVIEW_CHANGED_MESSAGE)) await get().loadTheme();
      throw err;
    }
    if (version !== themeLoadVersion) {
      // A concurrent load or selection can supersede this write. Ask the host
      // which choice actually committed before repainting.
      await get().loadTheme();
      return;
    }
    const { experimentalGradients } = get();
    applyTheme(theme, { experimentalGradients });
    syncAppliedTheme(theme, experimentalGradients);
    set({ themeId, theme, manifestPending: false });
  },

  setThemeGradients: (on) => {
    const saving = gradientWrites.then(async () => {
      const previous = get().experimentalGradients;
      const loadVersion = themeLoadVersion;
      const show = (value: boolean) => {
        const { theme, paired } = get();
        applyTheme(theme, isPopoutWindow() ? { experimentalGradients: value, paired, persistCache: false } : { experimentalGradients: value, paired });
        set({ experimentalGradients: value });
      };
      try {
        await window.clubhouse.app.setThemeGradients(on);
      } catch {
        // telemetry-exempt: the settings page reports the refusal.
        if (loadVersion === themeLoadVersion) show(previous);
        else await get().loadTheme();
        return false;
      }
      if (loadVersion !== themeLoadVersion) {
        await get().loadTheme();
      } else {
        show(on);
        if (!isPopoutWindow()) {
          const { theme, themeId, manifestPending } = get();
          syncActiveThemeToMain(theme, on, themeId, manifestPending);
        }
      }
      return true;
    });
    gradientWrites = saving.catch(() => false);
    return saving;
  },

  refreshAvailable: () => {
    set({ availableThemeIds: getAllThemeIds() });
  },
}));

/** Push non-builtin themes to the main process so MCP tools can see them. */
function syncPluginThemesToMain(): void {
  try {
    const builtinIds = new Set(Object.keys(BUILTIN_THEMES));
    const allThemes = getAllThemes();
    const pluginThemes = Object.values(allThemes)
      .filter((t) => !builtinIds.has(t.id))
      .map((t) => ({ id: t.id, name: t.name, type: t.type }));
    Promise.resolve(window.clubhouse.app.syncPluginThemes(pluginThemes)).catch(() => {
      /* main process not ready yet — safe to ignore */
    });
  } catch {
    /* telemetry-exempt: preload bridge not available yet; the next registry change resyncs */
  }
}

// Auto-refresh available themes when the registry changes.
onRegistryChange(() => {
  const store = useThemeStore.getState();
  store.refreshAvailable();
  if (isPopoutWindow()) return;

  const registered = getTheme(store.themeId);
  const currentTheme = registered && pairedPalette(registered, store.paired);
  if (!currentTheme && store.manifestPending) {
    // Recheck admission on registry changes, but keep the current palette
    // while the selected owner has yet to register.
    syncPluginThemesToMain();
    void store.loadTheme();
    return;
  }
  if (!currentTheme) {
    // Active theme was unregistered — clear stale flash-prevention cache and fall back.
    // The cache is only removed here, atomically with applying the fallback that replaces it,
    // so we never leave the cache in a state that doesn't match the applied CSS.
    // themeId keeps the user's selection (same as loadTheme when a plugin theme isn't
    // registered yet): a pack refresh unregisters and re-registers its themes, and
    // overwriting themeId here would strand the user on the fallback (#2096).
    const fallback = fallbackTheme(store.theme.type);
    if (store.theme.id !== fallback.id) {
      try { localStorage.removeItem('clubhouse-theme-vars'); } catch { /* telemetry-exempt: the flash-prevention cache is best-effort */ }
      applyTheme(fallback, { experimentalGradients: store.experimentalGradients });
      syncAppliedTheme(fallback, store.experimentalGradients, store.themeId);
      useThemeStore.setState({ theme: fallback });
    }
  } else {
    // Theme is still registered — re-apply to pick up any variable changes from updated
    // plugin themes. applyTheme atomically re-writes the flash-prevention cache so it stays
    // consistent with the CSS variables that were just written to the document.
    if (store.themeId.startsWith('plugin:')) settledManifestOwners.add(store.themeId.split(':')[1]);
    applyTheme(currentTheme, { experimentalGradients: store.experimentalGradients, paired: store.paired });
    syncAppliedTheme(currentTheme, store.experimentalGradients);
    if (currentTheme !== store.theme || store.manifestPending) {
      // A previously unavailable theme is now registered, or the active one was
      // re-registered with new colours under the same id (a pack update, #2123):
      // update state to match the CSS, so getCurrent() and onDidChange follow.
      useThemeStore.setState({ theme: currentTheme, manifestPending: false });
    }
  }

  // Sync plugin themes to main process for MCP tool visibility
  syncPluginThemesToMain();
});
