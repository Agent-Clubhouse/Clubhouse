import type { PluginContext, PluginAPI, PluginModule } from '../../../../shared/plugin-types';
import { disposeIdleModels } from './MonacoEditor';
import { FileViewerCanvasWidget } from './FileViewerCanvasWidget';

export function activate(ctx: PluginContext, api: PluginAPI): void {
  // Register canvas widget for file viewing
  ctx.subscriptions.push(
    api.canvas.registerWidgetType({
      id: 'file-viewer',
      component: FileViewerCanvasWidget,
      generateDisplayName: (metadata) => {
        if (metadata.filePath && typeof metadata.filePath === 'string') {
          return metadata.filePath.split('/').pop() || 'File Viewer';
        }
        return 'File Viewer';
      },
    }),
  );
}

export function deactivate(): void {
  disposeIdleModels();
}

// Compile-time type assertion
const _: PluginModule = { activate, deactivate };
void _;
