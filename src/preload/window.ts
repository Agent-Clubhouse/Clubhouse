import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { CanvasPopoutReveal, CanvasPopoutRevealResult } from '../shared/canvas-index-types';

export const window = {
  window: {
  createPopout: (params: { type: 'agent' | 'canvas'; agentId?: string; canvasId?: string; projectId?: string; title?: string }) =>
    ipcRenderer.invoke(IPC.WINDOW.CREATE_POPOUT, params),
  closePopout: (windowId: number) =>
    ipcRenderer.invoke(IPC.WINDOW.CLOSE_POPOUT, windowId),
  listPopouts: () =>
    ipcRenderer.invoke(IPC.WINDOW.LIST_POPOUTS),
  isPopout: () => process.argv.some((a: string) => a.startsWith('--popout-type=')),
  getPopoutParams: (): { type: string; agentId?: string; canvasId?: string; projectId?: string; title?: string } | null => {
    const typeArg = process.argv.find((a: string) => a.startsWith('--popout-type='));
    if (!typeArg) return null;
    const type = typeArg.split('=')[1];
    const agentArg = process.argv.find((a: string) => a.startsWith('--popout-agent-id='));
    const canvasArg = process.argv.find((a: string) => a.startsWith('--popout-canvas-id='));
    const projectArg = process.argv.find((a: string) => a.startsWith('--popout-project-id='));
    const titleArg = process.argv.find((a: string) => a.startsWith('--popout-title='));
    let title: string | undefined;
    try { title = titleArg ? decodeURIComponent(titleArg.slice('--popout-title='.length)) : undefined; } catch { title = undefined; }
    return {
      type,
      agentId: agentArg?.split('=')[1],
      canvasId: canvasArg?.split('=')[1],
      projectId: projectArg?.split('=')[1],
      title,
    };
  },
  focusMain: (agentId?: string, target?: string) =>
    target ? ipcRenderer.invoke(IPC.WINDOW.FOCUS_MAIN, agentId, target) : ipcRenderer.invoke(IPC.WINDOW.FOCUS_MAIN, agentId),
  onNavigateToAgent: subscription<[agentId: string, target?: string]>(IPC.WINDOW.NAVIGATE_TO_AGENT),
  getAgentState: (): Promise<{
    agents: Record<string, unknown>;
    agentDetailedStatus: Record<string, unknown>;
    agentIcons: Record<string, string>;
  }> =>
    ipcRenderer.invoke(IPC.WINDOW.GET_AGENT_STATE),
  onRequestAgentState: subscription<[requestId: string]>(IPC.WINDOW.REQUEST_AGENT_STATE),
  respondAgentState: (requestId: string, state: {
    agents: Record<string, unknown>;
    agentDetailedStatus: Record<string, unknown>;
    agentIcons: Record<string, string>;
  }) =>
    ipcRenderer.send(IPC.WINDOW.AGENT_STATE_RESPONSE, requestId, state),
  broadcastAgentState: (state: {
    agents: Record<string, unknown>;
    agentDetailedStatus: Record<string, unknown>;
    agentIcons: Record<string, string>;
  }) =>
    ipcRenderer.send(IPC.WINDOW.AGENT_STATE_CHANGED, state),
  onAgentStateChanged: subscription<[state: {
    agents: Record<string, unknown>;
    agentDetailedStatus: Record<string, unknown>;
    agentIcons: Record<string, string>;
  }]>(IPC.WINDOW.AGENT_STATE_CHANGED),

  // Canvas state sync — leader/follower protocol
  getCanvasState: (canvasId: string, scope: string, projectId?: string): Promise<{
    canvasId: string;
    name: string;
    views: unknown[];
    viewport: { panX: number; panY: number; zoom: number };
    nextZIndex: number;
    zoomedViewId: string | null;
    wireDefinitions?: unknown[];
    zoneWireDefinitions?: unknown[];
  } | null> =>
    ipcRenderer.invoke(IPC.WINDOW.GET_CANVAS_STATE, canvasId, scope, projectId),
  onRequestCanvasState: subscription<[requestId: string, canvasId: string, scope: string, projectId?: string]>(IPC.WINDOW.REQUEST_CANVAS_STATE),
  respondCanvasState: (requestId: string, state: {
    canvasId: string;
    name: string;
    views: unknown[];
    viewport: { panX: number; panY: number; zoom: number };
    nextZIndex: number;
    zoomedViewId: string | null;
  } | null) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_STATE_RESPONSE, requestId, state),
  onCanvasStateChanged: subscription<[state: {
    canvasId: string;
    projectId?: string;
    scope?: string;
    name: string;
    views: unknown[];
    viewport: { panX: number; panY: number; zoom: number };
    nextZIndex: number;
    zoomedViewId: string | null;
    wireDefinitions?: unknown[];
    zoneWireDefinitions?: unknown[];
  }]>(IPC.WINDOW.CANVAS_STATE_CHANGED),
  broadcastCanvasState: (state: {
    canvasId: string;
    name: string;
    views: unknown[];
    viewport: { panX: number; panY: number; zoom: number };
    nextZIndex: number;
    zoomedViewId: string | null;
  }) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_STATE_CHANGED, state),
  sendCanvasMutation: (canvasId: string, scope: string, mutation: unknown, projectId?: string) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_MUTATION, canvasId, scope, mutation, projectId),
  onCanvasMutation: subscription<[canvasId: string, scope: string, mutation: unknown, projectId?: string]>(IPC.WINDOW.REQUEST_CANVAS_MUTATION),
  requestDurableReload: (projectId: string) =>
    ipcRenderer.send(IPC.WINDOW.REQUEST_DURABLE_RELOAD, projectId),
  onRequestDurableReload: subscription<[projectId: string]>(IPC.WINDOW.REQUEST_DURABLE_RELOAD),
  setTitle: (title: string) =>
    ipcRenderer.invoke(IPC.WINDOW.SET_TITLE, title),
  focusPopout: (windowId: number) =>
    ipcRenderer.invoke(IPC.WINDOW.FOCUS_POPOUT, windowId),
  revealCanvasPopout: (request: CanvasPopoutReveal): Promise<CanvasPopoutRevealResult> =>
    ipcRenderer.invoke(IPC.WINDOW.REVEAL_CANVAS_POPOUT, request),
  onCanvasPopoutReveal: subscription<[request: CanvasPopoutReveal]>(IPC.WINDOW.REQUEST_CANVAS_POPOUT_REVEAL),
  canvasPopoutRevealed: (result: CanvasPopoutRevealResult) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_POPOUT_REVEALED, result),
  cancelCanvasPopoutReveal: (requestId: string) =>
    ipcRenderer.send(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL, requestId),
  onCanvasPopoutRevealCanceled: subscription<[requestId: string]>(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL),
  onPopoutsChanged: subscription(IPC.WINDOW.POPOUTS_CHANGED),
  },
};
