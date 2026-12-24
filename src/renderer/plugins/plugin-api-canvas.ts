// ── Canvas API implementation ──────────────────────────────────────────
// Provides the runtime CanvasAPI for plugins that declare 'canvas' permission
// and contributes.canvasWidgets in their manifest.

import type {
  PluginContext,
  PluginManifest,
  PluginAPI,
  CanvasAPI,
  CanvasWidgetDescriptor,
  CanvasWidgetFilter,
  CanvasWidgetHandle,
  Disposable,
} from '../../shared/plugin-types';
import {
  registerCanvasWidgetType,
} from './canvas-widget-registry';
import { hasContextEnded, NOTHING_TO_DISPOSE } from './plugin-api-shared';

export function createCanvasAPI(ctx: PluginContext, manifest?: PluginManifest, getPluginApi?: () => PluginAPI): CanvasAPI {
  const declaredWidgets = manifest?.contributes?.canvasWidgets ?? [];

  return {
    registerWidgetType(descriptor: CanvasWidgetDescriptor): Disposable {
      // Ensure the widget type was declared in the manifest
      const declaration = declaredWidgets.find((d) => d.id === descriptor.id);
      if (!declaration) {
        throw new Error(
          `[${ctx.pluginId}] Cannot register canvas widget type "${descriptor.id}": ` +
          `not declared in contributes.canvasWidgets. Declared types: ${declaredWidgets.map((d) => d.id).join(', ') || '(none)'}`,
        );
      }

      if (hasContextEnded(ctx)) return NOTHING_TO_DISPOSE;
      const disposable = registerCanvasWidgetType(ctx.pluginId, declaration, descriptor, getPluginApi?.());
      ctx.subscriptions.push(disposable);
      return disposable;
    },

    queryWidgets(filter?: CanvasWidgetFilter): CanvasWidgetHandle[] {
      // This queries the live canvas store. We import lazily to avoid circular deps.
      // The actual widget data lives in the canvas store, which is a renderer-side concern.
      // For now, we query via the registry + any active canvas stores.
      // The full integration is wired through the canvas plugin's main.ts which
      // exposes a queryWidgets function that we call here.
      return queryCanvasWidgets(filter);
    },
  };
}

// ── Widget query implementation ────────────────────────────────────────
// This is a module-level function that the canvas plugin's main.ts wires up
// by setting the query provider. This avoids circular dependencies between
// the plugin API factory and the canvas store.

type WidgetQueryProvider = (filter?: CanvasWidgetFilter) => CanvasWidgetHandle[];

/** The newest first, which is the one that counts. */
let queryProviders: Array<WidgetQueryProvider | null> = [];

/** Called by the canvas plugin to set the active query provider. Disposing removes it, which brings back the one before. */
export function setCanvasQueryProvider(provider: WidgetQueryProvider | null): Disposable {
  queryProviders = [provider, ...queryProviders];
  return { dispose: () => { queryProviders = queryProviders.filter((each) => each !== provider); } };
}

function queryCanvasWidgets(filter?: CanvasWidgetFilter): CanvasWidgetHandle[] {
  return queryProviders[0]?.(filter) ?? [];
}
