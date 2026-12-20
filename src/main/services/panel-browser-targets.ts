import { webContents } from 'electron';
import { panelBrowserTargetId, type PanelBrowserState, type RegisterPanelBrowserTab } from '../../shared/panel-browser';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { registerWebview, unregisterWebview, setBrowserTakenOver, onBrowserActivity } from './clubhouse-mcp/tools/browser-tools';
import { registerPersistedBindingSource } from './persisted-bindings';
import { agentRegistry } from './agent-registry';

interface Target { state: PanelBrowserState; webContentsId: number; active: Set<symbol>; dispose: () => void }
const targets = new Map<string, Target>();
const listeners = new Set<(states: PanelBrowserState[]) => void>();
export function listPanelBrowserState(): PanelBrowserState[] { return [...targets.values()].map(t => ({ ...t.state })); }
function emit(): void { for (const listener of listeners) listener(listPanelBrowserState()); }
export function onPanelBrowserStateChanged(listener: (states: PanelBrowserState[]) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function unregisterPanelBrowserTab(agentId: string, tabId: string): void {
  const id = panelBrowserTargetId(agentId, tabId), target = targets.get(id);
  if (!target) return;
  targets.delete(id);
  target.dispose();
  unregisterWebview(id);
  bindingManager.unbind(agentId, id);
  emit();
}
export function unregisterPanelBrowserAgent(agentId: string): void {
  for (const { state } of [...targets.values()]) if (state.agentId === agentId) unregisterPanelBrowserTab(agentId, state.tabId);
}
export function registerPanelBrowserTab(request: RegisterPanelBrowserTab): PanelBrowserState {
  const { agentId, tabId, webContentsId, label } = request;
  const targetId = panelBrowserTargetId(agentId, tabId);
  if (!Number.isInteger(webContentsId) || webContentsId <= 0 || (label !== undefined && (typeof label !== 'string' || label.length > 256))) throw new Error('Invalid panel Browser registration');
  for (const target of targets.values()) {
    if (target.webContentsId === webContentsId && target.state.targetId !== targetId) throw new Error('Browser guest already belongs to another tab');
  }
  unregisterPanelBrowserTab(agentId, tabId);
  if (!registerWebview(targetId, webContentsId)) throw new Error('Panel Browser webview registration refused');
  const wc = webContents.fromId(webContentsId)!;
  const destroyed = () => unregisterPanelBrowserTab(agentId, tabId);
  const state: PanelBrowserState = { agentId, tabId, targetId, label: label ?? 'Browser', driving: false, takenOver: false, lastActionAt: 0 };
  targets.set(targetId, { state, webContentsId, active: new Set<symbol>(), dispose: () => { wc.removeListener('destroyed', destroyed); } });
  wc.once('destroyed', destroyed);
  bindingManager.bind(agentId, { targetId, targetKind: 'browser', label: state.label });
  emit();
  return { ...state };
}
export function setPanelBrowserTakeOver(agentId: string, tabId: string, takenOver: boolean): void {
  if (typeof takenOver !== 'boolean') throw new Error('Invalid take-over state');
  const id = panelBrowserTargetId(agentId, tabId), target = targets.get(id);
  if (!target) throw new Error('Panel Browser tab not found');
  target.state.takenOver = takenOver;
  if (takenOver) { target.active.clear(); target.state.driving = false; }
  setBrowserTakenOver(id, takenOver);
  emit();
}
/** Install once with the host IPC surface; all tabs remain session scoped. */
let started = false;
export function startPanelBrowserTargets(): void {
  if (started) return;
  started = true;
  registerPersistedBindingSource({ id: 'panel-browser', prune: true, readOnlyCollect: true, collect: async () =>
    [...targets.values()].map(({ state }) => ({ agentId: state.agentId, targetId: state.targetId, targetKind: 'browser' as const, label: state.label })) });
  onBrowserActivity((id, driving, activity) => {
    const target = targets.get(id);
    if (!target) return;
    if (driving) target.active.add(activity);
    else target.active.delete(activity);
    target.state.driving = !target.state.takenOver && target.active.size > 0;
    if (driving) target.state.lastActionAt = Date.now();
    emit();
  });
  agentRegistry.onAuthChange(id => { if (!agentRegistry.get(id)) unregisterPanelBrowserAgent(id); });
}
