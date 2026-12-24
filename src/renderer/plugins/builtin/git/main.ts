import type { PluginContext, PluginAPI, PluginModule } from '../../../../shared/plugin-types';
import { GitCanvasWidget } from './GitCanvasWidget';
import { resetGitStatusPolls } from './git-status-poll';

export function activate(ctx: PluginContext, api: PluginAPI): void {
  ctx.subscriptions.push(
    api.canvas.registerWidgetType({
      id: 'git-status',
      component: GitCanvasWidget,
      generateDisplayName: (metadata) => {
        if (metadata.worktreePath && typeof metadata.worktreePath === 'string') {
          const segments = metadata.worktreePath.replace(/\/+$/, '').split('/');
          return segments[segments.length - 1] || 'Git Status';
        }
        return 'Git Status';
      },
    }),
  );
}

export function deactivate(): void {
  resetGitStatusPolls();
}

// Compile-time type assertion
const _: PluginModule = { activate, deactivate };
void _;
