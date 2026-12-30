import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { AgentArtifactApi } from '../shared/agent-artifact-types';
/** Trusted app preload only. Never imported by agent-artifact-data.ts. */
export const agentArtifact: AgentArtifactApi = {
  list: audience => audience === undefined
    ? ipcRenderer.invoke(IPC.AGENT_ARTIFACT.LIST)
    : ipcRenderer.invoke(IPC.AGENT_ARTIFACT.LIST, audience),
  open: (id, version) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.OPEN, id, version),
  setBounds: (view, bounds) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.SET_BOUNDS, view, bounds),
  status: view => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.STATUS, view),
  frame: (view, width, height) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.FRAME, view, width, height),
  input: (view, input) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.INPUT, view, input),
  close: view => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.CLOSE, view),
  consent: (view, enabled) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.CONSENT, view, enabled),
  observe: (view, x, y) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.OBSERVE, view, x, y),
  drafts: view => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.DRAFTS, view),
  saveDraft: (view, input) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.SAVE_DRAFT, view, input),
  removeDraft: (view, id, revision) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.REMOVE_DRAFT, view, id, revision),
  previewDraft: (view, id, revision) => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PREVIEW_DRAFT, view, id, revision),
  previewComment: (view, observationToken, comment, options) => options === undefined
    ? ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PREVIEW_COMMENT, view, observationToken, comment)
    : ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PREVIEW_COMMENT, view, observationToken, comment, options),
  previewReply: (view, threadId, comment, options) => options === undefined
    ? ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PREVIEW_REPLY, view, threadId, comment)
    : ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PREVIEW_REPLY, view, threadId, comment, options),
  previewChanges: view => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PREVIEW_CHANGES, view),
  mentionTargets: () => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.MENTION_TARGETS),
  pins: view => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.PINS, view),
  confirm: token => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.CONFIRM, token),
  storage: () => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.STORAGE),
  clear: id => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.CLEAR, id),
  deleteSnapshots: id => ipcRenderer.invoke(IPC.AGENT_ARTIFACT.DELETE_SNAPSHOTS, id),
};
