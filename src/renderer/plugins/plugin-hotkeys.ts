import type { Disposable } from '../../shared/plugin-types';
import { LayeredRegistry } from './layered-registry';

export interface PluginShortcut {
  /** Full command ID: pluginId:commandId */
  fullCommandId: string;
  pluginId: string;
  commandId: string;
  title: string;
  defaultBinding: string;
  currentBinding: string;
  global: boolean;
  handler: (...args: unknown[]) => void | Promise<void>;
}

const PLUGIN_OVERRIDES_KEY = 'clubhouse_plugin_shortcut_overrides';

type PluginOverrides = Record<string, string>;

function loadPluginOverrides(): PluginOverrides {
  try {
    const raw = localStorage.getItem(PLUGIN_OVERRIDES_KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* telemetry-exempt: unreadable saved overrides fall back to none. */ }
  return {};
}

function savePluginOverrides(overrides: PluginOverrides): void {
  try {
    localStorage.setItem(PLUGIN_OVERRIDES_KEY, JSON.stringify(overrides));
  } catch { /* telemetry-exempt: best-effort override save to localStorage. */ }
}

class PluginHotkeyRegistry {
  private shortcuts = new LayeredRegistry<PluginShortcut>();
  private overrides: PluginOverrides;
  private listeners = new Set<() => void>();
  /** Cached snapshot for useSyncExternalStore — must return the same reference until data changes. */
  private cachedSnapshot: PluginShortcut[] = [];

  constructor() {
    this.overrides = loadPluginOverrides();
  }

  /**
   * Register a plugin command with a hotkey binding.
   * First-claimer wins: if the binding is already taken (by system or another plugin),
   * the new registration proceeds but with an empty binding (unbound).
   * Disposing it brings back an earlier registration of the same command.
   */
  register(
    pluginId: string,
    commandId: string,
    title: string,
    handler: (...args: unknown[]) => void | Promise<void>,
    defaultBinding: string,
    options?: { global?: boolean },
  ): Disposable {
    const fullCommandId = `${pluginId}:${commandId}`;
    const shortcut: PluginShortcut = {
      fullCommandId,
      pluginId,
      commandId,
      title,
      defaultBinding,
      currentBinding: this.effectiveBinding(fullCommandId, defaultBinding),
      global: options?.global ?? false,
      handler,
    };

    const remove = this.shortcuts.add(fullCommandId, shortcut);
    this.notifyListeners();

    return {
      dispose: () => {
        if (!remove()) return;
        // The person may have changed the binding since the earlier one was registered.
        const earlier = this.shortcuts.get(fullCommandId);
        if (earlier) earlier.currentBinding = this.effectiveBinding(fullCommandId, earlier.defaultBinding);
        this.notifyListeners();
      },
    };
  }

  /** Get binding for a plugin command. */
  getBinding(pluginId: string, commandId: string): string | null {
    return this.shortcuts.get(`${pluginId}:${commandId}`)?.currentBinding || null;
  }

  /** Clear binding for a plugin command. */
  clearBinding(pluginId: string, commandId: string): void {
    this.setBinding(`${pluginId}:${commandId}`, '');
  }

  /** Set a new binding for a plugin command. */
  setBinding(fullCommandId: string, binding: string): void {
    this.rebind(fullCommandId, () => binding, { ...this.overrides, [fullCommandId]: binding });
  }

  /** Reset a plugin shortcut to its default binding. */
  resetBinding(fullCommandId: string): void {
    const { [fullCommandId]: _, ...rest } = this.overrides;
    this.rebind(fullCommandId, (shortcut) => shortcut.defaultBinding, rest);
  }

  /** Find a shortcut matching the given binding string. */
  findByBinding(binding: string): PluginShortcut | undefined {
    return this.shortcuts.values().find((shortcut) => shortcut.currentBinding === binding);
  }

  /** Get all registered plugin shortcuts (returns cached snapshot for useSyncExternalStore). */
  getAll(): PluginShortcut[] {
    return this.cachedSnapshot;
  }

  /** Get all shortcuts for a specific plugin. */
  getByPlugin(pluginId: string): PluginShortcut[] {
    return this.shortcuts.values().filter((s) => s.pluginId === pluginId);
  }

  /** Remove all shortcuts for a specific plugin (used on deactivation). */
  clearPlugin(pluginId: string): void {
    const ofPlugin = this.getByPlugin(pluginId);
    for (const { fullCommandId } of ofPlugin) this.shortcuts.delete(fullCommandId);
    if (ofPlugin.length > 0) this.notifyListeners();
  }

  /** Subscribe to changes. */
  onChange(callback: () => void): Disposable {
    this.listeners.add(callback);
    return { dispose: () => { this.listeners.delete(callback); } };
  }

  /** Clear all shortcuts (used in tests). */
  clear(): void {
    this.shortcuts.clear();
    this.notifyListeners();
  }

  // ── Private helpers ────────────────────────────────────────────────

  private rebind(fullCommandId: string, bindingOf: (shortcut: PluginShortcut) => string, overrides: PluginOverrides): void {
    const shortcut = this.shortcuts.get(fullCommandId);
    if (!shortcut) return;
    shortcut.currentBinding = bindingOf(shortcut);
    this.overrides = overrides;
    savePluginOverrides(overrides);
    this.notifyListeners();
  }

  /** The person's own binding, or else the default. None when something else has it. */
  private effectiveBinding(fullCommandId: string, defaultBinding: string): string {
    const binding = this.overrides[fullCommandId] ?? defaultBinding;
    const taken = binding && (this.isSystemBinding(binding) ? 'a system shortcut'
      : this.isPluginBinding(binding, fullCommandId) && 'another plugin shortcut');
    if (!taken) return binding;
    console.warn(`[PluginHotkeys] Binding "${binding}" for ${fullCommandId} collides with ${taken} — unbound`);
    return '';
  }

  private isSystemBinding(binding: string): boolean {
    // Lazy import to avoid circular deps
    try {
      const { useKeyboardShortcutsStore } = require('../stores/keyboardShortcutsStore');
      const { shortcuts } = useKeyboardShortcutsStore.getState();
      return Object.values(shortcuts).some(
        (s: { currentBinding: string }) => s.currentBinding === binding,
      );
    } catch { // telemetry-exempt: the shortcuts store may be unavailable; treated as not a system binding.
      return false;
    }
  }

  private isPluginBinding(binding: string, excludeFullId: string): boolean {
    return this.shortcuts.values().some((shortcut) => shortcut.fullCommandId !== excludeFullId && shortcut.currentBinding === binding);
  }

  private notifyListeners(): void {
    this.cachedSnapshot = this.shortcuts.values();
    for (const listener of this.listeners) {
      try { listener(); } catch { /* telemetry-exempt: a failing listener must not break the others. */ }
    }
  }
}

export const pluginHotkeyRegistry = new PluginHotkeyRegistry();
