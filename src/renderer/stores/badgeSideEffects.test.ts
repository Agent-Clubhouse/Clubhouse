import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initBadgeSideEffects } from './badgeSideEffects';
import { useBadgeSettingsStore } from './badgeSettingsStore';
import { type BadgeTarget, useBadgeStore } from './badgeStore';
import { useProjectStore } from './projectStore';
import { useUIStore } from './uiStore';

const tab = (projectId: string, tabId: string): BadgeTarget => ({ kind: 'explorer-tab', projectId, tabId });
const app = (pluginId: string): BadgeTarget => ({ kind: 'app-plugin', pluginId });
const add = (source: string, target: BadgeTarget) => useBadgeStore.getState().setBadge(source, 'count', 1, target);
const left = () => Object.values(useBadgeStore.getState().badges).map(({ source }) => source).sort();

describe('initBadgeSideEffects', () => {
  beforeEach(() => {
    useBadgeStore.setState({ badges: {} });
    useBadgeSettingsStore.setState({ enabled: true, pluginBadges: true });
    useProjectStore.setState({ activeProjectId: 'p1' });
    useUIStore.setState({ explorerTab: 'agents' });
    initBadgeSideEffects();
  });

  it("clears a project's badges when it is opened, and no others", () => {
    add('one', tab('p1', 'files'));
    add('two', tab('p2', 'files'));
    add('app', app('git'));

    useProjectStore.setState({ activeProjectId: 'p2' });
    expect(left()).toEqual(['app', 'one']);
  });

  it('keeps every badge when no project is open, or the same one still is', () => {
    add('one', tab('p1', 'files'));

    useProjectStore.setState({ projects: [] });
    useProjectStore.setState({ activeProjectId: null });
    expect(left()).toEqual(['one']);
  });

  it("clears a tab's badges in the open project when it is opened", () => {
    add('files', tab('p1', 'files'));
    add('notes', tab('p1', 'notes'));
    add('elsewhere', tab('p2', 'files'));

    useUIStore.setState({ explorerTab: 'files' });
    expect(left()).toEqual(['elsewhere', 'notes']);
  });

  it("clears an app plugin's badges when it is opened", () => {
    add('git', app('git'));
    add('other', app('other'));

    useUIStore.setState({ explorerTab: 'plugin:app:git' });
    expect(left()).toEqual(['other']);
  });

  it.each(['settings', 'help'])('clears nothing when %s is opened', (explorerTab) => {
    add('one', tab('p1', explorerTab));
    useUIStore.setState({ explorerTab });
    expect(left()).toEqual(['one']);
  });

  it('sends each count to the Dock once, even when started twice', () => {
    const setDockBadge = vi.spyOn(window.clubhouse.app, 'setDockBadge').mockResolvedValue(undefined);
    initBadgeSideEffects();

    add('one', tab('p1', 'files'));
    expect(setDockBadge.mock.calls).toEqual([[1]]);
    useUIStore.setState({ explorerTab: 'files' });
    expect(setDockBadge.mock.calls).toEqual([[1], [0]]);
  });
});
