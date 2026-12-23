import { create } from 'zustand';
import { useBadgeSettingsStore } from './badgeSettingsStore';

// ── Badge types ────────────────────────────────────────────────────────

export type BadgeType = 'count' | 'dot';

export type BadgeTarget =
  | { kind: 'explorer-tab'; projectId: string; tabId: string }
  | { kind: 'app-plugin'; pluginId: string };

export interface Badge {
  id: string;
  source: string;
  type: BadgeType;
  value: number;
  target: BadgeTarget;
}

// ── Helpers ────────────────────────────────────────────────────────────

function targetKey(target: BadgeTarget): string {
  if (target.kind === 'explorer-tab') {
    return `explorer-tab:${target.projectId}:${target.tabId}`;
  }
  return `app-plugin:${target.pluginId}`;
}

function badgeId(source: string, target: BadgeTarget): string {
  return `${source}::${targetKey(target)}`;
}

function targetsMatch(a: BadgeTarget, b: BadgeTarget): boolean {
  return targetKey(a) === targetKey(b);
}

// ── Store interface ────────────────────────────────────────────────────

interface BadgeState {
  badges: Record<string, Badge>;

  // Mutations
  setBadge(source: string, type: BadgeType, value: number, target: BadgeTarget): void;
  clearBadge(id: string): void;
  clearBySource(source: string): void;
  clearByTarget(target: BadgeTarget): void;
  clearProjectBadges(projectId: string): void;
  clearAll(): void;

  // Selectors
  getDockCount(): number;
}

// ── Store ──────────────────────────────────────────────────────────────

export const useBadgeStore = create<BadgeState>((set, get) => ({
  badges: {},

  setBadge(source, type, value, target) {
    const id = badgeId(source, target);
    const existing = get().badges[id];
    if (existing && existing.type === type && existing.value === value && targetsMatch(existing.target, target)) {
      return;
    }
    const badge: Badge = { id, source, type, value, target };
    set((s) => ({ badges: { ...s.badges, [id]: badge } }));
  },

  clearBadge(id) {
    if (!(id in get().badges)) return;
    set((s) => {
      const { [id]: _, ...rest } = s.badges;
      return { badges: rest };
    });
  },

  clearBySource(source) {
    set((s) => {
      const next: Record<string, Badge> = {};
      for (const [id, badge] of Object.entries(s.badges)) {
        if (badge.source !== source) next[id] = badge;
      }
      return { badges: next };
    });
  },

  clearByTarget(target) {
    set((s) => {
      const next: Record<string, Badge> = {};
      for (const [id, badge] of Object.entries(s.badges)) {
        if (!targetsMatch(badge.target, target)) next[id] = badge;
      }
      return { badges: next };
    });
  },

  clearProjectBadges(projectId) {
    set((s) => {
      const next: Record<string, Badge> = {};
      for (const [id, badge] of Object.entries(s.badges)) {
        if (badge.target.kind === 'explorer-tab' && badge.target.projectId === projectId) continue;
        next[id] = badge;
      }
      return { badges: next };
    });
  },

  clearAll() {
    set({ badges: {} });
  },

  getDockCount() {
    const { enabled, pluginBadges } = useBadgeSettingsStore.getState();
    if (!enabled) return 0;
    let total = 0;
    for (const badge of Object.values(get().badges)) {
      if (!pluginBadges && badge.source.startsWith('plugin:')) continue;
      if (badge.type === 'count') total += badge.value;
    }
    return total;
  },
}));

// ── Side effects (auto-clear on navigate, dock sync) ───────────────────
// These are initialized lazily to avoid circular imports.
// Tracks unsubscribe functions so re-initialization (e.g. HMR) is safe.

/**
 * Subscribe to badge and badge-settings stores and sync the native dock badge
 * only when the computed dock count actually changes.
 */
export function initDockBadgeSync(): () => void {
  let lastSentDockCount: number | undefined;
  const syncDockBadge = () => {
    const count = useBadgeStore.getState().getDockCount();
    if (count === lastSentDockCount) return;
    try {
      const setDockBadge = window.clubhouse?.app?.setDockBadge;
      if (!setDockBadge) return;
      setDockBadge(count);
      lastSentDockCount = count;
    } catch {
      // Preload bridge may not be available in tests
    }
  };
  const unsubBadges = useBadgeStore.subscribe(syncDockBadge);
  const unsubSettings = useBadgeSettingsStore.subscribe(syncDockBadge);
  return () => {
    unsubBadges();
    unsubSettings();
  };
}

let sideEffectUnsubs: Array<() => void> = [];

export function initBadgeSideEffects(): void {
  // Tear down previous subscriptions (idempotency for HMR)
  for (const unsub of sideEffectUnsubs) unsub();
  sideEffectUnsubs = [];

  // Lazy imports to avoid circular dependencies
  const { useUIStore } = require('./uiStore');
  const { useProjectStore } = require('./projectStore');

  // Auto-clear on project switch
  let prevProjectId: string | null = useProjectStore.getState().activeProjectId;
  sideEffectUnsubs.push(useProjectStore.subscribe((state: { activeProjectId: string | null }) => {
    const nextProjectId = state.activeProjectId;
    if (nextProjectId && nextProjectId !== prevProjectId) {
      useBadgeStore.getState().clearProjectBadges(nextProjectId);
    }
    prevProjectId = nextProjectId;
  }));

  // Auto-clear on explorer tab switch
  let prevTab: string = useUIStore.getState().explorerTab;
  sideEffectUnsubs.push(useUIStore.subscribe((state: { explorerTab: string }) => {
    const nextTab = state.explorerTab;
    if (nextTab !== prevTab) {
      const projectId = useProjectStore.getState().activeProjectId;

      // Clear explorer-tab badges when switching to that tab
      if (projectId && nextTab !== 'settings' && nextTab !== 'help' && !nextTab.startsWith('plugin:app:')) {
        useBadgeStore.getState().clearByTarget({ kind: 'explorer-tab', projectId, tabId: nextTab });
      }

      // Clear app-plugin badges when switching to that plugin
      if (nextTab.startsWith('plugin:app:')) {
        const pluginId = nextTab.replace('plugin:app:', '');
        useBadgeStore.getState().clearByTarget({ kind: 'app-plugin', pluginId });
      }
    }
    prevTab = nextTab;
  }));

  // Dock badge sync — recalculate when badges OR badge settings change
  sideEffectUnsubs.push(initDockBadgeSync());
}
