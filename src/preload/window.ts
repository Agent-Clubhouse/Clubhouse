import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { CanvasPopoutReveal, CanvasPopoutRevealResult } from '../shared/canvas-index-types';
import type { AgentStateSnapshot, CanvasStateSnapshot, PopoutParams } from '../shared/types';

export const window = {
  window: {
  createPopout: request<[params: PopoutParams]>(IPC.WINDOW.CREATE_POPOUT, 1),
  closePopout: request<[windowId: number]>(IPC.WINDOW.CLOSE_POPOUT, 1),
  listPopouts: request<[]>(IPC.WINDOW.LIST_POPOUTS, 0),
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
    try { title = titleArg ? decodeURIComponent(titleArg.slice('--popout-title='.length)) : undefined; } catch { /* telemetry-exempt: a malformed popout title argument just leaves the window untitled. */ title = undefined; }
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
  getAgentState: request<[], AgentStateSnapshot>(IPC.WINDOW.GET_AGENT_STATE, 0),
  onRequestAgentState: subscription<[requestId: string]>(IPC.WINDOW.REQUEST_AGENT_STATE),
  respondAgentState: (requestId: string, state: AgentStateSnapshot) =>
    ipcRenderer.send(IPC.WINDOW.AGENT_STATE_RESPONSE, requestId, state),
  broadcastAgentState: (state: AgentStateSnapshot) =>
    ipcRenderer.send(IPC.WINDOW.AGENT_STATE_CHANGED, state),
  onAgentStateChanged: subscription<[state: AgentStateSnapshot]>(IPC.WINDOW.AGENT_STATE_CHANGED),

  // Canvas state sync — leader/follower protocol
  getCanvasState: request<[canvasId: string, scope: string, projectId?: string], CanvasStateSnapshot | null>(IPC.WINDOW.GET_CANVAS_STATE, 3),
  onRequestCanvasState: subscription<[requestId: string, canvasId: string, scope: string, projectId?: string]>(IPC.WINDOW.REQUEST_CANVAS_STATE),
  respondCanvasState: (requestId: string, state: CanvasStateSnapshot | null) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_STATE_RESPONSE, requestId, state),
  onCanvasStateChanged: subscription<[state: CanvasStateSnapshot]>(IPC.WINDOW.CANVAS_STATE_CHANGED),
  broadcastCanvasState: (state: CanvasStateSnapshot) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_STATE_CHANGED, state),
  sendCanvasMutation: (canvasId: string, scope: string, mutation: unknown, projectId?: string) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_MUTATION, canvasId, scope, mutation, projectId),
  onCanvasMutation: subscription<[canvasId: string, scope: string, mutation: unknown, projectId?: string]>(IPC.WINDOW.REQUEST_CANVAS_MUTATION),
  requestDurableReload: (projectId: string) =>
    ipcRenderer.send(IPC.WINDOW.REQUEST_DURABLE_RELOAD, projectId),
  onRequestDurableReload: subscription<[projectId: string]>(IPC.WINDOW.REQUEST_DURABLE_RELOAD),
  focusPopout: request<[windowId: number]>(IPC.WINDOW.FOCUS_POPOUT, 1),
  revealCanvasPopout: request<[request: CanvasPopoutReveal], CanvasPopoutRevealResult>(IPC.WINDOW.REVEAL_CANVAS_POPOUT, 1),
  onCanvasPopoutReveal: subscription<[request: CanvasPopoutReveal]>(IPC.WINDOW.REQUEST_CANVAS_POPOUT_REVEAL),
  canvasPopoutRevealed: (result: CanvasPopoutRevealResult) =>
    ipcRenderer.send(IPC.WINDOW.CANVAS_POPOUT_REVEALED, result),
  cancelCanvasPopoutReveal: (requestId: string) =>
    ipcRenderer.send(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL, requestId),
  onCanvasPopoutRevealCanceled: subscription<[requestId: string]>(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL),
  onPopoutsChanged: subscription(IPC.WINDOW.POPOUTS_CHANGED),
  },
};
