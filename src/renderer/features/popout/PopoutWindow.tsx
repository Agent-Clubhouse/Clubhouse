import { useEffect, useState } from 'react';
import { initChatRelease } from '../../stores/chatRelease';
import { useThemeStore } from '../../stores/themeStore';
import { isRemoteAgentId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { initAnnexClientListener } from '../../stores/annexClientStore';
import { useAgentStore } from '../../stores/agentStore';
import { applyDurableCreationEvent } from '../agents/durable-creation-events';
import { initChatEventListener } from '../../stores/chatStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { PopoutAgentView } from './PopoutAgentView';
import { PopoutCanvasView } from './PopoutCanvasView';
import { PopoutAgentActions } from './PopoutAgentActions';
import { FilePreviewHost } from '../../components/FilePreviewHost';
import { ToastContainer } from '../../components/ToastContainer';
import { isNewChromeEnabled } from '../../chrome/chromeFlag';
import { PopoutTitleBar } from '../../chrome/titlebar/PopoutTitleBar';
import { useDispatcherStateMirror } from '../dispatcher/useDispatcherSync';
import { ClearChatHost } from '../dispatcher/ClearChat';
import { isDispatcherProjectId } from '../dispatcher/dispatcherStore';
import type { Agent, AgentHookEvent } from '../../../shared/types';

/**
 * Set up agent state synchronisation for pop-out windows.
 *
 * 1. Requests the full agent state snapshot from the main window via IPC relay.
 * 2. Subscribes to the same hook-event and pty-exit broadcasts that the main
 *    App component uses, so the pop-out's Zustand store stays in sync.
 */
function useAgentStateSync() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;

    // 1. Fetch snapshot from the main window
    window.clubhouse.window.getAgentState().then((snapshot) => {
      if (cancelled) return;

      const store = useAgentStore.getState();

      // Hydrate agents
      const agents: Record<string, Agent> = {};
      for (const [id, raw] of Object.entries(snapshot.agents)) {
        agents[id] = raw as Agent;
      }
      useAgentStore.setState({
        agents: { ...store.agents, ...agents },
        agentDetailedStatus: snapshot.agentDetailedStatus as any,
        agentIcons: snapshot.agentIcons,
      });

      setReady(true);
    }).catch(() => {
      // If snapshot fails, still mark ready so the popout is usable
      if (!cancelled) setReady(true);
    });

    // 2. Subscribe to hook events (same as App.tsx)
    const removeHookListener = window.clubhouse.agent.onHookEvent(
      (agentId: string, event: {
        kind: string;
        toolName?: string;
        toolInput?: Record<string, unknown>;
        message?: string;
        toolVerb?: string;
        timestamp: number;
      }) => {
        useAgentStore.getState().handleHookEvent(agentId, event as AgentHookEvent);
      },
    );

    // 3. Subscribe to PTY exit events (same as App.tsx, simplified)
    const removeExitListener = window.clubhouse.pty.onExit(
      (agentId: string, exitCode: number, lastOutput?: string) => {
        useAgentStore.getState().updateAgentStatus(agentId, 'sleeping', exitCode, undefined, lastOutput);
        // Allow re-detection on next wake
        awokenAgents.delete(agentId);
      },
    );

    // 4. Subscribe to agent state broadcasts from the main window.
    //    This provides push-based updates instead of polling, covering
    //    new agents, status changes, icons, etc.
    const removeStateListener = window.clubhouse.window.onAgentStateChanged(
      (snapshot) => {
        const currentAgents = useAgentStore.getState().agents;
        const agents: Record<string, Agent> = {};
        for (const [id, raw] of Object.entries(snapshot.agents)) {
          const incoming = raw as Agent;
          const current = currentAgents[id];
          // Don't regress from "running" to "sleeping" via broadcast — PTY
          // data (step 6) is ground truth that the process is alive, and the
          // popout has its own onExit listener (step 3) for real exits.
          if (current?.status === 'running' && incoming.status === 'sleeping') {
            agents[id] = current;
          } else {
            agents[id] = incoming;
          }
        }
        useAgentStore.setState({
          agents,
          agentDetailedStatus: snapshot.agentDetailedStatus as any,
          agentIcons: snapshot.agentIcons,
        });
      },
    );

    // 4b. Asynchronous agent creations (#2226), for this window and its canvas view.
    const removeCreationListener = window.clubhouse.agent.onDurableCreationEvent(applyDurableCreationEvent);

    // 5. Chat events, for agents running in the chat runtime.
    const removeChatListener = initChatEventListener();
    const removeChatRelease = initChatRelease();
    const removeAnnexListener = initAnnexClientListener();

    // 6. Detect sleeping → running transitions via PTY data.
    //    When an agent is woken from the main window, the pop-out's store still
    //    shows 'sleeping'. Hook events may not arrive promptly (the agent might
    //    be idle at a prompt). PTY data is a reliable signal that the process is
    //    alive, so we use the first data event to transition the status.
    const awokenAgents = new Set<string>();
    const removeDataListener = window.clubhouse.pty.onData(
      (agentId: string) => {
        if (awokenAgents.has(agentId)) return;
        const agent = useAgentStore.getState().agents[agentId];
        if (!agent || agent.status === 'running') {
          awokenAgents.add(agentId);
          return;
        }
        awokenAgents.add(agentId);
        useAgentStore.setState((s) => {
          const a = s.agents[agentId];
          if (!a || a.status === 'running') return s;
          return {
            agents: {
              ...s.agents,
              [agentId]: { ...a, status: 'running', exitCode: undefined, errorMessage: undefined },
            },
            agentSpawnedAt: { ...s.agentSpawnedAt, [agentId]: Date.now() },
          };
        });
      },
    );

    return () => {
      cancelled = true;
      removeChatListener();
      removeChatRelease();
      removeAnnexListener();
      removeHookListener();
      removeExitListener();
      removeStateListener();
      removeCreationListener();
      removeDataListener();
    };
  }, []);

  return ready;
}

export function PopoutWindow() {
  const loadTheme = useThemeStore((s) => s.loadTheme);
  const ready = useAgentStateSync();
  useDispatcherStateMirror();
  const localAgentName = useAgentStore((s) => {
    const id = window.clubhouse.window?.getPopoutParams()?.agentId;
    return id ? s.agents[id]?.name : undefined;
  });

  const remoteAgentName = useRemoteProjectStore((s) => {
    const id = window.clubhouse.window?.getPopoutParams()?.agentId;
    return id && isRemoteAgentId(id) ? s.remoteAgents[id]?.name : undefined;
  });
  const agentName = remoteAgentName ?? localAgentName;

  useEffect(() => {
    // Pop-outs don't run initApp, so they follow theme changes here (#1662).
    // Subscribed before the first read; the store drops the older of two reads.
    const removeThemeListener = window.clubhouse.app.onThemeChanged(() => { void loadTheme(); });
    loadTheme();
    // Provider display names for the chat header (the main window loads these at startup).
    void useOrchestratorStore.getState().loadSettings();
    return removeThemeListener;
  }, [loadTheme]);

  const params = window.clubhouse.window?.getPopoutParams();
  if (!params) {
    return (
      <div className="h-screen w-screen bg-ctp-base text-ctp-text flex items-center justify-center">
        <span className="text-ctp-subtext0 text-sm">Invalid pop-out configuration</span>
      </div>
    );
  }

  const isAgent = params.type === 'agent';
  const title = isAgent
    ? <span data-testid="popout-agent-name">{agentName || 'Agent'}</span>
    : params.type === 'canvas' ? params.title || 'Canvas' : 'Pop-out';
  const actions = isAgent && ready && params.agentId
    ? <PopoutAgentActions agentId={params.agentId} projectId={params.projectId} />
    : undefined;

  return (
    <div className="h-screen w-screen overflow-hidden bg-ctp-base text-ctp-text flex flex-col" data-testid="popout-window">
      {/* Title bar: the agent's or canvas's name, and an agent's actions on the right */}
      {isNewChromeEnabled() ? (
        <PopoutTitleBar title={title} actions={actions} />
      ) : (
        <div
          className={`h-[38px] flex-shrink-0 drag-region bg-ctp-mantle border-b border-surface-0 flex items-center gap-2 pr-1.5 ${window.clubhouse.platform === 'darwin' ? 'pl-[78px]' : 'pl-2'} ${window.clubhouse.platform === 'win32' ? 'win-overlay-padding' : ''}`}
          data-testid="popout-title-bar"
        >
          {/* Centered in the room the actions leave, so a narrow window never overlaps them. */}
          <span className="flex-1 min-w-0 text-center text-xs text-ctp-subtext0 select-none truncate" data-testid="popout-title">
            {title}
          </span>
          {actions}
        </div>
      )}
      {/* Content */}
      <div className="flex-1 min-h-0">
        {!ready ? (
          <div className="flex items-center justify-center h-full text-ctp-subtext0 text-xs" data-testid="popout-syncing">
            Syncing agent state...
          </div>
        ) : params.type === 'agent' ? (
          <PopoutAgentView agentId={params.agentId} projectId={params.projectId} />
        ) : params.type === 'canvas' ? (
          <PopoutCanvasView canvasId={params.canvasId} projectId={params.projectId} />
        ) : (
          <div className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">
            Unsupported pop-out type
          </div>
        )}
      </div>
      <FilePreviewHost />
      {/* The Dispatcher's menu offers Start new chat, which confirms first. */}
      {isAgent && isDispatcherProjectId(params.projectId) && <ClearChatHost />}
      <ToastContainer />
    </div>
  );
}
