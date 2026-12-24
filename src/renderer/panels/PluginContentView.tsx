import React, { useEffect, useMemo, useState } from 'react';
import { usePluginStore } from '../plugins/plugin-store';
import { createPluginAPI } from '../plugins/plugin-api-factory';
import { getActiveContext, activatePlugin } from '../plugins/plugin-loader';
import { getContextManifest } from '../plugins/context-manifests';
import { useProjectStore } from '../stores/projectStore';
import { usePluginUpdateStore } from '../stores/pluginUpdateStore';
import { rendererLog } from '../plugins/renderer-logger';
import type { PluginRenderMode } from '../../shared/plugin-types';
import { Spinner } from '../components/Spinner';
import { ATTR, tel } from '../telemetry';

export class PluginErrorBoundary extends React.Component<
  { pluginId: string; children: React.ReactNode },
  { hasError: boolean; error?: Error }
> {
  constructor(props: { pluginId: string; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error) {
    const { pluginId } = this.props;
    console.error(`[Plugin: ${pluginId}] Render error:`, error);
    rendererLog('core:plugins', 'error', `Plugin "${pluginId}" render error`, {
      meta: { pluginId, error: error.message, stack: error.stack },
    });
    // Store the render error in the plugin store so it's visible in Settings
    usePluginStore.getState().setPluginStatus(pluginId, 'errored',
      `Render error: ${error.message}`);
    // Plugin identity (c.plugin.ref, hashed for community plugins) arrives with
    // the Phase 5 plugin instrumentation; for now only the class and stack.
    tel.exception(error, { origin: 'plugin', handled: true, attrs: [ATTR.errorBoundary('plugin')] });
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex items-center justify-center h-full bg-ctp-base">
          <div className="text-center text-ctp-subtext0 max-w-md">
            <p className="text-lg mb-2">Plugin Error</p>
            <p className="text-sm mb-4">
              The plugin &quot;{this.props.pluginId}&quot; encountered an error while rendering.
            </p>
            {this.state.error?.message && (
              <pre className="text-xs text-left bg-surface-0 p-3 rounded overflow-auto max-h-32">
                {this.state.error.message}
              </pre>
            )}
            {this.state.error?.stack && (
              <details className="mt-2 text-left">
                <summary className="text-xs text-ctp-subtext0 cursor-pointer">Stack trace</summary>
                <pre className="text-xs bg-surface-0 p-3 rounded overflow-auto max-h-48 mt-1">
                  {this.state.error.stack}
                </pre>
              </details>
            )}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function NotActivated() {
  return (
    <div className="flex items-center justify-center h-full bg-ctp-base">
      <p className="text-ctp-subtext0">Plugin is not activated</p>
    </div>
  );
}

export function PluginContentView({ pluginId, mode }: { pluginId: string; mode?: PluginRenderMode }) {
  const mod = usePluginStore((s) => s.modules[pluginId]);
  const entry = usePluginStore((s) => s.plugins[pluginId]);
  const contextRevision = usePluginStore((s) => s.contextRevision);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const [activating, setActivating] = useState(false);

  // Check if this plugin is currently being hot-reloaded (updated)
  const isReloading = usePluginUpdateStore((s) => !!s.updating[pluginId]);
  const reloadError = usePluginUpdateStore((s) => s.updateErrors[pluginId]);

  // For app-mode plugins, look up the app-level context (no projectId).
  // For project-mode, use the active project.
  const contextProjectId = mode === 'app' ? undefined : (activeProjectId || undefined);
  const ctx = getActiveContext(pluginId, contextProjectId);
  const isOn = usePluginStore((s) => s.appEnabled.includes(pluginId)
    // A project's list isn't there until it was read.
    && (!contextProjectId || (s.projectEnabled[contextProjectId]?.includes(pluginId) ?? true)));

  // Memoize the API so downstream plugins receive a stable reference.
  // Without this, every parent re-render creates a new api object, which causes
  // plugin effects that depend on api-derived values (like storage) to re-fire.
  // (e.g. a storage-backed load effect re-running and reloading stale state from
  // disk before a debounced save lands).
  const api = useMemo(
    () => ctx ? createPluginAPI(ctx, mode, getContextManifest(ctx) ?? entry?.manifest) : null,
    [ctx, mode],
  );

  // Auto-activate app-mode plugins on demand if context doesn't exist yet.
  // This handles race conditions between plugin init and first render.
  // Also handles re-activation after a failed hot-reload when the plugin
  // is in 'registered' or 'deactivated' state (not 'errored' or 'incompatible').
  // One that is off stays off.
  useEffect(() => {
    if (
      mode === 'app' && isOn && !ctx && entry && !activating && !isReloading &&
      (entry.status === 'registered' || entry.status === 'deactivated' || (entry.status === 'activated' && mod))
    ) {
      setActivating(true);
      activatePlugin(pluginId).finally(() => setActivating(false));
    }
  }, [mode, isOn, ctx, mod, entry, pluginId, activating, isReloading]);

  if (entry && !isOn && !ctx) return <NotActivated />;

  // During hot-reload, show a loading state instead of error messages.
  // The module is temporarily removed during the deactivate→reactivate cycle.
  if (isReloading || (entry && entry.status === 'registered' && !mod && !reloadError)) {
    return (
      <div className="flex items-center justify-center h-full bg-ctp-base">
        <p className="text-ctp-subtext0 text-xs">Reloading plugin...</p>
      </div>
    );
  }

  // Show reload error with context if hot-reload failed
  if (reloadError && (!mod || !ctx)) {
    return (
      <div className="flex items-center justify-center h-full bg-ctp-base">
        <div className="text-center text-ctp-subtext0 max-w-md">
          <p className="text-lg mb-2">Plugin Update Error</p>
          <p className="text-sm mb-3">
            Plugin &quot;{entry?.manifest.name || pluginId}&quot; was updated but failed to reload.
          </p>
          <pre className="text-xs text-left bg-surface-0 p-3 rounded overflow-auto max-h-24 mb-3">
            {reloadError}
          </pre>
          <p className="text-xs text-ctp-overlay0">
            Try restarting the app to load the updated plugin.
          </p>
        </div>
      </div>
    );
  }

  if (!mod || !mod.MainPanel) {
    return (
      <div className="flex items-center justify-center h-full bg-ctp-base">
        <div className="text-center text-ctp-subtext0">
          <p className="text-lg mb-2">Plugin Not Available</p>
          <p className="text-sm">
            {entry ? `Plugin "${entry.manifest.name}" has no main panel.` : `Plugin "${pluginId}" is not loaded.`}
          </p>
        </div>
      </div>
    );
  }

  if (!ctx || !api) {
    if (activating) {
      return (
        <div className="flex items-center justify-center h-full bg-ctp-base">
          <Spinner size="sm" />
          <p className="text-ctp-subtext0 text-xs">Loading plugin...</p>
        </div>
      );
    }
    return <NotActivated />;
  }

  const MainPanel = mod.MainPanel;

  return (
    <PluginErrorBoundary key={`${pluginId}-${contextRevision}`} pluginId={pluginId}>
      <div className="h-full bg-ctp-base overflow-hidden">
        <MainPanel api={api} />
      </div>
    </PluginErrorBoundary>
  );
}
