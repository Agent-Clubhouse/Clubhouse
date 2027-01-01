import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { createScopedStorage } from '../plugins/plugin-api-storage';
import { getProjectCanvasStore, useAppCanvasStore } from '../plugins/builtin/canvas/canvas-stores';
import { pendingCanvasSelection, subscribeCanvasSelection } from '../plugins/builtin/canvas/canvas-hub-selection';
import { isRemoteProjectId } from '../stores/remoteProjectStore';
import { moveListFocus } from '../components/layers';
import { requestCanvasHubSelection } from './canvasHubNavigation';
import { CANVAS_HUB_VIEW_ID } from './coreAppItems';
import { rendererLog } from '../plugins/renderer-logger';
import { switchHost } from './hosts';
import { openAppView } from './openAppView';

interface Board { id: string; name: string }
interface Section { projectId?: string; name: string; boards: Board[]; loading?: boolean; error?: boolean }
const focus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue';
export function openCanvasHub() { openAppView(CANVAS_HUB_VIEW_ID); }
function openCanvas(projectId?: string, canvasId?: string, create = true) {
  const store = projectId ? getProjectCanvasStore(projectId) : useAppCanvasStore;
  const route = projectId ? 'plugin:canvas' : 'plugin:app:canvas';
  const sameView = useUIStore.getState().explorerTab === route && useProjectStore.getState().activeProjectId === (projectId ?? null) && useUIStore.getState().activeHostId === null;
  if (sameView && store.getState().loadError) return;
  switchHost(null);
  if (sameView && store.getState().loaded && !store.getState().loadError) {
    if (canvasId) store.getState().setActiveCanvas(canvasId);
    else if (create || !store.getState().canvases[0]) store.getState().addCanvas();
    else store.getState().setActiveCanvas(store.getState().canvases[0].id);
  }
  useProjectStore.getState().setActiveProject(projectId ?? null);
  useUIStore.getState().setExplorerTab(route, projectId, { canvasNavigation: true });
  if (!sameView || !store.getState().loaded || store.getState().loadError) requestCanvasHubSelection(projectId, canvasId, create);
}
function useSections() {
  const projects = useProjectStore(s => s.projects);
  const [sections, setSections] = useState<Section[]>([]);
  useEffect(() => {
    let cancelled = false;
    const scopes = [{ projectId: undefined as string | undefined, name: 'App canvases', path: undefined as string | undefined },
      ...projects.map(p => ({ projectId: p.id, name: p.displayName || p.name, path: p.path }))];
    setSections(scopes.map(scope => ({ ...scope, boards: [] as Board[], loading: true })));
    const unsubscribes = scopes.map(scope => {
      const store = scope.projectId ? getProjectCanvasStore(scope.projectId) : useAppCanvasStore;
      let revision = 0;
      const refresh = async () => {
        const current = ++revision;
        let section: Section;
        try {
          const state = store.getState();
          const raw = state.loaded && state.dataOrigin === 'local' ? state.canvases
            : await createScopedStorage('canvas', scope.projectId ? 'project-local' : 'global', scope.path).read('canvas-instances');
          const boards = Array.isArray(raw) ? raw.filter((b): b is Board => !!b && typeof b.id === 'string' && typeof b.name === 'string') : [];
          section = { ...scope, boards, loading: false };
        } catch (error) {
          // telemetry-exempt: This read-only inventory logs the failed scope through the renderer logger and displays an inline error.
          rendererLog('canvas', 'error', 'Canvas hub inventory failed', { meta: { error: String(error) } });
          section = { ...scope, boards: [], loading: false, error: true };
        }
        // A live edit or a newer read wins over an older disk response.
        if (!cancelled && current === revision) setSections(previous => previous.map(entry => entry.projectId === scope.projectId ? section : entry));
      };
      const unsubscribe = store.subscribe((state, previous) => {
        if (state.canvases !== previous.canvases || state.loaded !== previous.loaded || state.dataOrigin !== previous.dataOrigin) void refresh();
      });
      void refresh();
      return unsubscribe;
    });
    return () => { cancelled = true; unsubscribes.forEach(unsubscribe => unsubscribe()); };
  }, [projects]);
  return sections;
}
export function CanvasHubView() {
  const all = useSections();
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  // A matching project keeps all its canvases; otherwise only its matching canvases show.
  const sections = !term ? all : all.flatMap(section => {
    if (section.name.toLowerCase().includes(term)) return [section];
    const boards = section.boards.filter(board => board.name.toLowerCase().includes(term));
    return boards.length ? [{ ...section, boards }] : [];
  });
  return <div className="h-full overflow-auto p-6 text-ctp-text" data-testid="canvas-hub">
    <h1 className="text-xl font-semibold">All canvases</h1>
    <p className="mt-1 text-sm text-ctp-subtext0">Open a saved canvas, or start a new one.</p>
    <input type="search" aria-label="Search canvases" placeholder="Search canvases" value={query} onChange={event => setQuery(event.target.value)}
      className={`my-3 w-full max-w-sm h-8 rounded-md border border-surface-1 bg-ctp-crust px-2 text-sm ${focus}`} />
    {all.length === 0 && <p role="status">Loading canvases…</p>}
    {all.length > 0 && sections.length === 0 && <p role="status" className="text-sm">No canvases match.</p>}
    {sections.map(section => <section key={section.projectId ?? 'app'} className="mb-6" aria-label={section.name} aria-busy={section.loading === true}>
      <h2 className="text-base font-semibold border-b border-surface-0 pb-1 mb-1">{section.name}</h2>
      {section.error ? <p role="alert">Canvases could not be read. Reopen the hub to retry.</p> : <>
        {section.loading ? <p role="status">Loading canvases…</p> : section.boards.length === 0 && <>
          <p className="text-sm text-ctp-subtext0">No saved canvases yet.</p>
          <button aria-label={`Open canvas in ${section.name}`} className={`rounded px-2 py-1 text-sm text-ctp-blue ${focus}`} onClick={() => openCanvas(section.projectId, undefined, false)}>Open canvas<span className="sr-only"> in {section.name}</span></button>
        </>}
        <ul>{section.boards.map(board => <li key={board.id}><button className={`flex w-full max-w-sm items-center justify-between gap-3 rounded px-2 py-1 text-left hover:bg-surface-0 ${focus}`} onClick={() => openCanvas(section.projectId, board.id)}><span className="truncate">{board.name}</span><span aria-hidden="true" className="text-xs text-ctp-blue">Open</span></button></li>)}</ul>
        <button disabled={section.loading} className={`rounded px-2 py-1 text-sm text-ctp-blue ${focus}`} onClick={() => openCanvas(section.projectId)}>New canvas<span className="sr-only"> in {section.name}</span></button>
      </>}
    </section>)}
  </div>;
}
export function CanvasSwitcher() {
  const explorerTab = useUIStore(s => s.explorerTab);
  const activeProjectId = useProjectStore(s => s.activeProjectId);
  const projectId = explorerTab === 'plugin:app:canvas' ? undefined : activeProjectId;
  const store = projectId ? getProjectCanvasStore(projectId) : useAppCanvasStore;
  const sections = useSections();
  const activeHostId = useUIStore(s => s.activeHostId);
  const selection = useSyncExternalStore(subscribeCanvasSelection, pendingCanvasSelection);
  const opening = selection && selection.projectId === (projectId ?? undefined) ? selection : null;
  // The store outlives its panel, so until this board's own data is in, its active canvas is the last visit's.
  const origin = (projectId ? isRemoteProjectId(projectId) : !!activeHostId) ? 'remote' : 'local';
  const shownName = store(s => {
    if (s.loadError) return 'Canvas';
    if (opening) return opening.canvasId ? s.canvases.find(c => c.id === opening.canvasId)?.name ?? null : null;
    if (!s.loaded || s.dataOrigin !== origin) return null;
    return s.canvases.find(c => c.id === s.activeCanvasId)?.name ?? 'Canvas';
  });
  const target = opening?.canvasId
    ? sections.find(s => s.projectId === opening.projectId)?.boards.find(b => b.id === opening.canvasId)?.name : undefined;
  const loading = shownName === null && !target;
  const name = target ?? shownName ?? 'Loading canvas…';
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); }, [open]);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  return <div ref={root} className="relative no-drag" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }} onKeyDown={e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      if (!open) { setOpen(true); return; }
      moveListFocus(e, [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]);
    }
  }}>
    <button ref={trigger} aria-label={`Switch canvas: ${name}`} aria-busy={loading || undefined} aria-haspopup="menu" aria-expanded={open} className={`rounded px-2 py-1 ${focus}`} onClick={() => setOpen(!open)}>{name} ▾</button>
    {open && <div role="menu" aria-label="Canvases" className="absolute right-0 top-8 z-dropdown max-h-96 overflow-auto min-w-[240px] bg-ctp-mantle border border-surface-1 rounded shadow-xl p-1">
      <button role="menuitem" className={`block w-full text-left p-2 ${focus}`} onClick={() => { close(); openCanvasHub(); }}>All canvases</button>
      <button role="menuitem" className={`block w-full text-left p-2 ${focus}`} onClick={() => { close(); openCanvas(projectId ?? undefined); }}>New canvas</button>
      {sections.flatMap(s => s.boards.map(b => <button role="menuitem" key={`${s.projectId}:${b.id}`} className={`block w-full text-left p-2 ${focus}`} onClick={() => { close(); openCanvas(s.projectId, b.id); }}>{s.name} / {b.name}</button>))}
    </div>}
  </div>;
}
