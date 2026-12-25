import type { PluginContext, BadgesAPI } from '../../shared/plugin-types';
import { type BadgeTarget, useBadgeStore } from '../stores/badgeStore';

export function createBadgesAPI(ctx: PluginContext): BadgesAPI {
  const source = `plugin:${ctx.pluginId}`;

  return {
    set(options) {
      let target: BadgeTarget;

      if ('tab' in options.target) {
        const projectId = ctx.projectId;
        if (!projectId) {
          throw new Error('badges.set({ target: { tab } }) requires a project context');
        }
        target = { kind: 'explorer-tab', projectId, tabId: options.target.tab };
      } else {
        target = { kind: 'app-plugin', pluginId: ctx.pluginId };
      }

      useBadgeStore.getState().setBadge(`${source}:${options.key}`, options.type, options.value ?? 1, target);
    },

    clear(key) {
      useBadgeStore.getState().clearBySource(`${source}:${key}`);
    },

    clearAll() {
      useBadgeStore.getState().clearPluginBadges(ctx.pluginId);
    },
  };
}
