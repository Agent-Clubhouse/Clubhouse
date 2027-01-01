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

function withoutBadges(badges: Record<string, Badge>, drop: (badge: Badge) => boolean): Record<string, Badge> {
  return Object.fromEntries(Object.entries(badges).filter(([, badge]) => !drop(badge)));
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
  /** Every badge a plugin set, or only those on one project's tabs. */
  clearPluginBadges(pluginId: string, projectId?: string): void;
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
    set((s) => ({ badges: withoutBadges(s.badges, (badge) => badge.source === source) }));
  },

  clearByTarget(target) {
    set((s) => ({ badges: withoutBadges(s.badges, (badge) => targetsMatch(badge.target, target)) }));
  },

  clearProjectBadges(projectId) {
    set((s) => ({ badges: withoutBadges(s.badges, ({ target }) => target.kind === 'explorer-tab' && target.projectId === projectId) }));
  },

  clearPluginBadges(pluginId, projectId) {
    set((s) => ({
      badges: withoutBadges(s.badges, ({ source, target }) => source.startsWith(`plugin:${pluginId}:`)
        && (projectId === undefined || (target.kind === 'explorer-tab' && target.projectId === projectId))),
    }));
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
      // telemetry-exempt: the preload bridge may be missing (tests, early start); the next change sends again
    }
  };
  const unsubBadges = useBadgeStore.subscribe(syncDockBadge);
  const unsubSettings = useBadgeSettingsStore.subscribe(syncDockBadge);
  return () => {
    unsubBadges();
    unsubSettings();
  };
}
