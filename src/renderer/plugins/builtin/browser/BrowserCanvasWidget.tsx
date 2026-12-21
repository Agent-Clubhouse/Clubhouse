// Canvas widget for browser — registered as plugin:browser:webview.
// Provides a standalone embedded browser delivered through the v0.8
// widget API so 1p widgets go through the same registration/validation path as 3p.

import React, { useEffect, useMemo, useCallback } from 'react';
import type { CanvasWidgetComponentProps } from '../../../../shared/plugin-types';
import { validateUrl } from './url-validation';
import { BrowserWebview, useBrowserWebview, useProtocolSettings } from './BrowserWebviewSurface';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { useRemoteProject } from '../../../hooks/useRemoteProject';
import { useSatelliteName } from '../../../hooks/useSatelliteName';
import { AnnexUnsupportedPlaceholder } from '../../../features/annex/AnnexUnsupportedPlaceholder';
import { EmptyState } from '../../../components/EmptyState';
import { Button } from '../../../components/Button';
import { Tooltip } from '../../../components/Tooltip';
import { WidgetPicker, projectRows } from '../canvas/WidgetPicker';

export function BrowserCanvasWidget({ widgetId, api, metadata, onUpdateMetadata, size: _size }: CanvasWidgetComponentProps) {
  const isAppMode = api.context.mode === 'app';
  const projects = useMemo(() => api.projects.list(), [api]);

  const projectId = (metadata.projectId as string) || (isAppMode ? undefined : api.context.projectId);
  const remote = useRemoteProject(projectId);
  const computerName = useSatelliteName(remote.satelliteId);

  // Browser webviews cannot be rendered over annex connections
  if (remote.isRemote) {
    const url = metadata.url as string | undefined;
    return (
      <AnnexUnsupportedPlaceholder
        widgetType="Browser"
        reason={url ? `Viewing ${url} on ${computerName ?? 'the other computer'}.` : 'Browser webviews cannot be streamed over Annex.'}
      />
    );
  }

  const url = metadata.url as string | undefined;

  const registerWebview = useMcpBindingStore((s) => s.registerWebview);
  const unregisterWebview = useMcpBindingStore((s) => s.unregisterWebview);

  const protocolSettings = useProtocolSettings(api);

  // A saved URL is checked again: the protocol settings may have changed since.
  const webviewSrc = url && validateUrl(url, protocolSettings).valid ? url : undefined;

  const handleNavigated = useCallback((next: string) => {
    onUpdateMetadata({ url: next, projectId: projectId ?? null });
  }, [onUpdateMetadata, projectId]);

  const {
    webviewRef, addressBar, setAddressBar, error, handleKeyDown,
    goBack, goForward, reload, toggleDevTools,
  } = useBrowserWebview({
    protocolSettings,
    src: webviewSrc,
    initialAddress: url || '',
    onNavigate: handleNavigated,
    requireDomReady: true,
    registration: { widgetId, registerWebview, unregisterWebview },
  });

  // Sync address bar when metadata URL changes externally
  useEffect(() => {
    if (url) {
      setAddressBar(url);
    }
  }, [url, setAddressBar]);

  const handleSelectProject = useCallback((pid: string) => {
    onUpdateMetadata({ projectId: pid, url: null });
  }, [onUpdateMetadata]);

  const handleBackToProjects = useCallback(() => {
    onUpdateMetadata({ projectId: null, url: null });
  }, [onUpdateMetadata]);

  // Step 1: Project picker (app mode only, no project selected)
  if (isAppMode && !projectId) {
    return (
      <WidgetPicker
        searchPlaceholder="Find a project"
        emptyText="No projects open"
        sections={[{ id: 'projects', rows: projectRows(projects, handleSelectProject) }]}
      />
    );
  }

  // Step 2: Browser view
  return (
    <div className="flex flex-col h-full">
      {/* Header bar */}
      <div className="h-[30px] flex items-center gap-1 px-1 border-b border-surface-0 flex-shrink-0">
        {isAppMode && <ToolbarButton label="Back to projects" d="M15 6l-6 6 6 6M21 6v12" onClick={handleBackToProjects} />}
        <ToolbarButton label="Back" d="M19 12H5M11 6l-6 6 6 6" onClick={goBack} />
        <ToolbarButton label="Forward" d="M5 12h14M13 6l6 6-6 6" onClick={goForward} />
        <ToolbarButton label="Reload" d="M23 4v6h-6M20.49 15a9 9 0 1 1-2.12-9.36L23 10" onClick={reload} />
        <input
          type="text"
          value={addressBar}
          onChange={(e) => setAddressBar(e.target.value)}
          onKeyDown={handleKeyDown}
          aria-label="Address"
          className="flex-1 min-w-0 h-7 px-2 rounded-md bg-ctp-base text-xs text-ctp-text border border-surface-1 placeholder:text-ctp-overlay1 focus-ring"
          placeholder="Enter a URL"
          data-testid="canvas-browser-address"
        />
        <ToolbarButton
          label="Toggle DevTools"
          d="M16 18l6-6-6-6M8 6l-6 6 6 6"
          onClick={toggleDevTools}
        />
      </div>

      {error && (
        <div className="px-3 py-1.5 border-b border-surface-0 text-xs text-ctp-error flex-shrink-0" role="alert">
          {error}
        </div>
      )}

      {/* Webview content */}
      <div className="flex-1 min-h-0 bg-white">
        {webviewSrc ? (
          <BrowserWebview webviewRef={webviewRef} src={webviewSrc} />
        ) : (
          <EmptyState title="Enter a URL above to browse" compact />
        )}
      </div>
    </div>
  );
}

/** A 28px icon button with a tooltip and an accessible name. */
function ToolbarButton({ label, d, onClick }: { label: string; d: string; onClick: () => void }) {
  return (
    <Tooltip content={label}>
      <Button
        kind="quiet"
        aria-label={label}
        onClick={onClick}
        icon={(
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={d} />
          </svg>
        )}
      />
    </Tooltip>
  );
}
