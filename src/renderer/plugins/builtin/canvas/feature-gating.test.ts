import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { getBuiltinPlugins, getDefaultEnabledIds, CANVAS_SUB_PLUGIN_IDS } from '../index';
import { PluginListSettings } from '../../../features/settings/PluginListSettings';
import { usePluginStore } from '../../plugin-store';
import { useUIStore } from '../../../stores/uiStore';
import { useProjectStore } from '../../../stores/projectStore';
import { activatePlugin } from '../../plugin-loader';
import type { PluginRegistryEntry } from '../../../../shared/plugin-types';

vi.mock('../../plugin-loader', () => ({
  activatePlugin: vi.fn(async () => {}),
  deactivatePlugin: vi.fn(async () => {}),
  refreshCommunityPlugins: vi.fn(async () => ({ discovered: [], refreshed: [], activated: [], incompatible: [] })),
}));

describe('canvas feature gating', () => {
  it('canvas IS always included in getBuiltinPlugins() (no experimental flag needed)', () => {
    const plugins = getBuiltinPlugins({});
    const ids = plugins.map((p) => p.manifest.id);
    expect(ids).toContain('canvas');
  });

  it('stable canvas sub-plugins (group-project, sticky-note) are always loaded alongside canvas', () => {
    const plugins = getBuiltinPlugins({});
    const ids = plugins.map((p) => p.manifest.id);
    expect(ids).toContain('group-project');
    expect(ids).toContain('sticky-note');
  });

  it('the removed agent-queue is never loaded, even with its old flag set', () => {
    const plugins = getBuiltinPlugins({ agentQueue: true });
    const ids = plugins.map((p) => p.manifest.id);
    expect(ids).not.toContain('agent-queue');
  });

  it('canvas IS in default enabled IDs', () => {
    const defaults = getDefaultEnabledIds({});
    expect(defaults.has('canvas')).toBe(true);
  });

  it('stable canvas sub-plugins (group-project, sticky-note) ARE in default enabled IDs', () => {
    const defaults = getDefaultEnabledIds({});
    expect(defaults.has('group-project')).toBe(true);
    expect(defaults.has('sticky-note')).toBe(true);
  });

  it('agent-queue is NOT in default enabled IDs', () => {
    const defaults = getDefaultEnabledIds({ agentQueue: true });
    expect(defaults.has('agent-queue')).toBe(false);
  });

  it('CANVAS_SUB_PLUGIN_IDS contains group-project and sticky-note', () => {
    expect(CANVAS_SUB_PLUGIN_IDS.has('group-project')).toBe(true);
    expect(CANVAS_SUB_PLUGIN_IDS.has('agent-queue')).toBe(false);
    expect(CANVAS_SUB_PLUGIN_IDS.has('sticky-note')).toBe(true);
  });

  it('base plugins always present regardless of flags', () => {
    const plugins = getBuiltinPlugins({});
    const ids = plugins.map((p) => p.manifest.id);
    for (const id of ['terminal', 'files']) {
      expect(ids).toContain(id);
    }
  });

  it('default enabled IDs include terminal, files, git, browser, canvas, group-project, sticky-note', () => {
    const defaults = getDefaultEnabledIds({});
    expect(defaults.has('terminal')).toBe(true);
    expect(defaults.has('files')).toBe(true);
    expect(defaults.has('git')).toBe(true);
    expect(defaults.has('browser')).toBe(true);
    expect(defaults.has('canvas')).toBe(true);
    expect(defaults.has('group-project')).toBe(true);
    expect(defaults.has('sticky-note')).toBe(true);
  });

  it('the removed Hub is neither registered nor default-enabled', () => {
    expect(getBuiltinPlugins({}).map((p) => p.manifest.id)).not.toContain('hub');
    expect(getDefaultEnabledIds({}).has('hub')).toBe(false);
  });

  describe('PluginListSettings cascade-enable', () => {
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

    it('enabling canvas also enables and activates every canvas sub-plugin (symmetric with cascade-disable)', async () => {
      const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
      try {
        render(React.createElement(PluginListSettings));

        // Sub-plugins stay hidden until canvas is on; toggle canvas itself.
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

        // The persisted app-enabled list captures the cascade, not just canvas.
        const persisted = storageWrite.mock.calls.at(-1)?.[0];
        expect(persisted).toMatchObject({ pluginId: '_system', scope: 'global', key: 'app-enabled' });
        expect(persisted?.value).toEqual(expect.arrayContaining(['canvas', ...CANVAS_SUB_PLUGIN_IDS]));
      } finally {
        storageWrite.mockRestore();
      }
    });
  });

  it('browser and git are loaded and in default enabled IDs', () => {
    const plugins = getBuiltinPlugins({});
    const ids = plugins.map((p) => p.manifest.id);
    expect(ids).toContain('browser');
    expect(ids).toContain('git');

    const defaults = getDefaultEnabledIds({});
    expect(defaults.has('browser')).toBe(true);
    expect(defaults.has('git')).toBe(true);
  });

  it('group-project manifest declares requiresMcp', () => {
    const plugins = getBuiltinPlugins({});
    const groupProject = plugins.find((p) => p.manifest.id === 'group-project');
    expect(groupProject).toBeDefined();
    expect(groupProject!.manifest.requiresMcp).toBe(true);
  });

  it('sticky-note manifest does NOT declare requiresMcp', () => {
    const plugins = getBuiltinPlugins({});
    const stickyNote = plugins.find((p) => p.manifest.id === 'sticky-note');
    expect(stickyNote).toBeDefined();
    expect(stickyNote!.manifest.requiresMcp).toBeUndefined();
  });
});
