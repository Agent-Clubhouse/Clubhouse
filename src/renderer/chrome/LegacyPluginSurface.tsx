import { useMemo } from 'react';
import { PluginContentView, PluginErrorBoundary } from '../panels/PluginContentView';
import { usePluginStore } from '../plugins/plugin-store';
import { getActiveContext } from '../plugins/plugin-loader';
import { getContextManifest } from '../plugins/context-manifests';
import { createPluginAPI } from '../plugins/plugin-api-factory';
import { usePluginUpdateStore } from '../stores/pluginUpdateStore';
import { useProjectStore } from '../stores/projectStore';
import type { LegacyPluginTab } from './pluginTabSurfaces';

interface SurfaceProps {
  tab: LegacyPluginTab;
  /** Loader ID, including the satellite namespace for a remote project. */
  projectId: string;
}

function LegacySidebar({ tab, projectId }: SurfaceProps) {
  const mod = usePluginStore(s => s.modules[tab.id]);
  const entry = usePluginStore(s => s.plugins[tab.id]);
  const revision = usePluginStore(s => s.contextRevision);
  const ctx = getActiveContext(tab.id, tab.mode === 'app' ? undefined : projectId);
  const api = useMemo(() => ctx ? createPluginAPI(ctx, tab.mode, getContextManifest(ctx) ?? entry?.manifest) : null, [ctx, tab.mode, entry?.manifest, revision]);
  const Sidebar = mod?.SidebarPanel;
  return Sidebar && api ? <div className="max-h-[40%] overflow-auto border-b border-surface-0">
    <PluginErrorBoundary pluginId={tab.id}><Sidebar api={api} /></PluginErrorBoundary>
  </div> : null;
}
export function LegacyPluginSurface({ tab, projectId }: SurfaceProps) {
  // PluginContentView resolves project mode from the active project. Neither
  // half may render against a different selection, even for a single commit.
  const current = useProjectStore(s => s.activeProjectId === projectId);
  const updating = usePluginUpdateStore(s => !!s.updating[tab.id]);
  if (!current || !projectId) return null;
  return <div className="h-full min-h-0 min-w-0 flex flex-col" data-plugin-surface={tab.id} data-testid={`legacy-plugin-surface-${tab.id}`}>
    {!updating && <LegacySidebar tab={tab} projectId={projectId} />}
    <div className="flex-1 min-h-0"><PluginContentView pluginId={tab.id} mode={tab.mode} /></div>
  </div>;
}
