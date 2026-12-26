import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SNAPSHOT_ICONS_MAX_BYTES } from '../../shared/icon-limits';
import type { DurableAgentConfig, Project } from '../../shared/types';
import type { IconImage } from './icon-images';

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  iconFilePath: vi.fn(),
  listDurable: vi.fn(),
  peekCachedDurableConfigs: vi.fn(),
  agentIconFilePath: vi.fn(),
  readLocalQuickProjects: vi.fn(),
  catalogOrchestration: vi.fn(),
  groupProjectList: vi.fn(),
  isThisMachine: vi.fn(),
  readDigest: vi.fn(),
  readIconImage: vi.fn(),
  logFailure: vi.fn(),
  appLog: vi.fn(),
  dispatcherRecord: vi.fn(),
  readPluginStorageKey: vi.fn(),
  hydrateProjectLinks: vi.fn(),
  cachedRepoKeys: vi.fn(),
  actionsReady: vi.fn(),
  listActions: vi.fn(),
  groupActionSummaries: vi.fn(),
}));

vi.mock('./project-store', () => ({
  list: mocks.listProjects,
  iconFilePath: mocks.iconFilePath,
}));
vi.mock('./agent-config', () => ({
  listDurable: mocks.listDurable,
  peekCachedDurableConfigs: mocks.peekCachedDurableConfigs,
  agentIconFilePath: mocks.agentIconFilePath,
}));
vi.mock('./annex-quick-agents', () => ({
  readLocalQuickProjects: mocks.readLocalQuickProjects,
}));
vi.mock('./annex-snapshot-fields', () => ({
  catalogOrchestration: mocks.catalogOrchestration,
}));
vi.mock('./group-project-registry', () => ({
  groupProjectRegistry: { list: mocks.groupProjectList },
}));
vi.mock('./group-project-host', () => ({
  groupProjectHost: {
    isThisMachine: mocks.isThisMachine,
    readDigest: mocks.readDigest,
  },
}));
vi.mock('./icon-images', () => ({
  ICON_TEMPORARILY_UNAVAILABLE: 'temporarily_unavailable',
  readIconImage: mocks.readIconImage,
}));
vi.mock('./log-failure', () => ({ logFailure: mocks.logFailure }));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));
vi.mock('./mobile-dispatcher', () => ({ dispatcherRecord: mocks.dispatcherRecord }));
vi.mock('./plugin-storage', () => ({ readKey: mocks.readPluginStorageKey }));
vi.mock('./project-links-store', () => ({ hydrateProjectLinks: mocks.hydrateProjectLinks }));
vi.mock('./project-repo-keys', () => ({ cachedRepoKeys: mocks.cachedRepoKeys }));
vi.mock('./actions', () => ({
  actionsReady: mocks.actionsReady,
  listActions: mocks.listActions,
}));
vi.mock('./actions/group-snapshot', () => ({
  groupActionSummaries: mocks.groupActionSummaries,
}));

import {
  loadedDurables,
  readCanvasState,
  readSnapshotSourcesData,
  resetIconBudgetWarning,
  visibleDurables,
} from './annex-snapshot-sources';

function makeProject(overrides: Partial<Project> = {}): Project {
  return { id: 'p1', name: 'Proj 1', path: '/proj/1', ...overrides };
}

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id: 'a1', name: 'Agent 1', color: 'blue', createdAt: '2026-01-01', ...overrides };
}

function makeIcon(dataUrl: string, version = 'v1'): IconImage {
  return { dataUrl, version, type: 'image/png', bytes: dataUrl.length, width: 64, height: 64 };
}

describe('annex-snapshot-sources', () => {
  beforeEach(() => {
    resetIconBudgetWarning();
    mocks.readLocalQuickProjects.mockReturnValue(undefined);
    mocks.listProjects.mockResolvedValue([]);
    mocks.hydrateProjectLinks.mockResolvedValue(undefined);
    mocks.listDurable.mockResolvedValue([]);
    mocks.catalogOrchestration.mockResolvedValue(new Map());
    mocks.dispatcherRecord.mockReturnValue(null);
    mocks.cachedRepoKeys.mockReturnValue({});
    mocks.readPluginStorageKey.mockResolvedValue(null);
    mocks.groupProjectList.mockResolvedValue([]);
    mocks.isThisMachine.mockReturnValue(true);
    mocks.readDigest.mockResolvedValue([]);
    mocks.actionsReady.mockReturnValue(false);
    mocks.listActions.mockReturnValue([]);
    mocks.groupActionSummaries.mockReturnValue([]);
    mocks.iconFilePath.mockImplementation(async (name: string) => `/icons/proj/${name}`);
    mocks.agentIconFilePath.mockImplementation(async (name: string) => `/icons/agent/${name}`);
    mocks.readIconImage.mockResolvedValue(null);
  });

  afterEach(() => {
    resetIconBudgetWarning();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('visibleDurables & loadedDurables', () => {
    it('filters out disposed agents and controller helpers', () => {
      const normal = makeAgent({ id: 'keep' });
      const disposed = makeAgent({ id: 'disposed', disposedAt: '2026-01-02' });
      const controller = makeAgent({ id: 'ctrl', controllerHelper: true });
      const both = makeAgent({ id: 'both', disposedAt: '2026-01-02', controllerHelper: true });

      expect(visibleDurables([normal, disposed, controller, both])).toEqual([normal]);
    });

    it('returns filtered cached agents only when cache state is loaded', () => {
      mocks.peekCachedDurableConfigs.mockReturnValueOnce({ state: 'unloaded' });
      expect(loadedDurables('/proj/1')).toBeUndefined();

      const keep = makeAgent({ id: 'a1' });
      const hidden = makeAgent({ id: 'a2', controllerHelper: true });
      mocks.peekCachedDurableConfigs.mockReturnValueOnce({ state: 'loaded', agents: [keep, hidden] });
      expect(loadedDurables('/proj/1')).toEqual([keep]);
    });
  });

  describe('readCanvasState', () => {
    it('reads project-local vs global scope with reuseUnchanged and falls back activeCanvasId cleanly', async () => {
      mocks.readPluginStorageKey.mockImplementation(async ({ key }: { key: string }) => {
        if (key === 'canvas-instances') return [{ id: 'c1' }, { id: 'c2' }];
        if (key === 'canvas-active-id') return 'c2';
        if (key === 'canvas-wires') return [{ id: 'w1' }];
        if (key === 'canvas-zone-wires') return [{ id: 'zw1' }];
        return undefined;
      });

      const projCanvas = await readCanvasState('/proj/1');
      expect(projCanvas).toEqual({
        canvases: [{ id: 'c1' }, { id: 'c2' }],
        activeCanvasId: 'c2',
        wireDefinitions: [{ id: 'w1' }],
        zoneWireDefinitions: [{ id: 'zw1' }],
      });
      expect(mocks.readPluginStorageKey).toHaveBeenCalledWith(
        { pluginId: 'canvas', key: 'canvas-instances', scope: 'project-local', projectPath: '/proj/1' },
        { reuseUnchanged: true },
      );

      // Global scope, missing activeId falls back to canvases[0].id, undefined wires default to []
      mocks.readPluginStorageKey.mockImplementation(async ({ key }: { key: string }) => {
        if (key === 'canvas-instances') return [{ id: 'first-id' }];
        return undefined;
      });
      const globalCanvas = await readCanvasState();
      expect(globalCanvas).toEqual({
        canvases: [{ id: 'first-id' }],
        activeCanvasId: 'first-id',
        wireDefinitions: [],
        zoneWireDefinitions: [],
      });
      expect(mocks.readPluginStorageKey).toHaveBeenCalledWith(
        { pluginId: 'canvas', key: 'canvas-instances', scope: 'global' },
        { reuseUnchanged: true },
      );

      // Fallback to '' when first canvas has no id
      mocks.readPluginStorageKey.mockImplementation(async ({ key }: { key: string }) => {
        if (key === 'canvas-instances') return [{}];
        return undefined;
      });
      expect((await readCanvasState())?.activeCanvasId).toBe('');
    });

    it('isolates wire read failures while still returning canvases without wire fields, and returns null on empty/invalid/throwing canvases', async () => {
      mocks.readPluginStorageKey.mockImplementation(async ({ key }: { key: string }) => {
        if (key === 'canvas-instances') return [{ id: 'c1' }];
        if (key === 'canvas-active-id') return 'c1';
        if (key === 'canvas-wires') throw new Error('corrupt wires');
        if (key === 'canvas-zone-wires') return 'not-an-array';
        return null;
      });
      const partial = await readCanvasState('/proj/1');
      expect(partial).toEqual({ canvases: [{ id: 'c1' }], activeCanvasId: 'c1' });
      expect(partial).not.toHaveProperty('wireDefinitions');
      expect(partial).not.toHaveProperty('zoneWireDefinitions');

      // Empty array, non-array, null, or thrown error -> null
      const invalidCanvasValues: unknown[] = [[], 'not-array', null];
      for (const bad of invalidCanvasValues) {
        mocks.readPluginStorageKey.mockResolvedValue(bad);
        expect(await readCanvasState('/proj/1')).toBeNull();
      }

      mocks.readPluginStorageKey.mockRejectedValue(new Error('storage offline'));
      expect(await readCanvasState('/proj/1')).toBeNull();
    });
  });

  describe('readSnapshotSourcesData', () => {
    it('samples localQuickProjects before projectStore.list, isolates hydrateProjectLinks errors, and wires all sources', async () => {
      const order: string[] = [];
      const p1 = makeProject({ id: 'p1', path: '/p1' });
      const a1 = makeAgent({ id: 'a1' });
      const disposed = makeAgent({ id: 'gone', disposedAt: '2026-01-02' });
      const policies = new Map([['a1', { mode: 'auto' }]]);
      const repoKeysChanged = vi.fn();
      const iconsUnknown = vi.fn();

      mocks.readLocalQuickProjects.mockImplementation(() => {
        order.push('localQuick');
        return Promise.resolve([p1]);
      });
      mocks.listProjects.mockImplementation(async () => {
        order.push('listProjects');
        return [p1];
      });
      const linkErr = new Error('links unavailable');
      mocks.hydrateProjectLinks.mockRejectedValueOnce(linkErr);
      mocks.listDurable.mockResolvedValue([a1, disposed]);
      mocks.catalogOrchestration.mockResolvedValue(policies);
      mocks.cachedRepoKeys.mockReturnValue({ p1: 'git:repo1' });
      mocks.readPluginStorageKey.mockImplementation(async ({ scope, key }: { scope: string; key: string }) => {
        if (key === 'canvas-instances') return [{ id: scope === 'global' ? 'app-c' : 'proj-c' }];
        return undefined;
      });

      const result = await readSnapshotSourcesData({ revision: 42, repoKeysChanged, iconsUnknown });

      expect(order).toEqual(['localQuick', 'listProjects']);
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:annex',
        'Project links could not be hydrated for a snapshot',
        linkErr,
      );
      expect(result.revision).toBe(42);
      expect(result.localQuickProjects).toEqual([p1]);
      expect(result.durablesByProject).toEqual({ p1: [a1] });
      expect(result.policiesByProject).toEqual({ p1: policies });
      expect(result.repoKeys).toEqual({ p1: 'git:repo1' });
      expect(mocks.cachedRepoKeys).toHaveBeenCalledWith([p1], expect.any(Number), repoKeysChanged);
      expect(result.canvasState.p1?.activeCanvasId).toBe('proj-c');
      expect(result.appCanvasState?.activeCanvasId).toBe('app-c');
      expect(iconsUnknown).toHaveBeenCalledWith(false);
      // No icons left out -> no budget warning logged
      expect(mocks.appLog).not.toHaveBeenCalled();
    });

    it('enforces icon priority order (dispatcher > projects > agents), skips iconless entries, fits non-empty small remainder, preserves refs, and dedupes warning', async () => {
      const sixtyPct = Math.floor(SNAPSHOT_ICONS_MAX_BYTES * 0.6);
      const thirtyFivePct = Math.floor(SNAPSHOT_ICONS_MAX_BYTES * 0.35);
      const pCompete = makeProject({ id: 'p1', path: '/p1', icon: 'p1.png' });
      const pSecond = makeProject({ id: 'p2', path: '/p2', icon: 'p2.png' });
      const pNoIcon = makeProject({ id: 'p3', path: '/p3' });
      const disp = makeAgent({ id: 'disp', icon: 'disp.png' });
      const aCompete = makeAgent({ id: 'aBig', icon: 'big.png' });
      const aSmall = makeAgent({ id: 'aSmall', icon: 'small.png' });
      const aMissingPath = makeAgent({ id: 'aNoPath', icon: 'missing.png' });
      const aNoIcon = makeAgent({ id: 'aNoIcon' });

      mocks.listProjects.mockResolvedValue([pCompete, pSecond, pNoIcon]);
      mocks.dispatcherRecord.mockReturnValue(disp);
      mocks.listDurable.mockImplementation(async (projPath: string) =>
        projPath === '/p1' ? [aCompete, aSmall, aMissingPath, aNoIcon] : [],
      );

      // disp (60%) + p1 (60%) > budget -> dispatcher beats p1!
      // p2 (35%) fits in remaining 40%, leaving 5% -> p2 beats aBig (35%)!
      // aSmall (exact remaining 5%, non-empty) fits exact SNAPSHOT_ICONS_MAX_BYTES boundary!
      const dispUrl = 'd'.repeat(sixtyPct);
      const projCompeteUrl = 'p'.repeat(sixtyPct);
      const projSecondUrl = 'q'.repeat(thirtyFivePct);
      const agentCompeteUrl = 'b'.repeat(thirtyFivePct);
      const smallUrl = 's'.repeat(SNAPSHOT_ICONS_MAX_BYTES - sixtyPct - thirtyFivePct);
      expect(smallUrl.length).toBeGreaterThan(0);

      mocks.agentIconFilePath.mockImplementation(async (icon: string) =>
        icon === 'missing.png' ? null : `/icons/agent/${icon}`,
      );
      mocks.readIconImage.mockImplementation(async (filePath: string) => {
        if (filePath.endsWith('disp.png')) return makeIcon(dispUrl, 'v-disp');
        if (filePath.endsWith('p1.png')) return makeIcon(projCompeteUrl, 'v-p1');
        if (filePath.endsWith('p2.png')) return makeIcon(projSecondUrl, 'v-p2');
        if (filePath.endsWith('big.png')) return makeIcon(agentCompeteUrl, 'v-big');
        if (filePath.endsWith('small.png')) return makeIcon(smallUrl, 'v-small');
        return null;
      });

      const iconsUnknown = vi.fn();
      const first = await readSnapshotSourcesData({ revision: 1, repoKeysChanged: vi.fn(), iconsUnknown });

      // Dispatcher beats competing p1; p2 beats competing aBig; non-empty aSmall fits remaining budget
      expect(Object.keys(first.iconSet.agentIcons)).toEqual(['disp', 'aSmall']);
      expect(first.iconSet.agentIcons.disp === dispUrl).toBe(true);
      expect(first.iconSet.agentIcons.aSmall === smallUrl).toBe(true);
      expect(Object.keys(first.iconSet.projectIcons)).toEqual(['p2']);
      expect(first.iconSet.projectIcons.p2 === projSecondUrl).toBe(true);
      // Unlimited iconRefs keeps every readable icon regardless of inline budget
      expect(first.iconSet.iconRefs?.agents).toHaveProperty('disp');
      expect(first.iconSet.iconRefs?.agents).toHaveProperty('aBig');
      expect(first.iconSet.iconRefs?.agents).toHaveProperty('aSmall');
      expect(first.iconSet.iconRefs?.agents).not.toHaveProperty('aNoPath');
      expect(first.iconSet.iconRefs?.projects).toHaveProperty('p1');
      expect(first.iconSet.iconRefs?.projects).toHaveProperty('p2');
      expect(first.iconSet.stats).toEqual({
        iconCount: 3,
        iconBytes: dispUrl.length + projSecondUrl.length + smallUrl.length,
        iconsLeftOut: 2,
      });
      expect(mocks.iconFilePath).toHaveBeenCalledTimes(2);
      expect(mocks.iconFilePath).toHaveBeenCalledWith('p1.png');
      expect(mocks.iconFilePath).toHaveBeenCalledWith('p2.png');
      expect(mocks.iconFilePath).not.toHaveBeenCalledWith(undefined);
      expect(mocks.agentIconFilePath).not.toHaveBeenCalledWith(undefined);
      expect(first.canvasState).toEqual({});
      expect(mocks.appLog).toHaveBeenCalledTimes(1);
      expect(iconsUnknown).toHaveBeenCalledWith(false);

      // Identical budget overflow does not log twice
      await readSnapshotSourcesData({ revision: 2, repoKeysChanged: vi.fn(), iconsUnknown });
      expect(mocks.appLog).toHaveBeenCalledTimes(1);

      // Reset allows warning to log again
      resetIconBudgetWarning();
      await readSnapshotSourcesData({ revision: 3, repoKeysChanged: vi.fn(), iconsUnknown });
      expect(mocks.appLog).toHaveBeenCalledTimes(2);
    });

    it('omits iconRefs and signals iconsUnknown(true) when any icon is temporarily unavailable', async () => {
      const p1 = makeProject({ id: 'p1', path: '/p1', icon: 'p1.png' });
      mocks.listProjects.mockResolvedValue([p1]);
      mocks.readIconImage.mockResolvedValue('temporarily_unavailable');

      const iconsUnknown = vi.fn();
      const res = await readSnapshotSourcesData({ revision: 1, repoKeysChanged: vi.fn(), iconsUnknown });

      expect(iconsUnknown).toHaveBeenCalledWith(true);
      expect(res.iconSet).not.toHaveProperty('iconRefs');
      expect(res.iconSet.projectIcons).toEqual({});
      expect(res.iconSet.stats).toEqual({ iconCount: 0, iconBytes: 0, iconsLeftOut: 0 });
    });

    it('collects network group project actions only for host-owned network groups when actionsReady, and isolates digest failures', async () => {
      const localGroup = { id: 'g-local', name: 'Local', scope: { reach: 'local' }, host: 'this' };
      const remoteNetGroup = { id: 'g-remote', name: 'Remote', scope: { reach: 'network' }, host: 'other' };
      const hostNetGroup = { id: 'g-host', name: 'HostNet', scope: { reach: 'network' }, host: 'this' };

      mocks.groupProjectList.mockResolvedValue([localGroup, remoteNetGroup, hostNetGroup]);
      mocks.isThisMachine.mockImplementation((host: string) => host === 'this');
      mocks.actionsReady.mockReturnValue(true);
      mocks.listActions.mockReturnValue([{ id: 'act-1' }]);
      mocks.groupActionSummaries.mockReturnValue([{ id: 'act-1', groupProjectId: 'g-host' }]);
      mocks.readDigest.mockImplementation(async (id: string) => {
        if (id === 'g-remote') throw new Error('digest unavailable');
        return [{ id: `msg-${id}` }];
      });

      const res = await readSnapshotSourcesData({ revision: 5, repoKeysChanged: vi.fn(), iconsUnknown: vi.fn() });

      expect(mocks.groupActionSummaries).toHaveBeenCalledWith(
        [hostNetGroup],
        [{ id: 'act-1' }],
        expect.any(Function),
      );
      expect(res.groupProjectActions).toEqual([{ id: 'act-1', groupProjectId: 'g-host' }]);
      expect(res.bulletinDigests).toEqual({
        'g-local': [{ id: 'msg-g-local' }],
        'g-host': [{ id: 'msg-g-host' }],
      });
      expect(res.bulletinDigests).not.toHaveProperty('g-remote');

      // When actionsReady is false, groupProjectActions stays empty
      mocks.actionsReady.mockReturnValue(false);
      mocks.groupActionSummaries.mockClear();
      const notReady = await readSnapshotSourcesData({ revision: 6, repoKeysChanged: vi.fn(), iconsUnknown: vi.fn() });
      expect(notReady.groupProjectActions).toEqual([]);
      expect(mocks.groupActionSummaries).not.toHaveBeenCalled();

      // When no host-owned network groups exist, actions service is never queried even if actionsReady is true
      mocks.groupProjectList.mockResolvedValue([localGroup, remoteNetGroup]);
      mocks.actionsReady.mockReturnValue(true);
      mocks.actionsReady.mockClear();
      const noNetGroups = await readSnapshotSourcesData({ revision: 7, repoKeysChanged: vi.fn(), iconsUnknown: vi.fn() });
      expect(noNetGroups.groupProjectActions).toEqual([]);
      expect(mocks.actionsReady).not.toHaveBeenCalled();
      expect(mocks.groupActionSummaries).not.toHaveBeenCalled();
    });
  });
});
