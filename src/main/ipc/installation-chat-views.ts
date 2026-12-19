import { BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { getAgentRuntime } from '../services/agent-runtime';
import type { ChatEventListener, InstallationOutput, InstallationTerminalOrigin, InstallationTerminalState } from '../services/agent-runtime/chat-event-bus';
import { createStatusBridge } from '../services/agent-runtime/chat-status-bridge';
import { handleChatEventForCheckpoints } from '../services/agent-runtime/checkpoint-tracker';
import { isHostSender } from './host-sender';

interface View {
  agentId: string;
  id: number;
}

function bindWindow(event: IpcMainEvent | IpcMainInvokeEvent, window: BrowserWindow) {
  const { sender, senderFrame } = event;
  const views = new Map<number, View>();
  // The document's store can outlive its last view (including while History
  // is open). Remember only which agents may need a read, never a delivery.
  const scopedCaches = new Set<string>();
  const current = () => {
    try {
      return !window.isDestroyed() && !sender.isDestroyed() && window.webContents === sender
        && BrowserWindow.fromWebContents(sender) === window && senderFrame === sender.mainFrame && isHostSender(event);
    } catch { return false; } // telemetry-exempt: a detached frame loses delivery.
  };
  const retire = () => {
    views.clear();
    scopedCaches.clear();
    windows.delete(sender);
    sender.off('destroyed', retire);
    sender.off('render-process-gone', retire);
    sender.off('did-start-navigation', navigate);
  };
  const navigate = (details: unknown, _url?: unknown, inPlace?: boolean, main?: boolean) => {
    const navigation = (details ?? {}) as { isMainFrame?: boolean; isSameDocument?: boolean };
    if ((navigation.isMainFrame ?? main) !== false && !(navigation.isSameDocument ?? inPlace)) retire();
  };
  sender.once('destroyed', retire);
  sender.once('render-process-gone', retire);
  sender.on('did-start-navigation', navigate);
  return { views, scopedCaches, current, retire };
}

const windows = new Map<WebContents, ReturnType<typeof bindWindow>>();
const scopedSessions = new WeakMap<object, string>();

/** Called only after host validation. The renderer cannot name a destination window or frame. */
export function setChatView(event: IpcMainEvent | IpcMainInvokeEvent, agentId: string, id: number, mounted: boolean): boolean {
  const { sender } = event;
  const window = BrowserWindow.fromWebContents(sender);
  if (!window || window.webContents !== sender || agentId.startsWith('remote||')) return false;
  let scope = windows.get(sender);
  if (scope && !scope.current()) {
    scope.retire();
    scope = undefined;
  }
  if (!mounted) {
    if (scope?.views.get(id)?.agentId === agentId) scope.views.delete(id);
    if (scope && !scope.views.size && !scope.scopedCaches.size) scope.retire();
    return false;
  }
  // A cached transcript may need a fresh read. This hint never conveys an event or grants delivery.
  const runtime = getAgentRuntime(agentId);
  const refresh = !!runtime && scopedSessions.has(runtime) && scopedSessions.get(runtime) === runtime.getSessionId?.();
  if (!scope) {
    scope = bindWindow(event, window);
    windows.set(sender, scope);
  }
  // Object identity prevents a remount, even with a reused id, inheriting a pending delivery.
  scope.views.set(id, { agentId, id });
  if (refresh) scope.scopedCaches.add(agentId);
  // Retirement removes the live hint even if no view was mounted to hear it.
  // Only this document's previously scoped cache needs a final reconciliation.
  return refresh || scope.scopedCaches.delete(agentId);
}

/** Freeze only app main frames with a mounted local ChatView for this agent. No window fallback. */
function captureWindows(agentId: string) {
  return [...windows].flatMap(([sender, scope]) => {
    const matches = [...scope.views.values()].filter(view => view.agentId === agentId);
    const mounted = () => matches.some(view => scope.views.get(view.id) === view) && scope.current();
    return mounted() ? [{ sender, mounted, scopedCaches: scope.scopedCaches }] : [];
  });
}

function originalRuntime(origin: InstallationTerminalOrigin) {
  const { agentId, sessionId, generation } = origin;
  if (!agentId || !sessionId || !Number.isSafeInteger(generation)) return;
  const runtime = getAgentRuntime(agentId);
  return runtime?.kind === 'chat' && runtime.agentId === agentId && origin.isRuntime(runtime)
    && runtime.getSessionId?.() === sessionId && 'getRuntimeGeneration' in runtime
    && typeof runtime.getRuntimeGeneration === 'function' && runtime.getRuntimeGeneration() === generation ? runtime : undefined;
}

/** No ChatEvent, hook, checkpoint, timestamp or content crosses this boundary after retirement. */
export function captureDesktopTerminal(origin: InstallationTerminalOrigin) {
  const runtime = originalRuntime(origin);
  if (!runtime || runtime.isRunning()) return;
  scopedSessions.delete(runtime);
  const audience = captureWindows(origin.agentId);
  return (state: InstallationTerminalState) => {
    for (const { sender, mounted } of audience) {
      try {
        if (mounted() && originalRuntime(origin) === runtime && !runtime.isRunning()) {
          sender.send(IPC.CHAT.VIEW_TERMINAL, origin.agentId, state);
        }
      } catch { /* telemetry-exempt: a lost desktop has no other destination. */ }
    }
  };
}

export function captureDesktopChat(origin: InstallationOutput): ChatEventListener | undefined {
  const { agentId, sessionId } = origin;
  const runtime = originalRuntime(origin);
  if (!runtime) return;
  const live = () => originalRuntime(origin) === runtime && runtime.isRunning() && !origin.stale();
  if (!live()) return;
  scopedSessions.set(runtime, sessionId);
  const audience = captureWindows(agentId);
  return event => {
    if (event.agentId !== agentId || event.sessionId !== sessionId || !live()) return;
    for (const { sender, mounted, scopedCaches } of audience) {
      try {
        // All views in a window share one chat store. Send once while an original mount remains.
        const current = () => mounted() && live();
        if (!current()) continue;
        // A view can be mounted before the first scoped event establishes the live hint.
        scopedCaches.add(agentId);
        sender.send(IPC.CHAT.EVENT, event);
        // Event-local bridge: retain no tool names after delivery. Never feed Annex's
        // hook cache, global broadcast observers or a delayed window batch.
        if (current()) createStatusBridge((_id, hook) => {
          if (current()) sender.send(IPC.AGENT.HOOK_EVENT, agentId, hook);
        })(event);
      } catch { /* telemetry-exempt: a failed window send can contain private chat data. */ }
    }
    if (live()) handleChatEventForCheckpoints(event);
  };
}
