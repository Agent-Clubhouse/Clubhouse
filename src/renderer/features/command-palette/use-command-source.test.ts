import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { CommandItem } from './command-registry';
import type { PluginRegistryEntry } from '../../../shared/plugin-types';
import { useChromeFlagStore } from '../../chrome/chromeFlag';

// Mock stores before importing hook
const mockSetActiveProject = vi.fn();
const mockSetActiveAgent = vi.fn();
const mockSetExplorerTab = vi.fn();
const mockToggleSettings = vi.fn();
const mockSetSettingsSubPage = vi.fn();
const mockSetSettingsContext = vi.fn();
const mockToggleHelp = vi.fn();
const mockOpenAbout = vi.fn();
const mockToggleExplorerCollapse = vi.fn();
const mockToggleAccessoryCollapse = vi.fn();
const mockSaveAnnexSettings = vi.fn();
const mockOpenQuickAgentDialog = vi.fn();
const mockPickAndAddProject = vi.fn();
const mockOpenProjectSettings = vi.fn();

const projectStoreState = {
  projects: [
    { id: 'p1', name: 'TestProject', path: '/test', displayName: 'Test' },
    { id: 'p2', name: 'OtherProject', path: '/other', displayName: 'Other' },
  ],
  setActiveProject: mockSetActiveProject,
  activeProjectId: 'p1' as string | null,
  projectIcons: {} as Record<string, string>,
};

vi.mock('../../stores/projectStore', () => ({
  useProjectStore: Object.assign(
    <T,>(selector: (state: typeof projectStoreState) => T) => selector(projectStoreState),
    { getState: () => ({ pickAndAddProject: mockPickAndAddProject }) },
  ),
}));

const agentStoreState = {
  agents: { a1: { id: 'a1', projectId: 'p1', kind: 'durable', name: 'TestAgent', status: 'sleeping' } },
  agentDetailedStatus: {},
  setActiveAgent: mockSetActiveAgent,
};
vi.mock('../../stores/agentStore', () => ({
  useAgentStore: <T,>(selector: (state: typeof agentStoreState) => T) => selector(agentStoreState),
}));

const uiStoreState = {
  explorerTab: 'agents' as string,
  setExplorerTab: mockSetExplorerTab,
  toggleSettings: mockToggleSettings,
  setSettingsSubPage: mockSetSettingsSubPage,
  setSettingsContext: mockSetSettingsContext,
  toggleHelp: mockToggleHelp,
  openAbout: mockOpenAbout,
  openQuickAgentDialog: mockOpenQuickAgentDialog,
  openProjectSettings: mockOpenProjectSettings,
};

vi.mock('../../panels/AccessoryPanel', () => ({
  useSettingsCategories: () => ({
    app: [
      { label: 'About', page: 'about' },
      { label: 'Helpers', page: 'helpers', group: 'managed' },
      { label: 'Display & UI', page: 'display' },
      { label: 'Updates', page: 'updates' },
    ],
    project: [{ label: 'Project Settings', page: 'project' }, { label: 'Plugins', page: 'plugins' }],
  }),
}));

vi.mock('../../stores/uiStore', () => ({
  useUIStore: Object.assign(
    <T,>(selector: (state: typeof uiStoreState) => T) => selector(uiStoreState),
    { getState: () => uiStoreState },
  ),
}));

const panelStoreState = {
  toggleExplorerCollapse: mockToggleExplorerCollapse,
  toggleAccessoryCollapse: mockToggleAccessoryCollapse,
};
vi.mock('../../stores/panelStore', () => ({
  usePanelStore: <T,>(selector: (state: typeof panelStoreState) => T) => selector(panelStoreState),
}));

const pluginStoreState = {
  plugins: {} as Record<string, PluginRegistryEntry>,
  projectEnabled: {} as Record<string, string[]>,
  appEnabled: ['canvas'] as string[],
};

vi.mock('../../plugins/plugin-store', () => ({
  usePluginStore: <T,>(selector: (state: typeof pluginStoreState) => T) => selector(pluginStoreState),
}));

vi.mock('../../stores/keyboardShortcutsStore', () => ({
  useKeyboardShortcutsStore: <T,>(selector: (state: { shortcuts: Record<string, { currentBinding: string }> }) => T) => selector({ shortcuts: {} }),
  formatBinding: (b: string) => b,
}));

const annexState = {
  settings: { enableServer: false, enableClient: false, deviceName: '' },
  status: { advertising: false, port: 0, pin: '', connectedCount: 0 },
  saveSettings: mockSaveAnnexSettings,
};

vi.mock('../../stores/annexStore', () => ({
  useAnnexStore: Object.assign(
    <T,>(selector: (state: typeof annexState) => T) => selector(annexState),
    { getState: () => annexState },
  ),
}));

vi.mock('zustand', async () => {
  const actual = await vi.importActual<typeof import('zustand')>('zustand');
  return {
    ...actual,
    useStore: <S, T>(store: { getState(): S }, selector: (state: S) => T) => selector(store.getState()),
  };
});

const mockSetProjectActiveCanvas = vi.fn();
const mockSetAppActiveCanvas = vi.fn();

const projectCanvasState = {
  canvases: [{ id: 'pc1', name: 'ProjectCanvas1' }],
  activeCanvasId: 'pc1',
  setActiveCanvas: mockSetProjectActiveCanvas,
};

const appCanvasState = {
  canvases: [{ id: 'ac1', name: 'AppCanvas1' }],
  activeCanvasId: 'ac1',
  setActiveCanvas: mockSetAppActiveCanvas,
};

const mockProjectCanvasStore = Object.assign(
  <T,>(selector: (state: typeof projectCanvasState) => T) => selector(projectCanvasState),
  { getState: () => projectCanvasState, subscribe: () => () => {}, destroy: () => {} },
);

vi.mock('../../plugins/builtin/canvas/main', () => ({
  getProjectCanvasStore: () => mockProjectCanvasStore,
  getKnownProjectIds: () => [] as string[],
  useAppCanvasStore: Object.assign(
    <T,>(selector: (state: typeof appCanvasState) => T) => selector(appCanvasState),
    { getState: () => appCanvasState },
  ),
}));

vi.mock('../../plugins/plugin-hotkeys', () => ({
  pluginHotkeyRegistry: { getAll: () => [] },
}));

vi.mock('../../plugins/plugin-commands', () => ({
  pluginCommandRegistry: { execute: vi.fn() },
}));

// Mock window.clubhouse.plugin and app for cross-project canvas storage + preview eligibility
const mockStorageRead = vi.fn<(request: Parameters<typeof window.clubhouse.plugin.storageRead>[0]) => Promise<unknown>>();
const mockStorageWrite = vi.fn();
const mockIsPreviewEligible = vi.fn().mockResolvedValue(true);
const mockGetExperimentalSettings = vi.fn().mockResolvedValue({} as Record<string, boolean>);
// Installed per test: the renderer setup replaces the bridge before each one.
beforeEach(() => {
  window.clubhouse.plugin.storageRead = mockStorageRead;
  window.clubhouse.plugin.storageWrite = mockStorageWrite;
  window.clubhouse.app.isPreviewEligible = mockIsPreviewEligible;
  window.clubhouse.app.getExperimentalSettings = mockGetExperimentalSettings;
  useChromeFlagStore.setState({ enabled: false });
});

import { useCommandSource } from './use-command-source';

function findItem(items: CommandItem[], id: string): CommandItem {
  return items.find((i) => i.id === id)!;
}

// Async act lets the mount effect's canvas load finish before the test reads the list.
async function renderInAct() {
  const rendered = renderHook(() => useCommandSource());
  await act(async () => {});
  return rendered;
}

describe('useCommandSource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uiStoreState.explorerTab = 'agents';
    annexState.settings = { enableServer: false, enableClient: false, deviceName: '' };
    annexState.status = { advertising: false, port: 0, pin: '', connectedCount: 0 };
    pluginStoreState.appEnabled = ['canvas'];
    projectStoreState.activeProjectId = 'p1';
    projectCanvasState.canvases = [{ id: 'pc1', name: 'ProjectCanvas1' }];
    projectCanvasState.activeCanvasId = 'pc1';
    // Default: no canvases in other projects
    mockStorageRead.mockResolvedValue(null);
    mockStorageWrite.mockResolvedValue(undefined);
    // Default: preview-eligible (restored after clearAllMocks)
    mockIsPreviewEligible.mockResolvedValue(true);
    // Default: experimental flags off (restored after clearAllMocks)
    mockGetExperimentalSettings.mockResolvedValue({});
  });

  it('lists annex commands when not preview-eligible, since Annex is stable (#2811)', async () => {
    mockIsPreviewEligible.mockResolvedValue(false);
    const { result } = await renderInAct();
    expect(findItem(result.current, 'action:toggle-annex-network')).toBeDefined();
    expect(findItem(result.current, 'action:toggle-annex-server')).toBeUndefined();
    expect(findItem(result.current, 'action:toggle-annex-client')).toBeUndefined();
    expect(findItem(result.current, 'action:annex-show-pin')).toBeDefined();
  });

  it('offers one Annex Network command, worded like the Settings toggle (#2766)', async () => {
    annexState.settings = { enableServer: false, enableClient: false, deviceName: '' };
    const { result } = await renderInAct();
    const item = findItem(result.current, 'action:toggle-annex-network');
    expect(item).toBeDefined();
    expect(item.label).toBe('Turn Annex Network on');
    expect(item.category).toBe('Commands');
  });

  it('says off when either half is on, as Settings does', async () => {
    annexState.settings = { enableServer: true, enableClient: false, deviceName: 'Mac' };
    const { result } = await renderInAct();
    expect(findItem(result.current, 'action:toggle-annex-network').label).toBe('Turn Annex Network off');
  });

  it('turning it on sets the server and the client and joins the network', async () => {
    annexState.settings = { enableServer: false, enableClient: false, deviceName: '' };
    const { result } = await renderInAct();
    findItem(result.current, 'action:toggle-annex-network').execute();
    expect(mockSaveAnnexSettings).toHaveBeenCalledWith({ enableServer: true, enableClient: true, networkEnabled: true, deviceName: '' });
  });

  it('turning it off clears both halves, even when only one was on', async () => {
    annexState.settings = { enableServer: false, enableClient: true, deviceName: 'Mac' };
    const { result } = await renderInAct();
    findItem(result.current, 'action:toggle-annex-network').execute();
    expect(mockSaveAnnexSettings).toHaveBeenCalledWith({ enableServer: false, enableClient: false, deviceName: 'Mac' });
  });

  it('includes the show one-time code action', async () => {
    const { result } = await renderInAct();
    const item = findItem(result.current, 'action:annex-show-pin');
    expect(item).toBeDefined();
    expect(item.label).toBe('Show one-time code');
    expect(item.category).toBe('Commands');
  });

  it('show annex PIN includes PIN in detail when enabled', async () => {
    annexState.settings = { enableServer: true, enableClient: false, deviceName: '' };
    annexState.status = { advertising: true, port: 5353, pin: '1234', connectedCount: 0 };
    const { result } = await renderInAct();
    const item = findItem(result.current, 'action:annex-show-pin');
    expect(item.detail).toBe('One-time code: 1234');
  });

  it('show annex PIN has no detail when annex is disabled', async () => {
    annexState.settings = { enableServer: false, enableClient: false, deviceName: '' };
    const { result } = await renderInAct();
    const item = findItem(result.current, 'action:annex-show-pin');
    expect(item.detail).toBeUndefined();
  });

  it('show annex PIN navigates to annex settings', async () => {
    const { result } = await renderInAct();
    const item = findItem(result.current, 'action:annex-show-pin');
    item.execute();
    expect(mockToggleSettings).toHaveBeenCalled();
    expect(mockSetSettingsContext).toHaveBeenCalledWith('app');
    expect(mockSetSettingsSubPage).toHaveBeenCalledWith('annex');
  });

  it('includes agent config action', () => {
    const { result } = renderHook(() => useCommandSource());
    const item = findItem(result.current, 'action:agent-config');
    expect(item).toBeDefined();
    expect(item.label).toBe('Agent config');
    expect(item.category).toBe('Commands');
    expect(item.keywords).toContain('orchestrator');
    // Clubhouse Mode isn't offered there (#2901).
    expect(item.keywords).not.toContain('clubhouse');
  });

  it('agent config navigates to orchestrators settings', () => {
    const { result } = renderHook(() => useCommandSource());
    const item = findItem(result.current, 'action:agent-config');
    item.execute();
    expect(mockToggleSettings).toHaveBeenCalled();
    expect(mockSetSettingsContext).toHaveBeenCalledWith('app');
    expect(mockSetSettingsSubPage).toHaveBeenCalledWith('orchestrators');
  });

  it('agent config does not toggle settings when already in settings view', () => {
    uiStoreState.explorerTab = 'settings';
    const { result } = renderHook(() => useCommandSource());
    const item = findItem(result.current, 'action:agent-config');
    item.execute();
    expect(mockToggleSettings).not.toHaveBeenCalled();
    expect(mockSetSettingsSubPage).toHaveBeenCalledWith('orchestrators');
  });

  // ── Canvas resolution tests ──────────────────────────

  it('all canvas items have the canvas icon and Canvases category', () => {
    const { result } = renderHook(() => useCommandSource());
    const spaceItems = result.current.filter((i) => i.category === 'Canvases');
    expect(spaceItems.length).toBeGreaterThan(0);
    for (const item of spaceItems) {
      expect(item.icon).toBe('canvas');
    }
  });

  it('skips active project when loading cross-project canvases', async () => {
    mockStorageRead.mockImplementation(async (req) => {
      if (req.projectPath === '/other' && req.key === 'canvas-instances') {
        return [{ id: 'oc1', name: 'OtherCanvas1' }];
      }
      return null;
    });

    const { result } = renderHook(() => useCommandSource());

    await waitFor(() => {
      expect(findItem(result.current, 'canvas:project:p2:oc1')).toBeDefined();
    });

    // Should NOT have read storage for the active project
    const activeCalls = mockStorageRead.mock.calls.filter(
      (c) => c[0].projectPath === '/test',
    );
    expect(activeCalls).toHaveLength(0);
  });

  it('handles storage read errors gracefully for individual projects', async () => {
    const savedProjects = projectStoreState.projects;
    projectStoreState.projects = [
      ...savedProjects,
      { id: 'p3', name: 'ThirdProject', path: '/third', displayName: 'Third' },
    ];
    try {
      mockStorageRead.mockImplementation(async (req) => {
        if (req.projectPath === '/other') throw new Error('read failed');
        if (req.projectPath === '/third' && req.key === 'canvas-instances') {
          return [{ id: 'tc1', name: 'ThirdCanvas1' }];
        }
        return null;
      });

      const { result } = renderHook(() => useCommandSource());

      // The rejected read does not stop the next project's canvases loading
      await waitFor(() => {
        expect(findItem(result.current, 'canvas:project:p3:tc1')).toBeDefined();
      });
      expect(mockStorageRead).toHaveBeenCalledWith(expect.objectContaining({ projectPath: '/other' }));

      // Active project canvases should still be present
      expect(findItem(result.current, 'canvas:project:pc1')).toBeDefined();
    } finally {
      projectStoreState.projects = savedProjects;
    }
  });

  // ── Canvas resolution tests ─────────────────────────────────────────

  it('includes project canvases and app canvases as Canvases items', () => {
    const { result } = renderHook(() => useCommandSource());
    const projectCanvas = findItem(result.current, 'canvas:project:pc1');
    const appCanvas = findItem(result.current, 'canvas:app:ac1');
    expect(projectCanvas).toBeDefined();
    expect(projectCanvas.label).toBe('ProjectCanvas1');
    expect(projectCanvas.category).toBe('Canvases');
    expect(projectCanvas.icon).toBe('canvas');
    expect(appCanvas).toBeDefined();
    expect(appCanvas.label).toBe('AppCanvas1');
    expect(appCanvas.category).toBe('Canvases');
  });

  it('marks the open project canvas in its detail', () => {
    const { result } = renderHook(() => useCommandSource());
    const projectCanvas = findItem(result.current, 'canvas:project:pc1');
    expect(projectCanvas.detail).toBe('Test, open');
  });

  it('labels app canvases App canvas, never Home', () => {
    const { result } = renderHook(() => useCommandSource());
    const appCanvas = findItem(result.current, 'canvas:app:ac1');
    expect(appCanvas.detail).toBe('App canvas');
  });

  it('project canvas execution switches to project, navigates to canvas tab, and activates canvas', () => {
    const { result } = renderHook(() => useCommandSource());
    const projectCanvas = findItem(result.current, 'canvas:project:pc1');
    projectCanvas.execute();
    expect(mockSetActiveProject).toHaveBeenCalledWith('p1');
    expect(mockSetExplorerTab).toHaveBeenCalledWith('plugin:canvas', 'p1', { canvasNavigation: true });
    expect(mockSetProjectActiveCanvas).toHaveBeenCalledWith('pc1');
  });

  it('app canvas execution switches to home, navigates to canvas tab, and activates canvas', () => {
    const { result } = renderHook(() => useCommandSource());
    const appCanvas = findItem(result.current, 'canvas:app:ac1');
    appCanvas.execute();
    expect(mockSetActiveProject).toHaveBeenCalledWith(null);
    expect(mockSetExplorerTab).toHaveBeenCalledWith('plugin:canvas', undefined, { canvasNavigation: true });
    expect(mockSetAppActiveCanvas).toHaveBeenCalledWith('ac1');
  });

  it('loads canvases from non-active projects via storage', async () => {
    mockStorageRead.mockImplementation(async (req) => {
      if (req.projectPath === '/other' && req.key === 'canvas-instances') {
        return [{ id: 'oc1', name: 'OtherCanvas1' }];
      }
      return null;
    });

    const { result } = renderHook(() => useCommandSource());

    await waitFor(() => {
      const oc1 = findItem(result.current, 'canvas:project:p2:oc1');
      expect(oc1).toBeDefined();
    });

    const oc1 = findItem(result.current, 'canvas:project:p2:oc1');
    expect(oc1.label).toBe('OtherCanvas1');
    expect(oc1.detail).toBe('Other');
    expect(oc1.category).toBe('Canvases');
    expect(oc1.icon).toBe('canvas');
  });

  it('asks for every other project\'s canvases at once, in project order', async () => {
    const originalProjects = projectStoreState.projects;
    projectStoreState.projects = [...originalProjects, { id: 'p3', name: 'Third', path: '/third', displayName: 'Third' }];
    const replies = new Map<string, (canvases: unknown) => void>();
    mockStorageRead.mockImplementation((req) => new Promise((resolve) => { replies.set(req.projectPath!, resolve); }));
    try {
      const { result } = await renderInAct();
      expect([...replies.keys()]).toEqual(['/other', '/third']);

      await act(async () => {
        replies.get('/third')!([{ id: 'tc1', name: 'ThirdCanvas' }]);
        replies.get('/other')!([{ id: 'oc1', name: 'OtherCanvas1' }]);
      });

      const ids = result.current.map((item) => item.id).filter((id) => /^canvas:project:p[23]:/.test(id));
      expect(ids).toEqual(['canvas:project:p2:oc1', 'canvas:project:p3:tc1']);
    } finally {
      projectStoreState.projects = originalProjects;
    }
  });

  it('opens with the canvases it read last time while it reads them again', async () => {
    mockStorageRead.mockImplementation(async (req) => (req.projectPath === '/other' && req.key === 'canvas-instances'
      ? [{ id: 'oc1', name: 'OtherCanvas1' }] : null));
    const first = await renderInAct();
    first.unmount();

    mockStorageRead.mockImplementation(() => new Promise(() => {}));
    const { result } = await renderInAct();
    expect(result.current.map((item) => item.id)).toContain('canvas:project:p2:oc1');

    // A canvas removed since then goes once the new read is in.
    mockStorageRead.mockImplementation(async () => []);
    const again = await renderInAct();
    expect(again.result.current.map((item) => item.id)).not.toContain('canvas:project:p2:oc1');
  });

  it('cross-project canvas execution pre-writes active canvas to storage then switches', async () => {
    mockStorageRead.mockImplementation(async (req) => {
      if (req.projectPath === '/other' && req.key === 'canvas-instances') {
        return [{ id: 'oc1', name: 'OtherCanvas1' }];
      }
      return null;
    });

    const { result } = renderHook(() => useCommandSource());

    await waitFor(() => {
      expect(findItem(result.current, 'canvas:project:p2:oc1')).toBeDefined();
    });

    const oc1 = findItem(result.current, 'canvas:project:p2:oc1');
    await act(async () => {
      await oc1.execute();
    });

    expect(mockStorageWrite).toHaveBeenCalledWith({
      pluginId: 'canvas',
      scope: 'project-local',
      key: 'canvas-active-id',
      value: 'oc1',
      projectPath: '/other',
    });
    expect(mockSetActiveProject).toHaveBeenCalledWith('p2');
    expect(mockSetExplorerTab).toHaveBeenCalledWith('plugin:canvas', 'p2', { canvasNavigation: true });
  });

  it('never lists Hub items, and canvas items sit in the Canvases group', () => {
    const { result } = renderHook(() => useCommandSource());
    expect(result.current.filter((i) => i.id.startsWith('hub:'))).toHaveLength(0);
    const canvasItems = result.current.filter((i) => i.id.startsWith('canvas:'));
    expect(canvasItems.length).toBeGreaterThan(0);
    for (const canvas of canvasItems) {
      expect(canvas.category).toBe('Canvases');
      expect(canvas.detail ?? '').not.toMatch(/Canvas ·|Home/);
    }
  });

  // ── Settings: every page from useSettingsCategories ─────────

  it('lists Open settings with the settings shortcut, and every app page', () => {
    const { result } = renderHook(() => useCommandSource());
    const open = findItem(result.current, 'settings:open');
    expect(open.label).toBe('Open settings');
    expect(open.category).toBe('Settings');
    expect(findItem(result.current, 'settings:display').shortcut).toBeUndefined();
    for (const page of ['about', 'display', 'updates']) {
      expect(findItem(result.current, `settings:${page}`).detail).toBe('App');
    }
    const helpers = findItem(result.current, 'settings:helpers');
    expect(helpers.detail).toBe('Managed agents');
    expect(helpers.keywords).toContain('orchestration');
  });

  it("lists each project's settings pages, for searching only", () => {
    const { result } = renderHook(() => useCommandSource());
    const item = findItem(result.current, 'settings:p2:plugins');
    expect(item.detail).toBe('Other');
    expect(item.searchOnly).toBe(true);
    item.execute();
    expect(mockOpenProjectSettings).toHaveBeenCalledWith('p2');
    expect(mockSetSettingsSubPage).toHaveBeenCalledWith('plugins');
  });

  it('Open settings only opens, never closes, settings', () => {
    uiStoreState.explorerTab = 'settings';
    const { result } = renderHook(() => useCommandSource());
    findItem(result.current, 'settings:open').execute();
    expect(mockToggleSettings).not.toHaveBeenCalled();
  });

  it('agents carry the sidebar status word in their detail', () => {
    const { result } = renderHook(() => useCommandSource());
    const agent = findItem(result.current, 'agent:a1');
    expect(agent.dot).toBe('sleeping');
    expect(agent.detail).toBe('Test · Sleeping');
  });

  // ── Canvas gating: items hidden when canvas plugin disabled ─────────

  it('hides all canvas items when canvas plugin is not in appEnabled', () => {
    const saved = pluginStoreState.appEnabled;
    pluginStoreState.appEnabled = [];
    try {
      const { result } = renderHook(() => useCommandSource());
      const canvasItems = result.current.filter((i) => i.id.startsWith('canvas:'));
      expect(canvasItems).toHaveLength(0);
    } finally {
      pluginStoreState.appEnabled = saved;
    }
  });

  // ── The Assistant was removed: no palette entry, even with a stale flag ──

  it('never lists nav:assistant, even with a stale experimental.assistant flag', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ assistant: true });
    const { result } = await renderInAct();
    expect(findItem(result.current, 'nav:assistant')).toBeUndefined();
  });

  it('shows nav:help', async () => {
    const { result } = await renderInAct();
    expect(findItem(result.current, 'nav:help')).toBeDefined();
  });
});
