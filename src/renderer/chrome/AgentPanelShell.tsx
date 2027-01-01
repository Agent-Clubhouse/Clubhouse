import { useAgentPanelMcpSync } from './useAgentPanelMcpSync';
import { usePluginStore } from '../plugins/plugin-store';
import { usePluginUpdateStore } from '../stores/pluginUpdateStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { isRemoteProjectId, namespacedProjectId, parseNamespacedId } from '../stores/remoteProjectStore';
import { useProjectStore } from '../stores/projectStore';
import { useLegacyPluginTabs } from './pluginTabSurfaces';
import { LegacyPluginSurface } from './LegacyPluginSurface';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { hasOpenModal, isInLayerPortal, isTopModal, pushModal, removeModal } from '../components/layers';
import { Toggle } from '../components/Toggle';
import { FilePreviewRailWidth } from '../components/FilePreviewPanel.layout';
import { useFilePreviewStore } from '../stores/filePreviewStore';
import { AgentPanelRail, SURFACE_LABELS } from './AgentPanelRail';
import { DEFAULT_PANEL, clampPanelSurface, panelSurfaceAllowed, panelScopeKey, setAgentPanelSheetToken, useAgentPanelStore, type AgentPanelScope, type AgentPanelState, type PanelSurface } from './agentPanelStore';
import { AgentPanelFilesSurface } from './AgentPanelFilesSurface';
import { AgentPanelTerminalSurface } from './AgentPanelTerminalSurface';
import { AgentPanelArtifactsSurface } from './AgentPanelArtifactsSurface';
import { AgentPanelBrowserSurface } from './AgentPanelBrowserSurface';
import { AgentPanelChangesSurface } from './AgentPanelChangesSurface';
import { useAgentPanelEditBridge } from './agentPanelChatBridge';
import { panelButton, panelField } from './agentPanelStyles';

export const PANEL_MIN = 280;
export const CHAT_MIN = 320;
export const RAIL_WIDTH = 40;
export const DIVIDER_WIDTH = 6;
export function panelGeometry(available: number, preferred: number) {
  const max = Math.max(PANEL_MIN, available - RAIL_WIDTH - DIVIDER_WIDTH - CHAT_MIN);
  return { canSplit: available >= RAIL_WIDTH + DIVIDER_WIDTH + CHAT_MIN + PANEL_MIN,
    width: Math.min(Math.max(PANEL_MIN, preferred), max), max };
}
const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/** Loader IDs use the current routing alias. Saved selections use the pinned host and original project ID. */
function usePanelPluginProject(scope: AgentPanelScope | null) {
  const active = useProjectStore(s => scope && !scope.allowedSurfaces ? s.activeProjectId : null);
  const remote = active ? parseNamespacedId(active) : null;
  const satellite = useAnnexClientStore(s => remote ? s.satellites.find(host => host.id === remote.satelliteId) : undefined);
  const local = scope?.hostId === 'local' && !isRemoteProjectId(scope.projectId);
  const pinned = satellite?.fingerprint && `remote:${satellite.fingerprint.toLowerCase()}` === scope?.hostId;
  const projectId = local ? scope.projectId : pinned ? namespacedProjectId(satellite.id, scope.projectId) : null;
  return { projectId: projectId === active ? projectId : null, generation: satellite?.connectionGeneration };
}

/** Stable chat position: opening, resizing or expanding never unmounts the composer. */
export function AgentPanelShell({ scope, children, preview, previewOpen }: {
  scope: AgentPanelScope | null; children: ReactNode; preview?: ReactNode; previewOpen?: boolean;
}) {
  useAgentPanelEditBridge(scope);
  useAgentPanelMcpSync(scope);
  const { projectId, generation } = usePanelPluginProject(scope);
  const pluginTabs = useLegacyPluginTabs(projectId)
    .filter(tab => projectId && tab.layout === 'sidebar-content');
  const root = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const sheetToken = useRef<symbol | null>(null);
  const [available, setAvailable] = useState(0);
  const key = scope ? panelScopeKey(scope) : null;
  const hasPreview = useFilePreviewStore(s => s.target !== null);
  const previewShown = useFilePreviewStore(s => s.visible);
  const savedState = useAgentPanelStore(s => key ? s.panels[key] ?? DEFAULT_PANEL : DEFAULT_PANEL);
  // Clamp during render as well as in the store: persisted/queued state must never mount a forbidden surface.
  const pluginTab = pluginTabs.find(tab => savedState.surface === `plugin:${tab.id}`);
  const pluginId = savedState.surface.startsWith('plugin:') ? savedState.surface.slice('plugin:'.length) : null;
  const missing = !!pluginId && !pluginTab;
  const surface = clampPanelSurface(scope, missing ? 'files' : savedState.surface);
  // Never erase a saved selection just because startup or a hot reload is still in progress.
  const starting = usePluginStore(s => {
    if (!missing) return false;
    if (!projectId || !s.projectEnabled[projectId]) return true;
    // Switching projects stops the previous context before starting the next one.
    const entry = s.plugins[pluginId];
    return (entry?.status === 'registered' || entry?.status === 'deactivated') && s.appEnabled.includes(pluginId)
      && (entry.manifest.scope !== 'project' || s.projectEnabled[projectId].includes(pluginId));
  });
  const updating = usePluginUpdateStore(s => missing && !!s.updating[pluginId]);
  const state = surface === savedState.surface ? savedState : { ...savedState, surface };
  // A background open (Follow off) needs its guest registered before anyone visits Browser.
  const liveBrowserTabs = useAgentPanelStore(s => key ? s.liveBrowserTabs[key] : undefined);
  // Leaving a scope drops its requests, so returning with the panel closed loads nothing.
  useLayoutEffect(() => key ? () => useAgentPanelStore.getState().releaseBrowserMounts(key) : undefined, [key]);
  useLayoutEffect(() => {
    if (!scope || surface === savedState.surface || (!scope.allowedSurfaces && (starting || updating))) return;
    useAgentPanelStore.getState().update(scope, { surface });
  }, [scope, surface, savedState.surface, starting, updating]);
  const { canSplit, width, max } = panelGeometry(available + RAIL_WIDTH, state.width);
  const visible = !!scope && state.open;
  const overlay = !canSplit || state.sheet;
  const expanded = visible && state.expanded;
  const modal = visible && overlay && !expanded && !previewOpen;
  const currentMode = useRef({ visible, key, modal, previewOpen });
  currentMode.current = { visible, key, modal, previewOpen };
  const patch = (value: Partial<AgentPanelState>) => {
    if (scope) useAgentPanelStore.getState().update(scope, value);
  };
  const close = () => patch({ open: false });
  const closeRef = useRef(close);
  closeRef.current = close;
  const toggleSurface = (next: PanelSurface) => {
    const file = useFilePreviewStore.getState();
    // A preview drawn over the page would cover the surface just picked: put it away instead.
    if (file.target && file.visible && file.drawer) {
      file.toggle();
      if (state.open && state.surface === next) return;
    }
    useAgentPanelStore.getState().toggle(scope!, next);
  };

  // Mounting a Terminal spawns its shells and mounting the Browser loads its pages, so wait until
  // the surface is shown for this scope. It then stays mounted until the scope changes.
  const [visited, setVisited] = useState<{ key: string | null; surfaces: readonly PanelSurface[] }>({ key: null, surfaces: [] });
  useLayoutEffect(() => {
    setVisited(current => {
      const surfaces = current.key === key ? current.surfaces : [];
      if (visible && !surfaces.includes(state.surface)) return { key, surfaces: [...surfaces, state.surface] };
      return current.key === key ? current : { key, surfaces };
    });
  }, [key, visible, state.surface]);
  const hasShown = (surface: PanelSurface) => (visible && state.surface === surface)
    || (visited.key === key && visited.surfaces.includes(surface));

  useLayoutEffect(() => {
    const el = workspace.current;
    if (!el) return;
    const measure = () => setAvailable(el.clientWidth);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(el);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  useLayoutEffect(() => {
    useAgentPanelStore.getState().setActiveScope(scope);
    return () => useAgentPanelStore.getState().setActiveScope(null);
  }, [scope]);

  // If a focused plugin control or rail button (Preview's goes with its file) disappears, keep keyboard
  // navigation in the shell. Leave chat and any nested dialog's focus alone.
  const pluginFocus = useRef<HTMLElement | null>(null);
  const firstRailButton = () => root.current?.querySelector<HTMLElement>('[aria-controls="agent-panel"]');
  useLayoutEffect(() => {
    const focused = pluginFocus.current;
    if (!focused || focused.isConnected) return;
    pluginFocus.current = null;
    if (!scope || document.activeElement !== document.body || (hasOpenModal() && (!sheetToken.current || !isTopModal(sheetToken.current)))) return;
    const target = visible && panel.current?.querySelector<HTMLElement>(focusable);
    (target || firstRailButton())?.focus();
  });

  // Opening/closing the panel has its own return target. Responsive changes
  // must not restore that opener before capturing focus from the chat.
  useEffect(() => {
    if (!visible) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!state.backgroundOpen && state.follow && !currentMode.current.modal && !hasOpenModal()) panel.current?.querySelector<HTMLElement>(focusable)?.focus();
    return () => {
      const mayRestore = sheetToken.current ? isTopModal(sheetToken.current) : !hasOpenModal();
      if (mayRestore && previousFocus?.isConnected && !previousFocus.closest('[hidden], [inert]')) previousFocus.focus();
      else if (mayRestore && previousFocus?.matches('[aria-controls="agent-panel"]')) firstRailButton()?.focus();
    };
  }, [visible, key]);
  useEffect(() => {
    if (!modal) return;
    const token = Symbol('agent-panel-sheet');
    // A resize can make this modal while a dialog is already open above it.
    pushModal(token, 'base');
    sheetToken.current = token;
    setAgentPanelSheetToken(token);
    const previousFocus = isTopModal(token) && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Hiding the preview that covered this sheet leaves focus on its rail item, so pressing it again shows the preview.
    if (!state.backgroundOpen && previousFocus && !previousFocus.closest('[data-file-preview-toggle]') && !panel.current?.contains(previousFocus)) panel.current?.querySelector<HTMLElement>(focusable)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (!isTopModal(token) || event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); return; }
      if (event.key !== 'Tab' || !panel.current || isInLayerPortal(document.activeElement)) return;
      const controls = Array.from(panel.current.querySelectorAll<HTMLElement>(focusable)).filter(el => !el.closest('[hidden], [inert]'));
      const first = controls[0], last = controls[controls.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !panel.current.contains(document.activeElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !panel.current.contains(document.activeElement))) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      const mayRestore = isTopModal(token);
      document.removeEventListener('keydown', onKey);
      removeModal(token);
      sheetToken.current = null;
      setAgentPanelSheetToken(null);
      // Leaving modal mode returns focus to chat; closing the whole panel uses
      // its original opener above. A nested dialog always retains its focus, and so
      // does a file preview that has just taken over from the sheet.
      if (mayRestore && !currentMode.current.previewOpen && currentMode.current.visible && currentMode.current.key === key
        && previousFocus?.isConnected && !previousFocus.closest('[hidden], [inert]')) previousFocus.focus();
    };
  }, [modal, key]);

  const artifacts = state.surface === 'artifacts';
  const tabs = artifacts ? undefined : state.innerTabs[state.surface];
  const tabSurface = state.surface === 'terminal' || state.surface === 'browser' ? state.surface : null;
  // Remote browser streaming is unavailable, so a remote agent cannot add Browser tabs.
  const canAddTab = tabSurface === 'terminal' || (tabSurface === 'browser' && scope?.hostId === 'local');
  const fileTab = state.innerTabs.files?.tabs.find(tab => tab.id === state.innerTabs.files?.activeTab);
  const label = pluginTab?.label ?? SURFACE_LABELS[state.surface] ?? 'Files';
  const resize = (value: number) => patch({ width: Math.round(Math.max(PANEL_MIN, Math.min(max, value))) });
  const showTab = (id: string) => {
    if (state.surface === 'files') useAgentPanelStore.getState().openFile(scope!, id);
    else patch({ innerTabs: { ...state.innerTabs, [state.surface]: { ...tabs!, activeTab: id } } });
  };
  return <div ref={root} className="relative flex h-full min-w-0 min-h-0" data-testid="agent-panel-shell"
    onFocusCapture={event => {
      const el = event.target;
      pluginFocus.current = el.closest('[data-plugin-surface], [data-file-preview-toggle]') ? el : null;
    }}>
    <div ref={workspace} className="relative flex flex-1 min-w-0 min-h-0">
    <div className="flex-1 min-w-0 min-h-0" hidden={expanded} inert={visible && (overlay || expanded) ? true : undefined}>{children}</div>
    {visible && !overlay && !expanded && <div role="separator" tabIndex={0} aria-label="Resize agent panel" aria-orientation="vertical"
      aria-valuemin={PANEL_MIN} aria-valuemax={max} aria-valuenow={width}
      className={`w-[6px] flex-shrink-0 cursor-col-resize ${artifacts ? 'bg-ctp-base' : 'bg-surface-0'} focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue touch-none`}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        resize(event.key === 'Home' ? PANEL_MIN : event.key === 'End' ? max : width + (event.key === 'ArrowLeft' ? 20 : -20));
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const bounds = workspace.current?.getBoundingClientRect();
        if (bounds) resize(bounds.right - event.clientX);
      }}
      onPointerUp={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      }} />}
    {/* The sheet stays inside the measured workspace, clear of the preview and rail. */}
    <section ref={panel} id="agent-panel" role={modal ? 'dialog' : 'region'} aria-label={`${label} panel`} aria-modal={modal || undefined}
      hidden={!visible} inert={!visible ? true : undefined} data-testid="agent-panel" data-mode={expanded ? 'expanded' : overlay ? 'sheet' : 'split'}
      className={`min-w-0 min-h-0 flex-col bg-ctp-base border-l ${artifacts ? 'border-surface-0' : 'border-surface-1'} ${visible ? 'flex' : ''} ${overlay && !expanded ? 'absolute inset-y-0 right-0 z-20 shadow-xl' : ''} ${expanded ? 'flex-1' : 'flex-shrink-0'}`}
      style={expanded ? undefined : { width: overlay ? Math.min(width, available) : width }}>
      {!artifacts && <div className="flex flex-wrap items-center gap-1 px-2 py-1.5 border-b border-surface-0 bg-ctp-mantle text-xs">
        <strong className="mr-auto pl-1 truncate">{label}</strong>
        {state.surface !== 'changes' && state.surface !== 'terminal' && <label className="inline-flex items-center gap-1.5 px-1 py-1 text-ctp-subtext0"><Toggle aria-label="Follow" checked={state.surface === 'files' ? fileTab?.follow ?? state.follow : state.follow}
          onChange={follow => state.surface === 'files' ? useAgentPanelStore.getState().setFileFollow(scope!, follow) : patch({ follow })} /> Follow</label>}
        {state.surface === 'changes' && <label className="inline-flex items-center gap-1.5 px-1 text-ctp-subtext0">Scope <select aria-label="Changes scope" className={panelField} value={state.changesScope ?? 'uncommitted'}
          onChange={event => patch({ changesScope: event.target.value as AgentPanelState['changesScope'] })}>
          <option value="uncommitted">Uncommitted</option><option value="branch">Branch</option><option value="turn">Last turn</option>
        </select></label>}
        <button type="button" className={`${panelButton} ${expanded ? 'bg-surface-0' : ''}`} aria-label={expanded ? 'Restore chat and panel' : 'Expand panel'} aria-pressed={expanded}
          onClick={() => patch({ expanded: !state.expanded })}>{expanded ? 'Restore' : 'Expand'}</button>
        <button type="button" className={`${panelButton} ${!overlay ? 'bg-surface-0' : ''}`} aria-label="Pin panel beside chat" aria-pressed={!overlay}
          disabled={!canSplit} title={!canSplit ? 'Widen the chat area to fit a panel beside chat' : overlay ? 'Pin beside chat' : 'Show as sheet'}
          onClick={() => patch({ sheet: !overlay, expanded: false })}>Pin</button>
        <button type="button" className={panelButton} aria-label="Close panel" onClick={close}>Close</button>
      </div>}
      {!!tabs?.tabs.length && <div role="tablist" aria-label={`${label} tabs`} className="flex items-center gap-1 px-2 py-1 border-b border-surface-0 overflow-x-auto text-xs">
        {tabs.tabs.map(tab => <div key={tab.id} role="presentation" className={`flex flex-shrink-0 items-center rounded border ${tabs?.activeTab === tab.id ? 'bg-surface-0 border-surface-1 text-ctp-text' : 'border-transparent text-ctp-subtext0 hover:bg-surface-0'}`}>
          <button type="button" role="tab" id={`agent-panel-tab-${tab.id}`} aria-controls="agent-panel-inner-content" aria-selected={tabs?.activeTab === tab.id}
            tabIndex={tabs?.activeTab === tab.id ? 0 : -1} className="flex items-center gap-1 px-2 py-1 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue"
            onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              const all = tabs?.tabs ?? []; if (!all.length) return;
              event.preventDefault();
              const index = all.findIndex(t => t.id === tab.id);
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length;
              showTab(all[next].id);
              (event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next])?.focus();
            }}
            onClick={() => showTab(tab.id)}>
            <span className="max-w-[180px] truncate">{tab.title}</span>{tab.changed && <span aria-label="New activity"> ●</span>}
          </button>
          {tabSurface && <button type="button" aria-label={`Close ${tab.title}`} className="mr-0.5 px-1 rounded hover:bg-surface-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue" onClick={() => {
            const remaining = tabs!.tabs.filter(t => t.id !== tab.id);
            patch({ innerTabs: { ...state.innerTabs, [tabSurface]: { tabs: remaining, activeTab: tabs!.activeTab === tab.id ? remaining[0]?.id ?? null : tabs!.activeTab } } });
          }}>×</button>}
        </div>)}
        {canAddTab && <button type="button" className={`${panelButton} flex-shrink-0`} aria-label={`New ${label.toLowerCase()} tab`}
          onClick={() => useAgentPanelStore.getState().addTab(scope!, tabSurface!)}>+</button>}
      </div>}
      <div id="agent-panel-inner-content" role={tabs?.activeTab ? 'tabpanel' : undefined} aria-labelledby={tabs?.activeTab ? `agent-panel-tab-${tabs.activeTab}` : undefined} className="flex-1 min-h-0 overflow-auto" data-testid={`agent-panel-surface-${state.surface}`}>
        {visible && pluginTab && projectId && <LegacyPluginSurface key={JSON.stringify([key, projectId, generation, pluginTab.id, pluginTab.mode])} tab={pluginTab} projectId={projectId} />}
        {scope && <>
          {panelSurfaceAllowed(scope, 'files') && <div hidden={state.surface !== 'files'} inert={state.surface !== 'files' ? true : undefined} className="h-full"><AgentPanelFilesSurface key={`files:${key}`} scope={scope} /></div>}
          {panelSurfaceAllowed(scope, 'changes') && <div hidden={state.surface !== 'changes'} inert={state.surface !== 'changes' ? true : undefined} className="h-full"><AgentPanelChangesSurface key={`changes:${key}`} scope={scope} /></div>}
          <div hidden={state.surface !== 'artifacts'} inert={state.surface !== 'artifacts' ? true : undefined} className="h-full"><AgentPanelArtifactsSurface key={`artifacts:${key}`} scope={scope} active={visible && artifacts} overlay={overlay} canSplit={canSplit} /></div>
          {panelSurfaceAllowed(scope, 'terminal') && hasShown('terminal') && <div hidden={state.surface !== 'terminal'} className="h-full"><AgentPanelTerminalSurface key={`terminal:${key}`} scope={scope} /></div>}
          {(hasShown('browser') || !!liveBrowserTabs?.length) && <div hidden={state.surface !== 'browser'} className="h-full"><AgentPanelBrowserSurface key={`browser:${key}`} scope={scope} allowedTabIds={hasShown('browser') ? undefined : liveBrowserTabs} /></div>}
        </>}
      </div>
    </section>
    </div>
    <FilePreviewRailWidth.Provider value={scope ? RAIL_WIDTH : 0}>{preview}</FilePreviewRailWidth.Provider>
    {scope && <AgentPanelRail state={state} allowedSurfaces={scope.allowedSurfaces} pluginTabs={pluginTabs} onToggle={toggleSurface}
      preview={hasPreview ? { shown: previewShown, onToggle: () => useFilePreviewStore.getState().toggle() } : undefined} />}
  </div>;
}
