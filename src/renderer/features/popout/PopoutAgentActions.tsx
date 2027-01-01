import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Tooltip } from '../../components/Tooltip';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { useToastStore } from '../../stores/toastStore';
import { useRemoteProjectStore, parseNamespacedId, isRemoteAgentId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { NARROW_PANE_PX } from '../agents/pane/useNarrow';
import { wakeDurableAgent } from '../agents/wake-durable-agent';
import { MoonIcon } from '../agents/chat/icons';
import { useLocalProject } from '../dispatcher/dispatcherStore';
import { useChatDraftStore } from '../agents/chat/useChatSession';

/**
 * Pop back in and Sleep (Stop for a quick agent, Wake while sleeping) on the right of a popout
 * agent's title bar (#2018). They used to sit in a bar of their own that
 * repeated the agent's name and, over a terminal, covered its Bottom button.
 * Below 640px wide they are icons with tooltips.
 */

function useWindowNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth > 0 && window.innerWidth < NARROW_PANE_PX);
  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth > 0 && window.innerWidth < NARROW_PANE_PX);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return narrow;
}

const ShowIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><path d="M15 3h6v6M10 14L21 3" />
  </svg>
);
const StopGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" /></svg>
);
const WakeGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
);

/** Text or attachments typed here that no session has taken yet. */
function hasUnsentInput(agentId: string): boolean {
  const s = useChatDraftStore.getState();
  return !!(s.drafts[agentId] || s.attachments[agentId]?.length || s.pendingSends[agentId] || s.failedSends[agentId]?.length);
}

export function PopoutAgentActions({ agentId, projectId }: { agentId: string; projectId?: string }) {
  const localAgent = useAgentStore((s) => s.agents[agentId]);
  const remoteAgent = useRemoteProjectStore((s) => s.remoteAgents[agentId]);
  const agent = isRemoteAgentId(agentId) ? remoteAgent : localAgent;
  // The Dispatcher (#3235) has its folder, not a registered project.
  const localProject = useLocalProject(agent?.projectId ?? projectId);
  const narrow = useWindowNarrow();

  const resolveProject = useCallback(async () => {
    if (localProject) return localProject;
    await useProjectStore.getState().loadProjects();
    const project = useProjectStore.getState().projects.find((p) => p.id === (agent?.projectId ?? projectId));
    if (!project) throw new Error('Project not found');
    return project;
  }, [agent?.projectId, projectId, localProject]);

  const handleKill = useCallback(async () => {
    try {
      const remote = isRemoteAgentId(agentId) ? parseNamespacedId(agentId) : null;
      if (remote) { await useAnnexClientStore.getState().sendAgentKill(remote.satelliteId, remote.agentId); return; }
      if (agent?.projectId ?? projectId) await window.clubhouse.agent.killAgent(agentId, (await resolveProject()).path);
      else await window.clubhouse.pty.kill(agentId);
    } catch (err) {
      const what = agent?.kind === 'durable' ? "Couldn't put the agent to sleep" : "Couldn't stop the agent";
      useToastStore.getState().addToast(`${what}: ${err instanceof Error ? err.message : String(err)}`, 'error');
      reportChromeActionFailed('agent_stop', err);
    }
  }, [agentId, agent?.projectId, agent?.kind, projectId, resolveProject]);

  const handleWake = useCallback(async () => {
    if (!agent || agent.kind !== 'durable') return;
    try {
      const remote = isRemoteAgentId(agent.id) ? parseNamespacedId(agent.id) : null;
      if (remote) { await useAnnexClientStore.getState().sendAgentWake(remote.satelliteId, remote.agentId, { resume: agent.hasSession === true }); return; }
      const agentProject = await resolveProject();
      // Resumes the last session when there is one, like every other Wake.
      await wakeDurableAgent(agentProject.id, agentProject.path, agent.id, 'resume');
    } catch (err) {
      useToastStore.getState().addToast(`Couldn't wake the agent: ${err instanceof Error ? err.message : String(err)}`, 'error');
      reportChromeActionFailed('agent_wake', err);
    }
  }, [agent, resolveProject]);

  // Hands the agent back: the main window shows it, then this window closes (the agent keeps running).
  const handleView = useCallback(async () => {
    try {
      const handedBack: unknown = await window.clubhouse.window.focusMain(agentId);
      if (handedBack === false) {
        useToastStore.getState().addToast('The main window isn’t open, so this agent stays here.', 'info');
        return;
      }
      // Drafts live in this window only, so closing it would lose them.
      if (hasUnsentInput(agentId)) {
        useToastStore.getState().addToast('This window stays open because it has an unsent message.', 'info');
        return;
      }
      window.close();
    } catch (err) {
      // telemetry-exempt: shown as a toast; the agent stays in this window.
      useToastStore.getState().addToast(`Couldn't pop the agent back in: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [agentId]);

  if (!agent) return null;
  const isRunning = agent.status === 'running' || agent.status === 'creating';
  const action = (testId: string, label: string, kind: 'quiet' | 'danger', icon: ReactNode, onClick: () => void, text = label) => (
    <Tooltip content={label} disabled={!narrow}>
      <Button
        kind={kind}
        icon={icon}
        onClick={onClick}
        aria-label={narrow ? label : undefined}
        className={`no-drag ${narrow && kind === 'danger' ? 'border-transparent' : ''}`}
        data-testid={testId}
      >
        {narrow ? undefined : text}
      </Button>
    </Tooltip>
  );

  return (
    <span className="no-drag flex items-center gap-1 flex-shrink-0" data-testid="popout-actions">
      {action('popout-view-button', 'Pop back in', 'quiet', <ShowIcon />, () => { void handleView(); })}
      {/* A durable agent's CLI ends and the agent sleeps; only a quick agent's run stops (#2764). */}
      {isRunning && (agent.kind === 'durable'
        ? action('popout-stop-button', 'Sleep agent', 'danger', <MoonIcon />, () => { void handleKill(); }, 'Sleep')
        : action('popout-stop-button', 'Stop agent', 'danger', <StopGlyph />, () => { void handleKill(); }, 'Stop'))}
      {!isRunning && agent.kind === 'durable' && action('popout-wake-button', 'Wake agent', 'quiet', <WakeGlyph />, () => { void handleWake(); }, 'Wake')}
    </span>
  );
}
