import { beforeEach, describe, expect, it } from 'vitest';
import type { PluginContext } from '../../shared/plugin-types';
import { useBadgeStore } from '../stores/badgeStore';
import { createBadgesAPI } from './plugin-api-badges';

const api = (pluginId: string, projectId?: string) => createBadgesAPI({ pluginId, projectId } as PluginContext);
const shown = () => Object.values(useBadgeStore.getState().badges).map(({ source, value, target }) => ({ source, value, target }));
const sources = () => shown().map(({ source }) => source).sort();

describe('api.badges', () => {
  beforeEach(() => useBadgeStore.setState({ badges: {} }));

  it('puts a count on a tab of its project, and changes it', () => {
    api('git', 'p1').set({ key: 'changes', type: 'count', value: 3, target: { tab: 'files' } });
    api('git', 'p1').set({ key: 'changes', type: 'count', value: 5, target: { tab: 'files' } });
    expect(shown()).toEqual([{ source: 'plugin:git:changes', value: 5, target: { kind: 'explorer-tab', projectId: 'p1', tabId: 'files' } }]);
  });

  it('puts a count on its own app page, 1 unless it says otherwise', () => {
    api('git').set({ key: 'new', type: 'count', target: { appPlugin: true } });
    api('git').set({ key: 'none', type: 'count', value: 0, target: { appPlugin: true } });
    expect(shown().map(({ value }) => value)).toEqual([1, 0]);
    expect(shown()[0].target).toEqual({ kind: 'app-plugin', pluginId: 'git' });
  });

  it('refuses a tab outside a project', () => {
    expect(() => api('git').set({ key: 'changes', type: 'count', target: { tab: 'files' } })).toThrow('requires a project context');
    expect(shown()).toEqual([]);
  });

  it('clears one key, or everything it set, and never what another plugin set', () => {
    for (const plugin of ['git', 'git-extra']) {
      for (const key of ['a', 'b']) api(plugin).set({ key, type: 'count', target: { appPlugin: true } });
    }
    api('git').clear('a');
    expect(sources()).toEqual(['plugin:git-extra:a', 'plugin:git-extra:b', 'plugin:git:b']);
    api('git').clearAll();
    expect(sources()).toEqual(['plugin:git-extra:a', 'plugin:git-extra:b']);
  });
});
