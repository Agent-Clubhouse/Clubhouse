import { useMemo } from 'react';
import { PluginContentView, PluginErrorBoundary } from '../panels/PluginContentView';
import { usePluginStore } from '../plugins/plugin-store';
import { getActiveContext } from '../plugins/plugin-loader';
import { createPluginAPI } from '../plugins/plugin-api-factory';
import { PluginAPIProvider } from '../plugins/plugin-context';
import { useProjectStore } from '../stores/projectStore';
import type { LegacyPluginTab } from './pluginTabSurfaces';

function LegacySidebar({ tab }: { tab: LegacyPluginTab }) {
  const mod = usePluginStore(s => s.modules[tab.id]);
  const entry = usePluginStore(s => s.plugins[tab.id]);
  const revision = usePluginStore(s => s.contextRevision);
  const projectId = useProjectStore(s => s.activeProjectId);
  const ctx = getActiveContext(tab.id, tab.mode === 'app' ? undefined : projectId ?? undefined);
  const api = useMemo(() => ctx ? createPluginAPI(ctx, tab.mode, entry?.manifest) : null, [ctx, tab.mode, entry?.manifest, revision]);
  const Sidebar = mod?.SidebarPanel;
  return Sidebar && api ? <div className="max-h-[40%] overflow-auto border-b border-surface-0">
    <PluginErrorBoundary pluginId={tab.id}><PluginAPIProvider api={api}><Sidebar api={api} /></PluginAPIProvider></PluginErrorBoundary>
  </div> : null;
}
export function LegacyPluginSurface({ tab }: { tab: LegacyPluginTab }) {
  return <div className="h-full min-h-0 flex flex-col" data-testid={`legacy-plugin-surface-${tab.id}`}>
    <LegacySidebar tab={tab} />
    <div className="flex-1 min-h-0"><PluginContentView pluginId={tab.id} mode={tab.mode} /></div>
  </div>;
}
