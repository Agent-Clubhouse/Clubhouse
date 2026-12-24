import type { PluginContext, PluginAPI, PluginModule } from '../../../../shared/plugin-types';
import { TerminalCanvasWidget } from './TerminalCanvasWidget';

export function activate(ctx: PluginContext, api: PluginAPI): void {
  // Register canvas widget for terminal
  ctx.subscriptions.push(
    api.canvas.registerWidgetType({
      id: 'shell',
      component: TerminalCanvasWidget,
      generateDisplayName: (metadata) => {
        if (metadata.cwd && typeof metadata.cwd === 'string') {
          const segments = metadata.cwd.replace(/\/+$/, '').split('/');
          return segments[segments.length - 1] || 'Terminal';
        }
        return 'Terminal';
      },
    }),
  );
}

// Compile-time type assertion
const _: PluginModule = { activate };
void _;
