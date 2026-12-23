import { describe, it, expect } from 'vitest';
import { RETIRED_EXPERIMENTAL_FLAGS, isDroppedBuiltin, migrateRetiredExplorerTab, stripRetiredPluginIds } from './retired-plugins';

describe('retired-plugins', () => {
  describe('stripRetiredPluginIds', () => {
    it('removes the Hub from a persisted enabled list', () => {
      expect(stripRetiredPluginIds(['hub', 'terminal', 'canvas'])).toEqual({
        ids: ['terminal', 'canvas'],
        changed: true,
      });
    });

    it('removes Sessions and Agent Queue from a persisted enabled list', () => {
      expect(stripRetiredPluginIds(['sessions', 'canvas', 'agent-queue', 'group-project'])).toEqual({
        ids: ['canvas', 'group-project'],
        changed: true,
      });
    });

    it('reports no change when nothing retired is present', () => {
      expect(stripRetiredPluginIds(['terminal', 'files'])).toEqual({
        ids: ['terminal', 'files'],
        changed: false,
      });
    });

    it('keeps a retired ID that a currently registered plugin uses', () => {
      expect(stripRetiredPluginIds(['hub', 'files'], (id) => id === 'hub')).toEqual({
        ids: ['hub', 'files'],
        changed: false,
      });
    });

    it('removes the retired Workshop plugins, even when an entry for them is registered', () => {
      expect(stripRetiredPluginIds(['lounge', 'kanboss', 'bug-report', 'pomodoro'], () => true)).toEqual({
        ids: ['pomodoro'],
        changed: true,
      });
    });

    it('does not touch IDs that merely contain a retired ID', () => {
      expect(stripRetiredPluginIds(['my-hub', 'hub-tools']).ids).toEqual(['my-hub', 'hub-tools']);
    });
  });

  describe('migrateRetiredExplorerTab', () => {
    it('maps project and app Hub tabs to agents', () => {
      expect(migrateRetiredExplorerTab('plugin:hub')).toBe('agents');
      expect(migrateRetiredExplorerTab('plugin:app:hub')).toBe('agents');
    });

    it('maps the removed Assistant tab and retired plugin tabs to agents', () => {
      expect(migrateRetiredExplorerTab('assistant')).toBe('agents');
      expect(migrateRetiredExplorerTab('plugin:sessions')).toBe('agents');
      expect(migrateRetiredExplorerTab('plugin:app:agent-queue')).toBe('agents');
    });

    it('maps retired Workshop plugin tabs to agents', () => {
      expect(migrateRetiredExplorerTab('plugin:kanboss', () => true)).toBe('agents');
      expect(migrateRetiredExplorerTab('plugin:app:lounge')).toBe('agents');
    });

    it('leaves other tabs alone', () => {
      for (const tab of ['agents', 'settings', 'help', 'plugin:canvas', 'plugin:app:canvas', 'plugin:my-hub']) {
        expect(migrateRetiredExplorerTab(tab)).toBe(tab);
      }
    });

    it('keeps the tab when a registered plugin owns the retired ID', () => {
      expect(migrateRetiredExplorerTab('plugin:hub', (id) => id === 'hub')).toBe('plugin:hub');
    });
  });

  describe.each(['review', 'goobers'])('%s, removed with its saved data kept (#5495, #4720)', (removed) => {
    it('sends its view to agents', () => {
      expect(migrateRetiredExplorerTab(`plugin:${removed}`)).toBe('agents');
      expect(migrateRetiredExplorerTab(`plugin:app:${removed}`)).toBe('agents');
    });

    it('leaves it in a saved enabled list, so nothing on disk is rewritten', () => {
      expect(stripRetiredPluginIds([removed, 'terminal'])).toEqual({ ids: [removed, 'terminal'], changed: false });
    });

    it('keeps the view of a registered plugin that uses the id', () => {
      expect(migrateRetiredExplorerTab(`plugin:app:${removed}`, (id) => id === removed)).toBe(`plugin:app:${removed}`);
      expect(isDroppedBuiltin(removed, (id) => id === removed)).toBe(false);
      expect(isDroppedBuiltin(removed, () => false)).toBe(true);
    });
  });

  it('lists the flags of removed experimental features', () => {
    expect([...RETIRED_EXPERIMENTAL_FLAGS].sort()).toEqual(['agentQueue', 'assistant', 'sessions']);
  });
});
