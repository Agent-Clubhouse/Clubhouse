import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useBadgeStore, BadgeTarget, initDockBadgeSync } from './badgeStore';
import { useBadgeSettingsStore } from './badgeSettingsStore';

function getState() {
  return useBadgeStore.getState();
}

function reset() {
  useBadgeStore.setState({ badges: {} });
  // Reset badge settings to defaults (all enabled)
  useBadgeSettingsStore.setState({
    enabled: true,
    pluginBadges: true,
    projectRailBadges: true,
    projectOverrides: {},
  });
}

describe('badgeStore', () => {
  beforeEach(() => {
    reset();
  });

  describe('setBadge', () => {
    it('adds a count badge for an explorer tab', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'count', 3, target);
      expect(Object.keys(getState().badges)).toHaveLength(1);
      const badge = Object.values(getState().badges)[0];
      expect(badge.source).toBe('core:agents');
      expect(badge.type).toBe('count');
      expect(badge.value).toBe(3);
      expect(badge.target).toEqual(target);
    });

    it('adds a dot badge for an explorer tab', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'dot', 1, target);
      const badge = Object.values(getState().badges)[0];
      expect(badge.type).toBe('dot');
      expect(badge.value).toBe(1);
    });

    it('adds a badge for an app-plugin', () => {
      const target: BadgeTarget = { kind: 'app-plugin', pluginId: 'hub' };
      getState().setBadge('plugin:hub', 'count', 5, target);
      const badge = Object.values(getState().badges)[0];
      expect(badge.source).toBe('plugin:hub');
      expect(badge.target).toEqual(target);
    });

    it('overwrites an existing badge from the same source to the same target', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'count', 3, target);
      getState().setBadge('core:agents', 'count', 7, target);
      expect(Object.keys(getState().badges)).toHaveLength(1);
      expect(Object.values(getState().badges)[0].value).toBe(7);
    });

    it('allows multiple sources to badge the same target', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'count', 3, target);
      getState().setBadge('plugin:my-plugin', 'count', 2, target);
      expect(Object.keys(getState().badges)).toHaveLength(2);
    });

    it('generates deterministic IDs', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'count', 1, target);
      const id = Object.keys(getState().badges)[0];
      expect(id).toBe('core:agents::explorer-tab:p1:agents');
    });

    it('generates deterministic IDs for app-plugin targets', () => {
      const target: BadgeTarget = { kind: 'app-plugin', pluginId: 'hub' };
      getState().setBadge('plugin:hub', 'count', 1, target);
      const id = Object.keys(getState().badges)[0];
      expect(id).toBe('plugin:hub::app-plugin:hub');
    });
  });

  describe('clearBadge', () => {
    it('removes a specific badge by ID', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'count', 3, target);
      const id = Object.keys(getState().badges)[0];
      getState().clearBadge(id);
      expect(Object.keys(getState().badges)).toHaveLength(0);
    });

    it('does nothing for non-existent IDs', () => {
      getState().clearBadge('nonexistent');
      expect(Object.keys(getState().badges)).toHaveLength(0);
    });
  });

  describe('clearBySource', () => {
    it('removes all badges from a given source', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p2', tabId: 'agents' });
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      getState().clearBySource('core:agents');
      expect(Object.keys(getState().badges)).toHaveLength(1);
      expect(Object.values(getState().badges)[0].source).toBe('plugin:hub');
    });
  });

  describe('clearByTarget', () => {
    it('removes all badges for a specific explorer-tab target', () => {
      const target: BadgeTarget = { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' };
      getState().setBadge('core:agents', 'count', 3, target);
      getState().setBadge('plugin:other', 'dot', 1, target);
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      getState().clearByTarget(target);
      expect(Object.keys(getState().badges)).toHaveLength(1);
      expect(Object.values(getState().badges)[0].source).toBe('plugin:hub');
    });

    it('removes all badges for a specific app-plugin target', () => {
      const target: BadgeTarget = { kind: 'app-plugin', pluginId: 'hub' };
      getState().setBadge('plugin:hub', 'count', 5, target);
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().clearByTarget(target);
      expect(Object.keys(getState().badges)).toHaveLength(1);
    });
  });

  describe('clearProjectBadges', () => {
    it('removes all explorer-tab badges for a specific project', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:issues', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'plugin:issues' });
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p2', tabId: 'agents' });
      getState().clearProjectBadges('p1');
      expect(Object.keys(getState().badges)).toHaveLength(1);
      expect(Object.values(getState().badges)[0].target).toEqual({ kind: 'explorer-tab', projectId: 'p2', tabId: 'agents' });
    });
  });

  describe('clearAll', () => {
    it('removes all badges', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      getState().clearAll();
      expect(Object.keys(getState().badges)).toHaveLength(0);
    });
  });

  describe('getTabBadge', () => {
    it('returns null when no badges exist for that tab', () => {
      expect(getState().getTabBadge('p1', 'agents')).toBeNull();
    });

    it('returns count badge for a single count badge', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 3 });
    });

    it('sums multiple count badges from different sources', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:other', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 5 });
    });

    it('returns dot when only dot badges exist', () => {
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'dot', value: 1 });
    });

    it('returns count (ignoring dots) when both count and dot badges exist', () => {
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:other', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 2 });
    });
  });

  describe('getProjectBadge', () => {
    it('returns null when no explorer-tab badges exist for the project', () => {
      expect(getState().getProjectBadge('p1')).toBeNull();
    });

    it('sums count badges across all tabs for a project', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:issues', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'plugin:issues' });
      expect(getState().getProjectBadge('p1')).toEqual({ type: 'count', value: 5 });
    });

    it('returns dot when only dot badges exist', () => {
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      expect(getState().getProjectBadge('p1')).toEqual({ type: 'dot', value: 1 });
    });

    it('does not include badges from other projects', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('core:agents', 'count', 5, { kind: 'explorer-tab', projectId: 'p2', tabId: 'agents' });
      expect(getState().getProjectBadge('p1')).toEqual({ type: 'count', value: 3 });
    });
  });

  describe('getAppPluginBadge', () => {
    it('returns null when no badge exists for the plugin', () => {
      expect(getState().getAppPluginBadge('hub')).toBeNull();
    });

    it('returns the badge for a specific app-plugin', () => {
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      expect(getState().getAppPluginBadge('hub')).toEqual({ type: 'count', value: 5 });
    });

    it('sums multiple sources for the same app-plugin', () => {
      getState().setBadge('plugin:hub', 'count', 3, { kind: 'app-plugin', pluginId: 'hub' });
      getState().setBadge('plugin:other', 'count', 2, { kind: 'app-plugin', pluginId: 'hub' });
      expect(getState().getAppPluginBadge('hub')).toEqual({ type: 'count', value: 5 });
    });
  });

  describe('getDockCount', () => {
    it('returns 0 when no badges exist', () => {
      expect(getState().getDockCount()).toBe(0);
    });

    it('sums count badges across projects and app-plugins', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:issues', 'count', 2, { kind: 'explorer-tab', projectId: 'p2', tabId: 'plugin:issues' });
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      expect(getState().getDockCount()).toBe(10);
    });

    it('dots contribute 0 to the dock count', () => {
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      expect(getState().getDockCount()).toBe(5);
    });
  });

  // ── Badge settings filtering tests ──────────────────────────────────

  describe('settings filtering', () => {
    describe('enabled = false (master kill switch)', () => {
      beforeEach(() => {
        useBadgeSettingsStore.setState({ enabled: false });
        getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
        getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      });

      it('getTabBadge returns null', () => {
        expect(getState().getTabBadge('p1', 'agents')).toBeNull();
      });

      it('getProjectBadge returns null', () => {
        expect(getState().getProjectBadge('p1')).toBeNull();
      });

      it('getAppPluginBadge returns null', () => {
        expect(getState().getAppPluginBadge('hub')).toBeNull();
      });

      it('getDockCount returns 0', () => {
        expect(getState().getDockCount()).toBe(0);
      });

      it('badges are still stored (toggle back on shows them)', () => {
        expect(Object.keys(getState().badges)).toHaveLength(2);
        useBadgeSettingsStore.setState({ enabled: true });
        expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 3 });
      });
    });

    describe('pluginBadges = false', () => {
      beforeEach(() => {
        useBadgeSettingsStore.setState({ pluginBadges: false });
        getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
        getState().setBadge('plugin:issues', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
        getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      });

      it('getTabBadge filters out plugin badges, keeps core', () => {
        expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 3 });
      });

      it('getProjectBadge filters out plugin badges', () => {
        expect(getState().getProjectBadge('p1')).toEqual({ type: 'count', value: 3 });
      });

      it('getAppPluginBadge returns null for plugin badges', () => {
        expect(getState().getAppPluginBadge('hub')).toBeNull();
      });

      it('getDockCount excludes plugin badge counts', () => {
        expect(getState().getDockCount()).toBe(3);
      });
    });

    describe('projectRailBadges = false', () => {
      beforeEach(() => {
        useBadgeSettingsStore.setState({ projectRailBadges: false });
        getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      });

      it('getProjectBadge returns null', () => {
        expect(getState().getProjectBadge('p1')).toBeNull();
      });

      it('getTabBadge still works', () => {
        expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 3 });
      });

      it('getDockCount still counts (dock counts regardless of rail visibility)', () => {
        expect(getState().getDockCount()).toBe(3);
      });
    });

    describe('project-level overrides', () => {
      it('uses project override when set', () => {
        useBadgeSettingsStore.setState({
          enabled: true,
          pluginBadges: true,
          projectOverrides: { p1: { pluginBadges: false } },
        });
        getState().setBadge('plugin:issues', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'issues' });
        getState().setBadge('plugin:issues', 'count', 4, { kind: 'explorer-tab', projectId: 'p2', tabId: 'issues' });
        // p1 has plugin badges disabled
        expect(getState().getTabBadge('p1', 'issues')).toBeNull();
        // p2 uses app defaults (plugin badges enabled)
        expect(getState().getTabBadge('p2', 'issues')).toEqual({ type: 'count', value: 4 });
      });

      it('project override can enable when app-level disables', () => {
        useBadgeSettingsStore.setState({
          enabled: false,
          projectOverrides: { p1: { enabled: true } },
        });
        getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
        expect(getState().getTabBadge('p1', 'agents')).toEqual({ type: 'count', value: 3 });
      });

      it('project override for projectRailBadges = false hides project badge', () => {
        useBadgeSettingsStore.setState({
          projectRailBadges: true,
          projectOverrides: { p1: { projectRailBadges: false } },
        });
        getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
        expect(getState().getProjectBadge('p1')).toBeNull();
      });
    });
  });

  describe('dock badge sync reacts to badge settings changes', () => {
    // initBadgeSideEffects subscribes to both useBadgeStore and
    // useBadgeSettingsStore so the dock badge updates when either changes.
    // These tests verify that useBadgeSettingsStore subscriptions fire and
    // getDockCount returns the correct value, mirroring the sync logic.
    let unsub: () => void;
    let dockCounts: number[];

    beforeEach(() => {
      reset();
      dockCounts = [];
      unsub = useBadgeSettingsStore.subscribe(() => {
        dockCounts.push(useBadgeStore.getState().getDockCount());
      });
    });

    afterEach(() => {
      unsub();
    });

    it('recalculates dock count when "enabled" is toggled off', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });

      useBadgeSettingsStore.setState({ enabled: false });
      expect(dockCounts).toContain(0);
    });

    it('recalculates dock count when "enabled" is toggled back on', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      useBadgeSettingsStore.setState({ enabled: false });

      useBadgeSettingsStore.setState({ enabled: true });
      expect(dockCounts[dockCounts.length - 1]).toBe(3);
    });

    it('recalculates dock count when pluginBadges is toggled off', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });

      useBadgeSettingsStore.setState({ pluginBadges: false });
      expect(dockCounts[dockCounts.length - 1]).toBe(3);
    });

    it('recalculates dock count when pluginBadges is toggled back on', () => {
      getState().setBadge('core:agents', 'count', 3, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:hub', 'count', 5, { kind: 'app-plugin', pluginId: 'hub' });
      useBadgeSettingsStore.setState({ pluginBadges: false });

      useBadgeSettingsStore.setState({ pluginBadges: true });
      expect(dockCounts[dockCounts.length - 1]).toBe(8);
    });
  });

  describe('initDockBadgeSync dock badge deduplication', () => {
    let setDockBadge: ReturnType<typeof vi.fn>;
    let origClubhouse: unknown;
    let unsubSync: () => void;

    beforeEach(() => {
      reset();
      setDockBadge = vi.fn().mockResolvedValue(undefined);
      origClubhouse = (globalThis as { window?: { clubhouse?: unknown } }).window?.clubhouse;
      Object.defineProperty(window, 'clubhouse', {
        value: { app: { setDockBadge } },
        writable: true,
        configurable: true,
      });
      unsubSync = initDockBadgeSync();
    });

    afterEach(() => {
      unsubSync();
      Object.defineProperty(window, 'clubhouse', {
        value: origClubhouse,
        writable: true,
        configurable: true,
      });
    });

    it('sends setDockBadge only once for repeated identical dock counts', () => {
      getState().setBadge('core:agents', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      // Repeated identical badge set
      getState().setBadge('core:agents', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      // Dot badges do not change dock count
      getState().setBadge('core:agents', 'dot', 1, { kind: 'explorer-tab', projectId: 'p2', tabId: 'agents' });
      // Clearing a non-existent badge does not change dock count
      getState().clearBadge('core:agents::explorer-tab:p3:agents');
      // Settings change that does not affect dock count
      useBadgeSettingsStore.setState({ projectRailBadges: false });

      expect(setDockBadge).toHaveBeenCalledTimes(1);
      expect(setDockBadge).toHaveBeenCalledWith(2);
    });

    it('sends setDockBadge again when the dock count changes', () => {
      getState().setBadge('core:agents', 'count', 2, { kind: 'explorer-tab', projectId: 'p1', tabId: 'agents' });
      getState().setBadge('plugin:hub', 'count', 3, { kind: 'app-plugin', pluginId: 'hub' });
      // No-op settings update while count stays 5
      useBadgeSettingsStore.setState({ projectRailBadges: false });
      // Toggling enabled off changes count from 5 to 0
      useBadgeSettingsStore.setState({ enabled: false });
      // Toggling pluginBadges while disabled keeps count at 0
      useBadgeSettingsStore.setState({ pluginBadges: false });
      // Toggling enabled back on changes count from 0 to 2 (pluginBadges is false)
      useBadgeSettingsStore.setState({ enabled: true });

      expect(setDockBadge.mock.calls).toEqual([[2], [5], [0], [2]]);
    });
  });
});
