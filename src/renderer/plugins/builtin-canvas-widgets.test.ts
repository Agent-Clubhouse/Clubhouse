/**
 * Built-in Canvas Widget Registration Tests
 *
 * These tests ensure that all built-in plugins which declare canvas widgets
 * are always discoverable and registered — preventing regressions where
 * widgets (terminal, file viewer, git status, etc.) silently disappear from
 * the canvas context menu or render as "not available".
 *
 * Root cause this guards against: project-scoped plugins (terminal, files,
 * git) only activate during handleProjectSwitch(), which runs asynchronously
 * after render. Without pre-registration, their widgets are invisible to the
 * canvas until that async activation completes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import {
  registerCanvasWidgetType,
  getRegisteredWidgetTypes,
  getRegisteredWidgetType,
  onRegistryChange,
  preRegisterFromManifest,
  isWidgetPending,
  _resetRegistryForTesting,
} from './canvas-widget-registry';
import { getBuiltinPlugins, CANVAS_SUB_PLUGIN_IDS } from './builtin';
import { getBuiltinProjectPluginIds, activatePlugin } from './plugin-loader';
import { CanvasViewComponent } from './builtin/canvas/CanvasView';
import { CanvasContextMenu } from './builtin/canvas/CanvasContextMenu';
import type { PluginCanvasView } from './builtin/canvas/canvas-types';
import { PluginListSettings } from '../features/settings/PluginListSettings';
import { usePluginStore } from './plugin-store';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { createMockContext, createMockAPI } from './testing';
import type {
  PluginCanvasWidgetDeclaration,
  CanvasWidgetDescriptor,
  PluginAPI,
  PluginRegistryEntry,
} from '../../shared/plugin-types';
import React from 'react';

// Keep the real loader (getBuiltinProjectPluginIds below) but stub activation,
// so the cascade-enable test observes which plugins the settings UI activates.
vi.mock('./plugin-loader', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./plugin-loader')>()),
  activatePlugin: vi.fn(async () => {}),
}));

// ── Helpers ─────────────────────────────────────────────────────────────

function makeDeclaration(id: string, label = 'Test Widget'): PluginCanvasWidgetDeclaration {
  return { id, label, icon: '<svg/>' };
}

function makeDescriptor(id: string): CanvasWidgetDescriptor {
  return {
    id,
    component: (() => React.createElement('div')) as any,
  };
}

// ── Built-in plugin manifest canvas widget declarations ─────────────────

describe('built-in plugin canvas widget declarations', () => {
  /**
   * Snapshot of the expected canvas widget declarations for each built-in
   * plugin. If a plugin's canvasWidgets are accidentally removed or renamed,
   * this test will fail — catching the regression before it ships.
   */
  const EXPECTED_CANVAS_WIDGETS: Record<string, string[]> = {
    terminal: ['shell'],
    files: ['file-viewer'],
    git: ['git-status'],
    browser: ['webview'],
    'group-project': ['group-project'],
    'sticky-note': ['note'],
  };

  // Include all experimental plugins for comprehensive widget testing
  const allPlugins = getBuiltinPlugins({});

  for (const [pluginId, expectedWidgetIds] of Object.entries(EXPECTED_CANVAS_WIDGETS)) {
    describe(`${pluginId} plugin`, () => {
      const plugin = allPlugins.find((p) => p.manifest.id === pluginId);

      it('exists in the built-in plugin list', () => {
        expect(plugin).toBeDefined();
      });

      it('declares canvasWidgets in its manifest', () => {
        expect(plugin!.manifest.contributes?.canvasWidgets).toBeDefined();
        expect(plugin!.manifest.contributes!.canvasWidgets!.length).toBeGreaterThan(0);
      });

      for (const widgetId of expectedWidgetIds) {
        it(`declares widget "${widgetId}"`, () => {
          const widgets = plugin!.manifest.contributes!.canvasWidgets!;
          const widget = widgets.find((w) => w.id === widgetId);
          expect(widget, `Widget "${widgetId}" must be declared in ${pluginId} manifest`).toBeDefined();
          expect(widget!.label).toBeTruthy();
        });
      }

      it('has no undocumented widgets (update EXPECTED_CANVAS_WIDGETS if adding new ones)', () => {
        const widgets = plugin!.manifest.contributes!.canvasWidgets!;
        const actualIds = widgets.map((w) => w.id);
        expect(actualIds).toEqual(expectedWidgetIds);
      });
    });
  }

  it('all plugins with canvasWidgets are tracked in EXPECTED_CANVAS_WIDGETS', () => {
    const pluginsWithWidgets = allPlugins.filter(
      (p) => p.manifest.contributes?.canvasWidgets && p.manifest.contributes.canvasWidgets.length > 0,
    );
    const trackedIds = new Set(Object.keys(EXPECTED_CANVAS_WIDGETS));
    for (const p of pluginsWithWidgets) {
      expect(
        trackedIds.has(p.manifest.id),
        `Plugin "${p.manifest.id}" declares canvasWidgets but is not tracked in EXPECTED_CANVAS_WIDGETS — add it!`,
      ).toBe(true);
    }
  });
});

// ── getBuiltinProjectPluginIds ──────────────────────────────────────────

describe('getBuiltinProjectPluginIds', () => {
  it('includes terminal, files, and git (project-scoped plugins)', () => {
    const ids = getBuiltinProjectPluginIds();
    expect(ids).toContain('terminal');
    expect(ids).toContain('files');
    expect(ids).toContain('git');
  });

  it('includes all project/dual-scoped builtins (app-first gate controls activation)', () => {
    const ids = getBuiltinProjectPluginIds({});
    // All project/dual-scoped builtins should be present
    expect(ids).toContain('browser');
    expect(ids).toContain('canvas');
    expect(ids).toContain('group-project');
    expect(ids).not.toContain('agent-queue');
    expect(ids).not.toContain('hub');
  });

  it('excludes app-scoped builtins', () => {
    const allPlugins = getBuiltinPlugins({});
    const ids = getBuiltinProjectPluginIds();
    const appOnly = allPlugins.filter((p) => p.manifest.scope === 'app');
    for (const p of appOnly) {
      expect(ids).not.toContain(p.manifest.id);
    }
  });

  it('all builtins with canvas widgets and project/dual scope are in the returned list', () => {
    const allPlugins = getBuiltinPlugins({});
    const projectIds = getBuiltinProjectPluginIds({});

    const pluginsWithWidgets = allPlugins.filter(
      (p) =>
        p.manifest.contributes?.canvasWidgets &&
        p.manifest.contributes.canvasWidgets.length > 0 &&
        (p.manifest.scope === 'project' || p.manifest.scope === 'dual'),
    );

    for (const p of pluginsWithWidgets) {
      expect(
        projectIds,
        `Plugin "${p.manifest.id}" has canvas widgets and scope ${p.manifest.scope} but is not in getBuiltinProjectPluginIds()`,
      ).toContain(p.manifest.id);
    }
  });
});

// ── Pre-registration from manifests ─────────────────────────────────────

describe('preRegisterFromManifest', () => {
  beforeEach(() => {
    _resetRegistryForTesting();
  });

  it('creates a registry entry from a manifest declaration', () => {
    preRegisterFromManifest('terminal', makeDeclaration('shell', 'Terminal'));
    const entry = getRegisteredWidgetType('plugin:terminal:shell');
    expect(entry).toBeDefined();
    expect(entry!.pluginId).toBe('terminal');
    expect(entry!.declaration.label).toBe('Terminal');
  });

  it('marks the entry as pending', () => {
    preRegisterFromManifest('terminal', makeDeclaration('shell'));
    expect(isWidgetPending('plugin:terminal:shell')).toBe(true);
  });

  it('makes the widget appear in getRegisteredWidgetTypes()', () => {
    preRegisterFromManifest('terminal', makeDeclaration('shell', 'Terminal'));
    preRegisterFromManifest('files', makeDeclaration('file-viewer', 'File Viewer'));
    const types = getRegisteredWidgetTypes();
    expect(types).toHaveLength(2);
    expect(types.map((t) => t.qualifiedType)).toEqual(
      expect.arrayContaining(['plugin:terminal:shell', 'plugin:files:file-viewer']),
    );
  });

  it('does not overwrite an already-registered (real) widget', () => {
    const realDesc = makeDescriptor('shell');
    registerCanvasWidgetType('terminal', makeDeclaration('shell', 'Terminal'), realDesc);
    preRegisterFromManifest('terminal', makeDeclaration('shell', 'Terminal STALE'));

    const entry = getRegisteredWidgetType('plugin:terminal:shell')!;
    expect(entry.descriptor).toBe(realDesc);
    expect(entry.declaration.label).toBe('Terminal'); // not overwritten
  });

  it('is overwritten when the real plugin registers its widget', () => {
    preRegisterFromManifest('terminal', makeDeclaration('shell', 'Terminal'));
    expect(isWidgetPending('plugin:terminal:shell')).toBe(true);

    const realDesc = makeDescriptor('shell');
    registerCanvasWidgetType('terminal', makeDeclaration('shell', 'Terminal'), realDesc);

    expect(isWidgetPending('plugin:terminal:shell')).toBe(false);
    const entry = getRegisteredWidgetType('plugin:terminal:shell')!;
    expect(entry.descriptor).toBe(realDesc);
  });

  it('notifies registry listeners when pre-registering', () => {
    const listener = vi.fn();
    onRegistryChange(listener);

    preRegisterFromManifest('terminal', makeDeclaration('shell'));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

// ── isWidgetPending ─────────────────────────────────────────────────────

describe('isWidgetPending', () => {
  beforeEach(() => {
    _resetRegistryForTesting();
  });

  it('returns false for unregistered types', () => {
    expect(isWidgetPending('plugin:unknown:thing')).toBe(false);
  });

  it('returns true for pre-registered (pending) types', () => {
    preRegisterFromManifest('my-plugin', makeDeclaration('chart'));
    expect(isWidgetPending('plugin:my-plugin:chart')).toBe(true);
  });

  it('returns false for fully-registered (real) types', () => {
    registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
    expect(isWidgetPending('plugin:my-plugin:chart')).toBe(false);
  });

  it('transitions from true to false when real registration replaces pre-registration', () => {
    preRegisterFromManifest('my-plugin', makeDeclaration('chart'));
    expect(isWidgetPending('plugin:my-plugin:chart')).toBe(true);

    registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
    expect(isWidgetPending('plugin:my-plugin:chart')).toBe(false);
  });
});

// ── End-to-end: all built-in canvas widgets are pre-registerable ────────

describe('all built-in plugins with canvas widgets can be pre-registered', () => {
  beforeEach(() => {
    _resetRegistryForTesting();
  });

  it('pre-registering all built-in canvas widgets populates the registry', () => {
    const allPlugins = getBuiltinPlugins({});

    for (const { manifest } of allPlugins) {
      if (manifest.contributes?.canvasWidgets) {
        for (const widgetDecl of manifest.contributes.canvasWidgets) {
          preRegisterFromManifest(manifest.id, widgetDecl);
        }
      }
    }

    const registered = getRegisteredWidgetTypes();
    // All widget-providing plugins should have entries
    expect(registered.length).toBeGreaterThanOrEqual(5); // terminal, files, git, browser, group-project

    // Verify specific expected widgets
    expect(getRegisteredWidgetType('plugin:terminal:shell')).toBeDefined();
    expect(getRegisteredWidgetType('plugin:files:file-viewer')).toBeDefined();
    expect(getRegisteredWidgetType('plugin:git:git-status')).toBeDefined();
    expect(getRegisteredWidgetType('plugin:browser:webview')).toBeDefined();
    expect(getRegisteredWidgetType('plugin:group-project:group-project')).toBeDefined();

    // All should be pending
    for (const entry of registered) {
      expect(isWidgetPending(entry.qualifiedType)).toBe(true);
    }
  });

  it('only pre-registers widgets for plugins in the enabled set', () => {
    const allPlugins = getBuiltinPlugins({});
    // Simulate only enabling terminal and files — not group-project or browser
    const enabledSet = new Set(['terminal', 'files']);

    for (const { manifest } of allPlugins) {
      if (enabledSet.has(manifest.id) && manifest.contributes?.canvasWidgets) {
        for (const widgetDecl of manifest.contributes.canvasWidgets) {
          preRegisterFromManifest(manifest.id, widgetDecl);
        }
      }
    }

    const registered = getRegisteredWidgetTypes();
    expect(registered).toHaveLength(2);
    expect(getRegisteredWidgetType('plugin:terminal:shell')).toBeDefined();
    expect(getRegisteredWidgetType('plugin:files:file-viewer')).toBeDefined();
    // Disabled plugins should NOT be pre-registered
    expect(getRegisteredWidgetType('plugin:group-project:group-project')).toBeUndefined();
    expect(getRegisteredWidgetType('plugin:browser:webview')).toBeUndefined();
  });

  it('pre-registered widgets have correct labels from manifests', () => {
    const allPlugins = getBuiltinPlugins({});
    for (const { manifest } of allPlugins) {
      if (manifest.contributes?.canvasWidgets) {
        for (const widgetDecl of manifest.contributes.canvasWidgets) {
          preRegisterFromManifest(manifest.id, widgetDecl);
        }
      }
    }

    expect(getRegisteredWidgetType('plugin:terminal:shell')!.declaration.label).toBe('Terminal');
    expect(getRegisteredWidgetType('plugin:files:file-viewer')!.declaration.label).toBe('File Viewer');
    expect(getRegisteredWidgetType('plugin:git:git-status')!.declaration.label).toBe('Git Diff');
    expect(getRegisteredWidgetType('plugin:browser:webview')!.declaration.label).toBe('Browser');
    expect(getRegisteredWidgetType('plugin:group-project:group-project')!.declaration.label).toBe('Group Project');
  });
});

// ── Safety: pre-registered widgets with disabled plugins must not crash ──

describe('pre-registered widgets without activation do not crash renderer', () => {
  beforeEach(() => {
    _resetRegistryForTesting();
  });

  it('all pre-registered placeholders have null component (verifies guard is needed)', () => {
    const allPlugins = getBuiltinPlugins({});
    for (const { manifest } of allPlugins) {
      if (manifest.contributes?.canvasWidgets) {
        for (const widgetDecl of manifest.contributes.canvasWidgets) {
          preRegisterFromManifest(manifest.id, widgetDecl);
        }
      }
    }

    const registered = getRegisteredWidgetTypes();
    for (const entry of registered) {
      // All pre-registered placeholders should have null component
      expect(entry.descriptor.component).toBeNull();
      // And be marked as pending
      expect(isWidgetPending(entry.qualifiedType)).toBe(true);
    }
  });

  describe('CanvasView with a non-pending plugin widget whose component is null', () => {
    afterEach(() => {
      cleanup();
    });

    it('renders the "not available" fallback instead of passing null to React (error #130)', () => {
      // A plugin widget with component: null that is NOT a pending placeholder
      // gets past the isWidgetPending check, so CanvasView itself must guard.
      registerCanvasWidgetType(
        'null-plugin',
        makeDeclaration('ghost', 'Ghost Widget'),
        { id: 'ghost', component: null as unknown as React.ComponentType<any> },
      );
      expect(isWidgetPending('plugin:null-plugin:ghost')).toBe(false);

      const view: PluginCanvasView = {
        id: 'cv_ghost',
        type: 'plugin',
        title: 'Ghost',
        displayName: 'Ghost',
        position: { x: 0, y: 0 },
        size: { width: 480, height: 480 },
        zIndex: 1,
        metadata: {},
        pluginWidgetType: 'plugin:null-plugin:ghost',
        pluginId: 'null-plugin',
      };
      const noop = () => {};
      const api = {
        agents: { list: () => [], onAnyChange: () => ({ dispose: () => {} }), getDetailedStatus: () => null },
        projects: { list: () => [] },
        context: { mode: 'project', projectId: 'p1' },
        widgets: { AgentAvatar: () => null, AgentTerminal: () => null, SleepingAgent: () => null },
        settings: { get: () => undefined, getAll: () => ({}), set: () => {}, onChange: () => ({ dispose: () => {} }) },
      } as unknown as PluginAPI;

      render(
        React.createElement(CanvasViewComponent, {
          view,
          api,
          onClose: noop,
          onFocus: noop,
          onSelect: noop,
          onToggleSelect: noop,
          onCenterView: noop,
          onZoomView: noop,
          onDragStart: noop,
          onDragEnd: noop,
          onResizeEnd: noop,
          onUpdate: noop,
        }),
      );

      expect(screen.getByText(/Ghost Widget is not available/)).toBeInTheDocument();
    });
  });

  it('group-project manifest declares requiresMcp: true', () => {
    const allPlugins = getBuiltinPlugins({});
    const groupProject = allPlugins.find((p) => p.manifest.id === 'group-project');
    expect(groupProject).toBeDefined();
    expect(groupProject!.manifest.requiresMcp).toBe(true);
  });

});

// ── Enabling canvas cascades to its sub-plugins ─────────────────────────

describe('PluginListSettings cascade-enable of canvas sub-plugins', () => {
  // Prevents the scenario where canvas is enabled but its sub-plugins
  // (group-project, sticky-note) are left disabled with null placeholders.
  const initialPluginState = usePluginStore.getState();
  const initialUiState = useUIStore.getState();
  const initialProjectState = useProjectStore.getState();

  const disabledBuiltin = (id: string, name: string): PluginRegistryEntry => ({
    manifest: { id, name, version: '1.0.0', engine: { api: 0.8 }, scope: 'app' },
    status: 'disabled',
    source: 'builtin',
    pluginPath: `/builtin/${id}`,
  });

  beforeEach(() => {
    vi.mocked(activatePlugin).mockClear();
    usePluginStore.setState({
      plugins: {
        canvas: disabledBuiltin('canvas', 'Canvas'),
        'group-project': disabledBuiltin('group-project', 'Group Project'),
        'sticky-note': disabledBuiltin('sticky-note', 'Sticky Note'),
      },
      appEnabled: [],
      projectEnabled: {},
      externalPluginsEnabled: false,
    });
    useUIStore.setState({ settingsContext: 'app' });
    useProjectStore.setState({ activeProjectId: null, projects: [] });
  });

  afterEach(() => {
    cleanup();
    usePluginStore.setState(initialPluginState, true);
    useUIStore.setState(initialUiState, true);
    useProjectStore.setState(initialProjectState, true);
  });

  it('enabling canvas also enables, activates and persists every canvas sub-plugin', async () => {
    const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
    try {
      render(React.createElement(PluginListSettings));

      fireEvent.click(screen.getByRole('switch', { name: 'Canvas' }));

      await waitFor(() => {
        expect(storageWrite).toHaveBeenCalled();
      });

      const { appEnabled } = usePluginStore.getState();
      expect(appEnabled).toContain('canvas');
      expect(CANVAS_SUB_PLUGIN_IDS.size).toBeGreaterThan(0);
      for (const subId of CANVAS_SUB_PLUGIN_IDS) {
        expect(appEnabled).toContain(subId);
        expect(activatePlugin).toHaveBeenCalledWith(subId);
        expect(usePluginStore.getState().plugins[subId].status).toBe('registered');
      }

      const persisted = storageWrite.mock.calls.at(-1)?.[0];
      expect(persisted).toMatchObject({ pluginId: '_system', scope: 'global', key: 'app-enabled' });
      expect(persisted?.value).toEqual(expect.arrayContaining(['canvas', ...CANVAS_SUB_PLUGIN_IDS]));
    } finally {
      storageWrite.mockRestore();
    }
  });
});

// ── Canvas context menu filters disabled widgets ──────

describe('CanvasContextMenu filters widgets by enabled state', () => {
  const initialPluginState = usePluginStore.getState();

  beforeEach(() => {
    _resetRegistryForTesting();
  });

  afterEach(() => {
    cleanup();
    _resetRegistryForTesting();
    usePluginStore.setState(initialPluginState, true);
  });

  it('shows only widgets whose plugin is in appEnabled, including MCP-requiring ones (no MCP gate)', () => {
    registerCanvasWidgetType('app-on', makeDeclaration('alpha', 'Alpha Widget'), makeDescriptor('alpha'));
    registerCanvasWidgetType('mcp-on', makeDeclaration('beta', 'Beta Widget'), makeDescriptor('beta'));
    registerCanvasWidgetType('project-only', makeDeclaration('gamma', 'Gamma Widget'), makeDescriptor('gamma'));
    registerCanvasWidgetType('off', makeDeclaration('delta', 'Delta Widget'), makeDescriptor('delta'));

    usePluginStore.setState({
      plugins: {
        'mcp-on': {
          manifest: { id: 'mcp-on', name: 'MCP On', version: '1.0.0', engine: { api: 0.8 }, scope: 'app', requiresMcp: true },
          status: 'activated',
          source: 'builtin',
          pluginPath: '/builtin/mcp-on',
        },
      },
      appEnabled: ['app-on', 'mcp-on'],
      // A project-level enablement alone must not surface a widget.
      projectEnabled: { p1: ['project-only'] },
    } as never);

    render(React.createElement(CanvasContextMenu, { x: 10, y: 10, onSelect: vi.fn(), onDismiss: vi.fn() }));

    expect(screen.getByTestId('canvas-context-menu-plugin:app-on:alpha')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-context-menu-plugin:mcp-on:beta')).toBeInTheDocument();
    expect(screen.queryByTestId('canvas-context-menu-plugin:project-only:gamma')).not.toBeInTheDocument();
    expect(screen.queryByTestId('canvas-context-menu-plugin:off:delta')).not.toBeInTheDocument();
    // Built-in entries are unaffected by plugin enablement.
    expect(screen.getByTestId('canvas-context-menu-agent')).toBeInTheDocument();
  });
});

// ── Built-in plugin activate() registers canvas widgets ─────────────────

describe('built-in plugin activate() canvas widget registration', () => {
  const allPlugins = getBuiltinPlugins({});
  const pluginsWithWidgets = allPlugins.filter(
    (p) => p.manifest.contributes?.canvasWidgets && p.manifest.contributes.canvasWidgets.length > 0,
  );

  for (const { manifest, module: mod } of pluginsWithWidgets) {
    // Skip plugins that don't have an activate function (pack-only)
    if (typeof mod.activate !== 'function') continue;

    describe(`${manifest.id} plugin activate()`, () => {
      it('calls api.canvas.registerWidgetType for each declared canvas widget', () => {
        const registerWidgetTypeSpy = vi.fn(() => ({ dispose: vi.fn() }));
        const ctx = createMockContext({ pluginId: manifest.id });
        const api = createMockAPI({
          canvas: {
            registerWidgetType: registerWidgetTypeSpy,
            queryWidgets: () => [],
          },
        });

        mod.activate!(ctx, api);

        const declaredWidgetIds = manifest.contributes!.canvasWidgets!.map((w) => w.id);
        for (const widgetId of declaredWidgetIds) {
          expect(
            registerWidgetTypeSpy.mock.calls.some(
              (call: any[]) => call[0]?.id === widgetId,
            ),
            `activate() should register widget "${widgetId}" for plugin "${manifest.id}"`,
          ).toBe(true);
        }
      });

      it('provides a React component for each registered widget', () => {
        const registeredDescriptors: any[] = [];
        const registerWidgetTypeSpy = vi.fn((desc: any) => {
          registeredDescriptors.push(desc);
          return { dispose: vi.fn() };
        });
        const ctx = createMockContext({ pluginId: manifest.id });
        const api = createMockAPI({
          canvas: {
            registerWidgetType: registerWidgetTypeSpy,
            queryWidgets: () => [],
          },
        });

        mod.activate!(ctx, api);

        for (const desc of registeredDescriptors) {
          expect(
            typeof desc.component === 'function',
            `Widget "${desc.id}" in plugin "${manifest.id}" must provide a component function`,
          ).toBe(true);
        }
      });
    });
  }
});
