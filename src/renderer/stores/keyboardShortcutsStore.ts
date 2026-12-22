import { create } from 'zustand';
import { SHORTCUT_OVERRIDES_KEY } from '../services/removed-home-data';
import { CHROME_STORAGE_KEY } from '../chrome/storageKey';
import { reportChromeActionFailed } from '../chrome/telemetry';

/** Legacy overrides used only to seed current bindings (docs/chrome-redesign-spec.md §5.3). */
const OVERRIDES_KEY = SHORTCUT_OVERRIDES_KEY;
const CHROME_SHORTCUTS_VERSION = 1;

export interface ShortcutDefinition {
  id: string;
  label: string;
  category: string;
  defaultBinding: string;
  /** Empty when unbound: a user binding took this action's default. */
  currentBinding: string;
  /** The action whose user binding took this one's default, if any. */
  conflictWith?: string;
}

type ShortcutOverrides = Record<string, string>;

/** Window events for the shortcuts that move through the focused chat. */
export const PREVIOUS_AGENT_MESSAGE_EVENT = 'clubhouse:chat-previous-message';
export const NEXT_AGENT_MESSAGE_EVENT = 'clubhouse:chat-next-message';

/**
 * Map from shifted symbol (macOS Cmd+Shift+1 fires '!') to the underlying digit.
 */
const SHIFTED_DIGIT_MAP: Record<string, string> = {
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
};

/**
 * Map from Option-modified digit (macOS Option+1 fires '¡') to the underlying digit.
 */
const ALT_DIGIT_MAP: Record<string, string> = {
  '¡': '1',
  '™': '2',
  '£': '3',
  '¢': '4',
  '∞': '5',
  '§': '6',
  '¶': '7',
  '•': '8',
  'ª': '9',
};

/** Normalize old bindings in memory, leaving the saved payload intact. */
function loadLegacyOverrides(): ShortcutOverrides {
  try {
    const raw = localStorage.getItem(OVERRIDES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).flatMap(([id, binding]) =>
        typeof binding === 'string' ? [[id, binding.replace('Comma', ',')]] : []));
    }
  } catch { /* ignore */ }
  return {};
}

/** Current overrides, under `shortcuts` in clubhouse_chrome_v2. Null until first seeded. */
function loadChromeOverrides(): ShortcutOverrides | null {
  try {
    const raw = localStorage.getItem(CHROME_STORAGE_KEY);
    const stored = raw ? (JSON.parse(raw) as { shortcuts?: { overrides?: unknown } } | null)?.shortcuts : undefined;
    if (!stored || typeof stored.overrides !== 'object' || stored.overrides === null) return null;
    return Object.fromEntries(
      Object.entries(stored.overrides as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
  } catch { /* ignore */ }
  return null;
}

function saveChromeOverrides(overrides: ShortcutOverrides): void {
  try {
    const raw = localStorage.getItem(CHROME_STORAGE_KEY);
    let state: Record<string, unknown> = {};
    try { state = raw ? JSON.parse(raw) ?? {} : {}; } catch { /* corrupt: chromeStore rewrites its own fields */ }
    state.shortcuts = { version: CHROME_SHORTCUTS_VERSION, overrides };
    localStorage.setItem(CHROME_STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('[store:shortcuts] Failed to persist new-layout shortcut overrides (quota?):', err instanceof Error ? err.message : err);
    reportChromeActionFailed('shortcut_save', err);
  }
}

type ShortcutSpec = Omit<ShortcutDefinition, 'currentBinding' | 'conflictWith'>;

const switchAgents = (binding: (n: number) => string): ShortcutSpec[] => Array.from({ length: 9 }, (_, i) => ({
  id: `switch-agent-${i + 1}`,
  label: `Switch to Agent ${i + 1}`,
  category: 'Agents',
  defaultBinding: binding(i + 1),
}));

const SHARED_SHORTCUTS: ShortcutSpec[] = [
  // General
  { id: 'command-palette', label: 'Command Palette', category: 'General', defaultBinding: 'Meta+K' },
  { id: 'toggle-settings', label: 'Toggle Settings', category: 'General', defaultBinding: 'Meta+,' },
  { id: 'toggle-help', label: 'Toggle Help', category: 'General', defaultBinding: 'Meta+Shift+/' },

  { id: 'toggle-sidebar', label: 'Toggle Sidebar', category: 'General', defaultBinding: 'Meta+B' },

  // ⌘⇧N keeps its id and binding and opens the New agent page (#2031).
  { id: 'new-quick-agent', label: 'New Agent', category: 'Agents', defaultBinding: 'Meta+Shift+N' },
  // Escape hatch for the "can scroll but can't type" xterm focus wedge: force
  // focus back to the active agent terminal without needing a mouse click
  // (clicks don't reliably refocus under Copilot CLI's mouse tracking).
  { id: 'focus-active-terminal', label: 'Focus Active CLI', category: 'Agents', defaultBinding: 'Meta+Shift+T' },
  { id: 'toggle-agent-details', label: 'Toggle Agent Details', category: 'Agents', defaultBinding: 'Meta+Alt+D' },
  { id: 'chat-previous-message', label: 'Previous Agent Message', category: 'Agents', defaultBinding: 'Meta+Alt+ArrowUp' },
  { id: 'chat-next-message', label: 'Next Agent Message', category: 'Agents', defaultBinding: 'Meta+Alt+ArrowDown' },
  // Projects
  { id: 'add-project', label: 'Add Project', category: 'Projects', defaultBinding: 'Meta+Shift+O' },
  { id: 'close-project', label: 'Close Project', category: 'Projects', defaultBinding: 'Meta+Shift+W' },
];

export const CHROME_SHORTCUTS: ShortcutSpec[] = [
  ...SHARED_SHORTCUTS,
  { id: 'open-quick-agent', label: 'New Quick Agent', category: 'Agents', defaultBinding: 'Meta+N' },
  ...['Files', 'Changes', 'Terminal', 'Browser', 'Artifacts'].map((label, i) => ({
    id: `panel-surface-${i + 1}`,
    label: `${label} Panel`,
    category: 'Panel',
    defaultBinding: `Meta+${i + 1}`,
  })),
  { id: 'toggle-agent-panel', label: 'Toggle Agent Panel', category: 'Panel', defaultBinding: 'Meta+\\' },
  ...switchAgents((n) => `Meta+Alt+${n}`),
];

const SEED_DEFAULTS = new Map(
  [...SHARED_SHORTCUTS, ...switchAgents((n) => `Meta+${n}`)].map((s) => [s.id, s.defaultBinding]),
);

/**
 * Seed bindings for actions that still exist. Skip old defaults such as ⌘1
 * re-recorded for switch-agent-1, so they don't take the Files binding.
 */
export function seedChromeOverrides(legacy: ShortcutOverrides): ShortcutOverrides {
  return Object.fromEntries(Object.entries(legacy).filter(([id, binding]) =>
    SEED_DEFAULTS.has(id) && binding !== SEED_DEFAULTS.get(id)));
}

/**
 * Resolve each action's binding. A user binding that claims another action's
 * default leaves that action unbound and records the conflict for Settings.
 */
export function buildShortcuts(
  definitions: ShortcutSpec[],
  overrides: ShortcutOverrides,
): Record<string, ShortcutDefinition> {
  const takenBy = new Map<string, string>();
  for (const def of definitions) if (overrides[def.id]) takenBy.set(overrides[def.id], def.id);
  const result: Record<string, ShortcutDefinition> = {};
  for (const def of definitions) {
    const override = overrides[def.id];
    const owner = !override ? takenBy.get(def.defaultBinding) : undefined;
    result[def.id] = owner && owner !== def.id
      ? { ...def, currentBinding: '', conflictWith: owner }
      : { ...def, currentBinding: override || def.defaultBinding };
  }
  return result;
}

interface KeyboardShortcutsState {
  shortcuts: Record<string, ShortcutDefinition>;
  editingId: string | null;
  overrides: ShortcutOverrides;
  setBinding: (id: string, binding: string) => void;
  resetBinding: (id: string) => void;
  resetAll: () => void;
  startEditing: (id: string) => void;
  stopEditing: () => void;
  getBindingForAction: (actionId: string) => string;
}

export const useKeyboardShortcutsStore = create<KeyboardShortcutsState>((set, get) => {
  let overrides = loadChromeOverrides();
  if (overrides === null) {
    overrides = seedChromeOverrides(loadLegacyOverrides());
    saveChromeOverrides(overrides);
  }
  const build = (bindings: ShortcutOverrides) => buildShortcuts(CHROME_SHORTCUTS, bindings);
  return {
    shortcuts: build(overrides),
    editingId: null,
    overrides,

    setBinding: (id, binding) => {
      const newOverrides = { ...get().overrides, [id]: binding };
      set({ overrides: newOverrides, shortcuts: build(newOverrides), editingId: null });
      saveChromeOverrides(newOverrides);
    },

    resetBinding: (id) => {
      const { [id]: _, ...rest } = get().overrides;
      set({ overrides: rest, shortcuts: build(rest), editingId: null });
      saveChromeOverrides(rest);
    },

    resetAll: () => {
      const inert = Object.fromEntries(Object.entries(get().overrides).filter(([id]) => !CHROME_SHORTCUTS.some(def => def.id === id)));
      set({ overrides: inert, shortcuts: build(inert), editingId: null });
      saveChromeOverrides(inert);
    },


    startEditing: (id) => set({ editingId: id }),
    stopEditing: () => set({ editingId: null }),

    getBindingForAction: (actionId) => {
      const shortcut = get().shortcuts[actionId];
      return shortcut?.currentBinding || '';
    },
  };
});

/**
 * Format a binding string for display (e.g., "Meta+K" -> "Cmd+K" on macOS, "Ctrl+K" on other platforms)
 */
export function formatBinding(binding: string): string {
  const isMac = typeof window !== 'undefined' && window.clubhouse?.platform === 'darwin';
  if (isMac) {
    return binding.replace(/Meta/g, '\u2318').replace(/Shift/g, '\u21E7').replace(/Alt/g, '\u2325');
  }
  return binding.replace(/Meta/g, 'Ctrl');
}

/**
 * Convert a KeyboardEvent into a binding string (e.g., "Meta+K").
 * Normalizes macOS shifted-digit symbols (Cmd+Shift+1 fires '!' on macOS) back to the digit.
 */
export function eventToBinding(e: KeyboardEvent): string | null {
  // Ignore modifier-only keypresses
  if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return null;

  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push('Meta');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');

  // Normalize key
  let key = e.key;

  // On macOS, Cmd+Shift+1 fires key='!' instead of '1'. Map shifted symbols back to digits.
  if (e.shiftKey && SHIFTED_DIGIT_MAP[key]) {
    key = SHIFTED_DIGIT_MAP[key];
  }

  // On macOS, Option+1 fires key='¡' instead of '1'. Map alt-modified symbols back to digits.
  if (e.altKey && ALT_DIGIT_MAP[key]) {
    key = ALT_DIGIT_MAP[key];
  }

  // On macOS, Option+W fires key='∑' instead of 'w'. Take the letter from the physical key.
  if (e.altKey && /^Key[A-Z]$/.test(e.code ?? '')) {
    key = e.code.slice(3);
  }

  if (key === ' ') key = 'Space';
  else if (key.length === 1) key = key.toUpperCase();

  parts.push(key);
  return parts.join('+');
}
