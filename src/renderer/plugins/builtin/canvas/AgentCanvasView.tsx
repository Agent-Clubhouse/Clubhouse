import React, { useMemo, useState, useEffect, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { AgentCanvasView as AgentCanvasViewType, CanvasView } from './canvas-types';
import type { PluginAPI, AgentInfo } from '../../../../shared/plugin-types';
import type { AccessLevel } from '../../../../shared/agent-access';
import { AddAgentDialog } from '../../../features/agents/AddAgentDialog';
import { WidgetPicker, ProjectPicker, type PickerRow, type PickerSection } from './WidgetPicker';
import { StatusDot, DOT_LABEL } from '../../../features/agents/agent-status';
import { cardDot } from './canvas-card-status';
import { useCanvasAgents } from './canvas-agents';
import { agentCardFields } from './canvas-operations';
import { AgentView } from '../../../features/agents/chat/AgentView';
import { openNewAgentPage } from '../../../chrome/startPage';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { isDispatcherAgent, useDispatcherStore } from '../../../features/dispatcher/dispatcherStore';
import { openDispatcher } from '../../../features/dispatcher/dispatcherNav';
import { useAgentStore } from '../../../stores/agentStore';

interface AgentCanvasViewProps {
  view: AgentCanvasViewType;
  api: PluginAPI;
  onUpdate: (updates: Partial<CanvasView>) => void;
  /** Zone theme ID — propagated to the terminal for PTY background updates. */
  zoneThemeId?: string;
  /**
   * LB-M68: Optional callback invoked when the user creates a new agent from
   * inside this card's "+ New Agent" picker. When provided, a NEW sibling
   * card is added to the canvas adjacent to this card with the new agent
   * assigned, and this card stays in picker mode for rapid spawning.
   * If absent, falls back to the legacy behavior of assigning the new agent
   * to the current card.
   */
  onCreateAgentCard?: (parentView: AgentCanvasViewType, agentId: string) => void;
  /**
   * Picking an agent that already has a card on this canvas focuses that
   * card instead (#2415). Returns true when it did, and this picker card is
   * then gone; false when the agent isn't on the canvas yet.
   */
  onFocusAgentCard?: (pickerView: AgentCanvasViewType, agentId: string) => boolean;
}

/** How long a card waits for its agent before saying it couldn't connect. */
export const CONNECT_TIMEOUT_MS = 15_000;

export function AgentCanvasView({ view, api, onUpdate, zoneThemeId, onCreateAgentCard, onFocusAgentCard }: AgentCanvasViewProps) {
  const isAppMode = api.context.mode === 'app';
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // The Dispatcher can load after an old board, independently of the agent
  // list. A picker needs both IDs to refresh its filter. An assigned card
  // only needs the name if it turns out to belong to the Dispatcher.
  const agentId = view.agentId;
  const dispatcher = useDispatcherStore(useShallow(({ state }) => {
    if (!agentId) return { agentId: state?.agentId, chatAgentId: state?.chatAgentId };
    if (!isDispatcherAgent({ id: agentId, projectId: view.projectId ?? '' })) return null;
    return { name: state?.config?.name?.trim() || 'Dispatcher' };
  }));
  // The picker's project may not have its saved agents yet (#4460).
  const pickerProjectId = isAppMode ? selectedProjectId : api.context.projectId;
  const loadingAgents = useAgentStore((s) => !view.agentId && !!pickerProjectId && !!s.loadingAgentLists[pickerProjectId]);

  // The Dispatcher has its own pane and is never a canvas card (#3184).
  const assignedAgent = useCanvasAgents(api.agents, agentId ? (data) => {
    const agent = data.byId.get(agentId);
    if (!agent || isDispatcherAgent(agent)) return null;
    const { id, name, projectId, status, model, orchestrator, kind, color } = agent;
    return { id, name, projectId, status, model, orchestrator, kind, color };
  } : null);
  const picker = useCanvasAgents(api.agents, agentId ? null : (data) => data);
  const projects = useMemo(() => api.projects.list(), [api]);

  const handlePickAgent = useCallback((agent: AgentInfo) => {
    if (isDispatcherAgent(agent)) return;
    if (onFocusAgentCard?.(view, agent.id)) return;
    onUpdate(agentCardFields(agent.id, agent, projects));
  }, [onUpdate, projects, onFocusAgentCard, view]);

  // Keep metadata in sync when the assigned agent's searchable properties change
  useEffect(() => {
    if (!assignedAgent) return;
    const prev = view.metadata;
    const next = agentCardFields(assignedAgent.id, assignedAgent, projects).metadata;
    // Only update if something actually changed to avoid loops
    const changed = Object.keys(next).some(
      (k) => prev[k] !== next[k as keyof typeof next],
    );
    // A card placed before the agent store knew the agent is titled with its
    // raw id; give it the agent's name once the agent shows up.
    const titledWithId = view.displayName === assignedAgent.id && !!assignedAgent.name && assignedAgent.name !== assignedAgent.id;
    if (changed || titledWithId) {
      onUpdate({
        metadata: next,
        ...(titledWithId ? { title: assignedAgent.name, displayName: assignedAgent.name } : {}),
      } as Partial<AgentCanvasViewType>);
    }
  }, [assignedAgent, projects, view.metadata, view.displayName, onUpdate]);

  const handleBackToProjects = useCallback(() => {
    setSelectedProjectId(null);
  }, []);

  // Resolve the active project for agent creation
  const activeProjectForCreate = useMemo(() => {
    const pid = isAppMode ? selectedProjectId : api.context.projectId;
    if (!pid) return null;
    return projects.find((p) => p.id === pid) ?? null;
  }, [isAppMode, selectedProjectId, api.context.projectId, projects]);

  // A newly created agent lands in a sibling card next to this one (LB-M68),
  // and this card stays in picker mode for rapid spawning. The canvas places
  // the card next to where this card is when the agent exists. Falls back to
  // assigning the agent here when no callback is wired (e.g. unit tests,
  // popout view).
  const placeSiblingCard = useCallback((agentId: string) => {
    if (onCreateAgentCard) {
      onCreateAgentCard(view, agentId);
      return;
    }
    const newAgent = api.agents.list().find((a) => a.id === agentId);
    if (newAgent) handlePickAgent(newAgent);
  }, [api.agents, handlePickAgent, onCreateAgentCard, view]);

  // New agent: the New agent page (#2031) with Durable chosen and this
  // card's project, keeping the canvas in view once the agent is made. It
  // calls `onCreated` only when an agent exists, never on cancel, so the
  // picker simply stays as it was. Where the page can't open (the classic
  // shell, a satellite, a remote project, a popout window, no projects) the
  // durable-agent dialog does the same job.
  const openNewAgent = useCallback(() => {
    const projectId = activeProjectForCreate?.id;
    const pageable = !!projectId && !isRemoteProjectId(projectId) && !window.clubhouse?.window?.isPopout?.();
    if (pageable && openNewAgentPage('durable', projectId, { onCreated: placeSiblingCard, stayInView: true })) return;
    setCreateError(null);
    setShowCreateDialog(true);
  }, [activeProjectForCreate, placeSiblingCard]);

  const handleCreateDurable = useCallback(async (
    name: string, color: string, model: string, useWorktree: boolean,
    orchestrator?: string, access?: AccessLevel, mcpIds?: string[],
  ) => {
    const project = activeProjectForCreate;
    if (!project) return;
    setCreateError(null);
    try {
      const agentId = await api.agents.createDurable({
        projectId: project.id,
        name,
        color,
        model,
        useWorktree,
        orchestrator,
        // Auto and Full access need the plugin's agents.free-agent-mode permission (#2761).
        ...(access !== undefined && { access }),
        mcpIds,
      });
      setShowCreateDialog(false);
      placeSiblingCard(agentId);
    } catch (err) { // telemetry-exempt: the failure is shown to the user in the create dialog.
      const message = err instanceof Error ? err.message : String(err);
      console.error('Failed to create durable agent:', err);
      // Surface the failure in the dialog instead of a silently dead Create
      // button — the previous swallow-to-console left the user with no
      // signal at all (#1564). Keep the dialog open so they can retry.
      setCreateError(message);
    }
  }, [activeProjectForCreate, api.agents, placeSiblingCard]);

  // Agent assigned but not yet available in the store (e.g. sleeping durable
  // agent created elsewhere, or remote agent that hasn't synced yet).
  // Trigger loadDurableAgents so the store picks up the agent and subsequent
  // renders can show SleepingAgent or AgentTerminal properly.
  const [agentFetchTriggered, setAgentFetchTriggered] = useState(false);
  const [connectTimedOut, setConnectTimedOut] = useState(false);
  const connecting = !!view.agentId && !assignedAgent;
  useEffect(() => {
    if (!connecting) { setConnectTimedOut(false); return undefined; }
    if (connectTimedOut) return undefined;
    const timer = setTimeout(() => setConnectTimedOut(true), CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [connecting, connectTimedOut]);
  useEffect(() => {
    if (!view.agentId || assignedAgent || agentFetchTriggered) return;
    setAgentFetchTriggered(true);
    const projectId = view.projectId || (view.metadata as any)?.projectId;
    if (projectId) {
      const project = api.projects.list().find((p) => p.id === projectId);
      if (project) {
        // Trigger the agent store to reload durables for this project.
        // This adds sleeping agents that may have been created since
        // the last load.
        import('../../../stores/agentStore').then(({ useAgentStore }) => {
          useAgentStore.getState().loadDurableAgents(project.id, project.path);
        }).catch(() => { /* ignore — dynamic import failure */ });
      }
    }
  }, [view.agentId, assignedAgent, agentFetchTriggered, view.projectId, view.metadata, api.projects]);

  // A card that names the Dispatcher (an older board, a remote edit) says where it lives instead.
  if (dispatcher?.name) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 p-4 text-center" data-testid="canvas-dispatcher-card">
        <span className="text-xs text-ctp-subtext0">{dispatcher.name} has its own pane and can’t be on a canvas.</span>
        <button type="button" onClick={() => openDispatcher()} className="text-xs text-ctp-accent hover:underline cursor-pointer focus-ring rounded">Open {dispatcher.name}</button>
      </div>
    );
  }

  if (!picker && !assignedAgent) {
    const name = view.displayName || view.title || view.agentId;
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 p-4">
        <div className={`w-8 h-8 rounded-full bg-surface-1 ${connectTimedOut ? '' : 'animate-pulse'}`} />
        <span className="text-xs text-ctp-subtext0 truncate max-w-full">{name}</span>
        {connectTimedOut ? (
          <>
            <span role="status" className="text-xs text-ctp-warning text-center">Couldn’t connect. Its computer may be offline, or the agent was removed.</span>
            <button type="button" className="text-xs text-ctp-accent underline cursor-pointer focus-ring rounded"
              onClick={() => { setConnectTimedOut(false); setAgentFetchTriggered(false); }}>Retry</button>
          </>
        ) : <span className="text-xs text-ctp-overlay0">Connecting...</span>}
      </div>
    );
  }

  // No agent assigned — show the shared picker
  if (picker) {
    const agents = picker.list.filter((a) => !isDispatcherAgent(a));
    // App mode: two-step picker (project -> agents)
    if (isAppMode && !selectedProjectId) {
      return (
        <ProjectPicker
          projects={projects}
          onSelect={setSelectedProjectId}
          scrollTestId="canvas-agent-picker-scroll"
          meta={(pid) => {
            const n = agents.filter((a) => a.projectId === pid && a.kind === 'durable').length;
            return n > 0 ? String(n) : undefined;
          }}
        />
      );
    }

    // Filter agents by selected project in app mode, or show all in project mode
    // Only show durable agents (no quick agents)
    const filteredAgents = (isAppMode && selectedProjectId
      ? agents.filter((a) => a.projectId === selectedProjectId)
      : agents
    ).filter((a) => a.kind === 'durable');

    const { AgentAvatar } = api.widgets;
    const toRow = (agent: AgentInfo): PickerRow => {
      const dot = cardDot(agent, picker.detail(agent.id), null);
      return {
        id: agent.id,
        label: agent.name || agent.id,
        leading: (
          <>
            <StatusDot dot={dot} />
            <AgentAvatar agentId={agent.id} size="2xs" />
          </>
        ),
        meta: DOT_LABEL[dot],
        muted: dot === 'sleeping',
        testId: `canvas-agent-pick-${agent.id}`,
        onSelect: () => handlePickAgent(agent),
      };
    };
    const awake = filteredAgents.filter((a) => a.status !== 'sleeping');
    const sleeping = filteredAgents.filter((a) => a.status === 'sleeping');
    const sections: PickerSection[] = [];
    if (awake.length > 0) sections.push({ id: 'awake', rows: awake.map(toRow) });
    if (sleeping.length > 0) sections.push({ id: 'sleeping', label: awake.length > 0 ? 'Sleeping' : undefined, rows: sleeping.map(toRow) });
    const projectName = isAppMode && selectedProjectId ? projects.find((p) => p.id === selectedProjectId)?.name : undefined;

    return (
      <>
        <WidgetPicker
          searchPlaceholder={projectName ? `Find an agent in ${projectName}` : 'Find an agent'}
          emptyText={loadingAgents ? 'Loading agents…' : isAppMode ? 'No agents in this project' : 'No agents available'}
          onBack={isAppMode && selectedProjectId ? handleBackToProjects : undefined}
          backLabel="Projects"
          scrollTestId="canvas-agent-picker-scroll"
          sections={sections}
          footer={{ label: 'New agent', testId: 'canvas-create-agent', onSelect: openNewAgent }}
        />
        {showCreateDialog && activeProjectForCreate && (
          <AddAgentDialog
            onClose={() => { setShowCreateDialog(false); setCreateError(null); }}
            onCreate={handleCreateDurable}
            projectPath={activeProjectForCreate.path}
            error={createError}
          />
        )}
      </>
    );
  }

  // Agent assigned: its live view (chat or terminal), or the sleeping widget
  const isRunning = assignedAgent.status === 'running' || assignedAgent.status === 'creating';

  if (isRunning) {
    return (
      <div className="relative flex flex-col h-full">
        {/* Built-in, so it uses AgentView directly: a canvas card reads a transcript tail and stays quiet for screen readers. */}
        <AgentView agentId={assignedAgent.id} zoneThemeId={zoneThemeId} context="canvas" />
      </div>
    );
  }

  return React.createElement(api.widgets.SleepingAgent, {
    agentId: assignedAgent.id,
  });
}
