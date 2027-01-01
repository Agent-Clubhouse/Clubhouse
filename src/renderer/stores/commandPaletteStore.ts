import { create } from 'zustand';
import { rendererLog } from '../plugins/renderer-logger';

const RECENTS_KEY = 'clubhouse_command_palette_recents';
const MAX_RECENTS = 20;

export type PaletteMode = 'all' | 'commands' | 'agents' | 'projects' | 'canvases';

interface RecentCommand {
  id: string;
  timestamp: number;
}

function loadRecents(): RecentCommand[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    if (raw) return JSON.parse(raw);
  } catch (err) {
    // telemetry-exempt: corrupt stored recents are logged and reset
    rendererLog('store:commandPalette', 'warn', 'Corrupt command palette recents in localStorage — reset to defaults', {
      meta: { key: RECENTS_KEY, error: err instanceof Error ? err.message : String(err) },
    });
  }
  return [];
}

function saveRecents(recents: RecentCommand[]): void {
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
  } catch { /* telemetry-exempt: recents are best-effort (quota) */ }
}

function deriveMode(query: string): PaletteMode {
  if (query.startsWith('>')) return 'commands';
  if (query.startsWith('@')) return 'agents';
  if (query.startsWith('#')) return 'canvases';
  if (query.startsWith('/')) return 'projects';
  return 'all';
}

export type InteractionSource = 'keyboard' | 'pointer';

interface CommandPaletteState {
  isOpen: boolean;
  query: string;
  mode: PaletteMode;
  selectedIndex: number;
  lastInteraction: InteractionSource;
  recentCommands: RecentCommand[];
  /** Open, optionally with a query already typed (the sidebar filter's Search everything). */
  open: (query?: string) => void;
  close: () => void;
  toggle: () => void;
  setQuery: (query: string) => void;
  moveSelection: (delta: number, maxIndex: number) => void;
  setSelectedIndex: (index: number) => void;
  /** Keep selectedIndex aligned when the result list updates without overriding lastInteraction. */
  syncSelectedIndex: (index: number) => void;
  recordRecent: (commandId: string) => void;
  isRecent: (commandId: string) => boolean;
}

export const useCommandPaletteStore = create<CommandPaletteState>((set, get) => ({
  isOpen: false,
  query: '',
  mode: 'all',
  selectedIndex: 0,
  lastInteraction: 'keyboard' as InteractionSource,
  recentCommands: loadRecents(),

  open: (query = '') => set({ isOpen: true, query, mode: deriveMode(query), selectedIndex: 0, lastInteraction: 'keyboard' }),
  close: () => set({ isOpen: false, query: '', mode: 'all', selectedIndex: 0, lastInteraction: 'keyboard' }),
  toggle: () => {
    if (get().isOpen) get().close();
    else get().open();
  },

  setQuery: (query) => {
    set({ query, mode: deriveMode(query), selectedIndex: 0 });
  },

  moveSelection: (delta, maxIndex) => {
    set((s) => {
      if (maxIndex < 0) return { selectedIndex: 0, lastInteraction: 'keyboard' };
      const next = s.selectedIndex + delta;
      if (next < 0) return { selectedIndex: maxIndex, lastInteraction: 'keyboard' };
      if (next > maxIndex) return { selectedIndex: 0, lastInteraction: 'keyboard' };
      return { selectedIndex: next, lastInteraction: 'keyboard' };
    });
  },

  setSelectedIndex: (index) => {
    set({ selectedIndex: index, lastInteraction: 'pointer' });
  },

  syncSelectedIndex: (index) => {
    set({ selectedIndex: index });
  },

  recordRecent: (commandId) => {
    const recents = get().recentCommands.filter((r) => r.id !== commandId);
    recents.unshift({ id: commandId, timestamp: Date.now() });
    const trimmed = recents.slice(0, MAX_RECENTS);
    set({ recentCommands: trimmed });
    saveRecents(trimmed);
  },

  isRecent: (commandId) => {
    return get().recentCommands.some((r) => r.id === commandId);
  },
}));
