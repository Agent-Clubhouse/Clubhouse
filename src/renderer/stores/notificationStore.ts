import { create } from 'zustand';
import { NotificationSettings } from '../../shared/types';
import { useAgentStore } from './agentStore';
import { useUIStore } from './uiStore';
import { useProjectStore } from './projectStore';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { useSoundStore, isNotificationSoundOff } from './soundStore';
import { useRemoteProjectStore } from './remoteProjectStore';

/**
 * Helper ownership: an agent with a parent (a helper, quick or durable, here
 * or on a satellite) is its owner's to watch. Its state (a prompt, a turn's
 * end, a failed tool) never notifies the person; its owner gets shoulder taps
 * instead. A deliberate notify_user ('attention') still does.
 */
export function hasParentAgent(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const local = useAgentStore.getState().agents[agentId];
  if (local) return !!local.parentAgentId;
  return !!useRemoteProjectStore.getState().remoteAgents[agentId]?.parentAgentId;
}

export function isAgentVisible(agentId: string, projectId: string): boolean {
  if (!document.hasFocus()) return false;

  const { explorerTab, dispatcherOpen } = useUIStore.getState();
  // The Dispatcher's view covers the pane (#2538), so only its agent is on screen.
  if (dispatcherOpen) return agentId === useDispatcherStore.getState().state?.chatAgentId;

  const { activeProjectId } = useProjectStore.getState();

  // Agent is selected in the agents panel
  if (explorerTab === 'agents' && activeProjectId === projectId) {
    const { activeAgentId } = useAgentStore.getState();
    if (activeAgentId === agentId) return true;
  }

  return false;
}

interface NotificationState {
  settings: NotificationSettings | null;
  loadSettings: () => Promise<void>;
  saveSettings: (partial: Partial<NotificationSettings>) => Promise<void>;
  checkAndNotify: (
    agentName: string,
    eventKind: string,
    detail?: string,
    agentId?: string,
    projectId?: string,
    attention?: { message: string; title?: string },
    requestKey?: string,
  ) => void;
  clearNotification: (agentId: string, projectId: string) => void;
}

export const useNotificationStore = create<NotificationState>((set, get) => ({
  settings: null,

  loadSettings: async () => {
    // The per-event sound switches apply from start-up, not only once Settings
    // has been opened. A failed read leaves every sound on.
    void useSoundStore.getState().loadSettings().catch(() => {});
    const settings = await window.clubhouse.app.getNotificationSettings();
    set({ settings });
  },

  saveSettings: async (partial) => {
    const current = get().settings;
    if (!current) return;
    const merged = { ...current, ...partial };
    set({ settings: merged });
    await window.clubhouse.app.saveNotificationSettings(merged);
  },

  checkAndNotify: (agentName, eventKind, detail, agentId, projectId, attention, requestKey) => {
    const s = get().settings;
    if (!s || !s.enabled) return;

    // Suppress notifications for agents currently visible on screen
    if (agentId && projectId && isAgentVisible(agentId, projectId)) return;
    // A helper's state is its owner's to handle, not the person's.
    if (eventKind !== 'attention' && hasParentAgent(agentId)) return;

    const silent = !s.playSound;
    let title = '';
    let body = '';

    if (eventKind === 'question' && s.permissionNeeded) {
      title = `${agentName} has a question`;
      body = 'Waiting for your answer.';
    } else if (eventKind === 'permission_request' && s.permissionNeeded) {
      title = `${agentName} needs permission`;
      body = detail ? `Wants to use ${detail}` : 'Agent is waiting for approval';
    } else if (eventKind === 'stop' && (s.agentIdle || s.agentStopped)) {
      // A finished turn: the agent is idle, not stopped (#2763). Either saved key turns it on.
      title = `${agentName} is idle`;
      body = 'Waiting for your next message.';
    } else if (eventKind === 'tool_error' && s.agentError) {
      title = `${agentName} hit an error`;
      body = detail ? `${detail} failed` : 'A tool call failed';
    } else if (eventKind === 'attention' && s.agentRequestedAttention) {
      // Agent deliberately requested attention via the notify_user tool.
      title = attention?.title?.trim() || `${agentName} needs you`;
      body = attention?.message?.trim() || 'Agent requested your attention';
    } else {
      return;
    }

    // The operating system's sound, unless the person switched it off for this event.
    const soundOff = isNotificationSoundOff(useSoundStore.getState().settings, eventKind === 'question' ? 'permission_request' : eventKind);
    if (requestKey === undefined) window.clubhouse.app.sendNotification(title, body, silent || soundOff, agentId, projectId);
    else window.clubhouse.app.sendNotification(title, body, silent || soundOff, agentId, projectId, requestKey);
  },

  clearNotification: (agentId, projectId) => {
    window.clubhouse.app.closeNotification(agentId, projectId);
  },
}));
