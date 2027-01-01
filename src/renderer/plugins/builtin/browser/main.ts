import type { PluginContext, PluginAPI, PluginModule } from '../../../../shared/plugin-types';
import { BrowserCanvasWidget } from './BrowserCanvasWidget';

export function activate(ctx: PluginContext, api: PluginAPI): void {
  // Register canvas widget
  ctx.subscriptions.push(
    api.canvas.registerWidgetType({
      id: 'webview',
      component: BrowserCanvasWidget,
      generateDisplayName: (metadata) => {
        if (metadata.url && typeof metadata.url === 'string') {
          try {
            const parsed = new URL(metadata.url);
            return parsed.hostname || 'Browser';
          } catch { // telemetry-exempt: an unparseable URL falls back to the default display name.
            return 'Browser';
          }
        }
        return 'Browser';
      },
    }),
  );
}

// Compile-time type assertion
const _: PluginModule = { activate };
void _;
