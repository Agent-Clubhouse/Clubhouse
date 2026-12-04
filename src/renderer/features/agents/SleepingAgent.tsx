import { isAgentRuntimeInfo } from '../../../shared/agent-runtime-switch';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteComputerName } from './useRemoteComputerName';
import { RemoteAgentDetailsView } from './details/RemoteAgentDetailsView';
import { CardNote } from './details/DetailsCard';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ATTR, tel } from '../../telemetry';
import { Agent } from '../../../shared/types';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { chatFailsExplicitly } from '../../../shared/chat/start-failure';
import { useChatDraft } from './chat/useChatSession';
import { useAgentStore } from '../../stores/agentStore';
import { useToastStore } from '../../stores/toastStore';
import { isDispatcherAgent, useLocalProject } from '../dispatcher/dispatcherStore';
import { openDispatcherSettings } from '../dispatcher/dispatcherNav';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';
import { PopupMenu, type MenuEntry } from '../../components/PopupMenu';
import { Button } from '../../components/Button';
import { Tooltip } from '../../components/Tooltip';
import { SleepingMascot } from './SleepingMascots';
import { AgentAvatar } from './AgentAvatar';
import { SessionPickerDialog } from './SessionPickerDialog';
import { SessionNamePromptDialog } from './SessionNamePromptDialog';
import { AgentContextMenu, OverflowIcon, useAgentRowActions } from './useAgentRowActions';
import { pickGreeting } from './states/greetings';
import { Markdown } from './chat/MessageBlocks';
import { useLastSession, type LastSessionInfo } from './states/useLastSession';
import { describeSleep, formatAgo, formatShortDuration, formatUsd, plural, relativeTo } from './states/format';
import { HelperHeader } from './helpers/HelperHeader';
import { SleepingOrchestration } from './helpers/OrchestrationCards';
import { AgentDetails } from './details/AgentDetails';
import { DetailsToggle } from './details/DetailsToggle';
import { useAgentDetailsStore } from './details/detailsStore';
import { useNarrow } from './pane/useNarrow';
import { useEffectiveOrchestrator } from './effective-orchestrator';
import { openAgentSettingsOn } from './agentSettingsPages';
import {
  BranchIcon, FileRow, Kbd, ModelLabel, SectionHead, StateToolbar, ToolbarSeparator,
} from './states/parts';

// Keep the saved conversation renderer out of ordinary agents' startup import path.
const DispatcherSavedConversation = lazy(() => import('../dispatcher/DispatcherSavedConversation').then((module) => ({ default: module.DispatcherSavedConversation })));

/** Below either size the view drops the last session and shrinks the mascot (canvas cards, small popouts). */
const COMPACT_WIDTH = 460;
const COMPACT_HEIGHT = 440;
const FILES_SHOWN = 3;

type WakeMode = 'resume' | 'fresh';

function useCompact(ref: React.RefObject<HTMLElement | null>): boolean {
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const { width, height } = el.getBoundingClientRect();
      // jsdom and hidden panes report 0: treat as full size
      setCompact(width > 0 && height > 0 && (width < COMPACT_WIDTH || height < COMPACT_HEIGHT));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return compact;
}

function cliName(orchestrator?: string): string {
  if (!orchestrator) return 'claude';
  return providerDescriptor(orchestrator)?.command ?? orchestrator;
}

/** Agents with a wake in flight from any view, so two views of one agent can't start it twice. */
const agentsWaking = new Set<string>();

/**
 * A sleeping (or failed-to-launch) agent, treated as an empty chat (#2019): a
 * greeting that changes with the time of day, a composer to wake the agent
 * with a task, and the last session underneath so you remember where it left off.
 *
 * In the main pane it has the same Agent details toggle and column as a
 * running agent (#2281), in the same place and sharing the open state, so the
 * column stays put as the agent sleeps and wakes.
 *
 * The Dispatcher gets its own wake page (#3184): its avatar instead of a
 * provider mascot, its own words, and none of an agent's branch or files.
 */
export function SleepingAgent({ agent, details = false }: {
  agent: Agent;
  /** Show the Agent details toggle and column (the main pane; popouts have none). */
  details?: boolean;
}) {
  const spawnDurableAgent = useAgentStore((s) => s.spawnDurableAgent);
  const sessionNamePromptFor = useAgentStore((s) => s.sessionNamePromptFor);
  const setSessionNamePrompt = useAgentStore((s) => s.setSessionNamePrompt);
  const openAgentSettings = useAgentStore((s) => s.openAgentSettings);
  const storeIconUrl = useAgentStore((s) => s.agentIcons[agent.id]);
  const isRemote = isRemoteAgentId(agent.id);
  const cli = useEffectiveOrchestrator(agent);
  const remoteParts = useMemo(() => isRemote ? parseNamespacedId(agent.id) : null, [agent.id, isRemote]);
  const remoteComputer = useRemoteComputerName(agent.id);
  const remoteConnection = useAnnexClientStore((state) => remoteParts ? state.satellites.find((satellite) => satellite.id === remoteParts.satelliteId)?.state : undefined);
  const remoteGeneration = useAnnexClientStore((state) => remoteParts ? state.satellites.find((satellite) => satellite.id === remoteParts.satelliteId)?.connectionGeneration : undefined);
  const remoteReceipt = useAnnexClientStore((state) => remoteParts ? state.satellites.find((satellite) => satellite.id === remoteParts.satelliteId)?.snapshotReceipt : undefined);
  const remoteWakeKey = JSON.stringify([agent.id, remoteConnection, remoteGeneration]);
  const [remoteWakeView, setRemoteWakeView] = useState<{ key: string; nextRuntime: 'chat' | 'terminal' | null; loading: boolean }>({ key: remoteWakeKey, nextRuntime: null, loading: true });
  useEffect(() => {
    if (!remoteParts || agent.kind !== 'durable') return;
    let current = true;
    setRemoteWakeView((previous) => previous.key === remoteWakeKey && previous.nextRuntime !== null
      ? previous : { key: remoteWakeKey, nextRuntime: null, loading: true });
    Promise.resolve().then(() => window.clubhouse.annexClient.runtimeInfo(remoteParts.satelliteId, remoteParts.agentId)).then((value) => {
      if (!isAgentRuntimeInfo(value, remoteParts.agentId)) throw new Error('The host next-wake runtime is unavailable.');
      if (current) setRemoteWakeView({ key: remoteWakeKey, nextRuntime: value.nextRuntime, loading: false });
    }).catch(() => { if (current) setRemoteWakeView({ key: remoteWakeKey, nextRuntime: null, loading: false }); });
    return () => { current = false; };
  }, [remoteParts, agent.kind, remoteWakeKey, remoteReceipt]);
  // Use the agent's own project, not the globally-active project. The
  // Dispatcher (#2538) has its folder instead.
  const agentProject = useLocalProject(agent.projectId);
  const isDispatcher = isDispatcherAgent(agent);
  const isDurable = agent.kind === 'durable';
  const failed = agent.status === 'error';

  const rootRef = useRef<HTMLDivElement>(null);
  // Compact goes by the content column, which is narrower while details shows.
  const contentRef = useRef<HTMLDivElement>(null);
  const compact = useCompact(contentRef);
  // Below 640px of pane there's no room beside the view, so details hides, as for a running agent.
  const paneNarrow = useNarrow(rootRef);
  const detailsOpen = useAgentDetailsStore((s) => s.open) && details && !paneNarrow;
  const [remoteInlineTarget, setRemoteInlineTarget] = useState<HTMLDivElement | null>(null);
  const remoteProject = isRemote && isDurable && agent.projectId ? parseNamespacedId(agent.projectId) : null;
  const remoteSessionTarget = remoteParts && remoteProject && remoteParts.satelliteId === remoteProject.satelliteId
    ? { satelliteId: remoteParts.satelliteId, agentId: remoteParts.agentId, projectId: remoteProject.agentId } : undefined;
  const sessionsAvailable = isDurable && (isRemote ? !!remoteSessionTarget : !!agentProject);
  const remoteHelperCandidate = isRemote && isDurable && !isDispatcher && remoteProject?.agentId !== DISPATCHER_PROJECT_ID;
  const remoteHelperAdmitted = remoteHelperCandidate && !!remoteParts?.satelliteId && !!remoteParts.agentId && remoteParts.agentId.length <= 240 && !!remoteProject?.agentId && remoteProject.agentId.length <= 240 && remoteParts.satelliteId === remoteProject.satelliteId;
  const remoteInlineVisible = !compact && !detailsOpen;
  // A provider whose failed chat start doesn't open the terminal by itself
  // (#3785): the text box is the agent's own chat draft, so what's typed
  // stays there, never sent, across Retry chat and Open in terminal.
  const explicitFailure = failed && !isRemote && chatFailsExplicitly(cli);
  const [localTask, setLocalTask] = useState('');
  const [chatDraft, setChatDraft] = useChatDraft(agent.id);
  const task = explicitFailure || isDispatcher && !isRemote ? chatDraft : localTask;
  const setTask = explicitFailure || isDispatcher && !isRemote ? setChatDraft : setLocalTask;
  // A late wake reply can clear only the draft that was actually submitted,
  // even if the person edits away and back to the same text while it waits.
  const taskRevision = useRef(0);
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  // Synchronous guard: state updates land too late to stop a double click
  const wakingRef = useRef(false);
  const [wakeMenu, setWakeMenu] = useState<{ x: number; y: number } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const rowActions = useAgentRowActions(agent);

  const last = useLastSession(agent, agentProject?.path, isDurable && !isRemote);
  const hasLastSession = !!last?.sessionId;

  // The agent's own greeting (#2102): the same line for this agent on every render.
  const greeting = useMemo(() => pickGreeting(agent.id, agent.name, new Date().getHours()), [agent.id, agent.name]);

  // Wake resumes the last session when there is one (#2019), so it waits until
  // that's known rather than starting a fresh session by mistake.
  const ready = isRemote || !agentProject || last !== null;

  /**
   * Runs one wake (or switch-and-wake) as the only one in flight for this
   * agent, from its first step to its last, across every view of it: a second
   * click meanwhile is ignored, not queued.
   */
  const reserve = useCallback(async (run: () => Promise<void>) => {
    if (wakingRef.current || agentsWaking.has(agent.id)) return;
    const id = agent.id;
    agentsWaking.add(id);
    wakingRef.current = true;
    setWaking(true);
    try {
      await run();
    } finally {
      agentsWaking.delete(id);
      wakingRef.current = false;
      setWaking(false);
    }
  }, [agent.id]);

  /** The wake itself; callers hold the reservation. */
  const startWake = useCallback(async (mode: WakeMode, sessionId?: string, opts: { withoutTask?: boolean; throwOnFailure?: boolean } = {}) => {
    // An explicit failure's retry starts chat with nothing sent: the draft waits in the composer.
    const withoutTask = opts.withoutTask || explicitFailure;
    const mission = withoutTask ? undefined : task.trim() || undefined;
    const submittedRevision = taskRevision.current;
    setWakeMenu(null);
    if (!isRemote && !agentProject) return;
    try {
      if (isRemote && remoteParts) {
        if (sessionId) {
          const result = await window.clubhouse.annexClient.sessionResume(remoteParts.satelliteId, remoteParts.agentId, sessionId, mission);
          if (!result.resumed) useToastStore.getState().addToast('The host started a fresh session because the selected session is blocked.', 'info');
        } else await window.clubhouse.annexClient.agentWake(remoteParts.satelliteId, remoteParts.agentId, { resume: mode === 'resume', mission });
      } else if (agentProject) {
        const config = await window.clubhouse.agent.getDurableConfig(agentProject.path, agent.id, true);
        if (!config) {
          setWakeError(`Couldn't find ${agent.name}'s settings in this project. Reopen the project and try again.`);
          return;
        }
        const effective = sessionId ? { ...config, lastSessionId: sessionId } : config;
        const resume = mode === 'resume' && !!effective.lastSessionId;
        await spawnDurableAgent(agentProject.id, agentProject.path, effective, resume, mission);
      }
      // Only clear the task once the wake went through (and only when it was sent)
      if (!withoutTask && taskRevision.current === submittedRevision) setTask('');
    } catch (err) {
      tel.event('clubhouse.ui.action_failed', [ATTR.uiAction('agent_wake'), ATTR.errorType('unknown')]);
      tel.exception(err, { handled: true, attrs: [ATTR.uiAction('agent_wake')] });
      if (opts.throwOnFailure) throw err;
      setWakeError(`Couldn't wake ${agent.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [task, setTask, explicitFailure, isRemote, remoteParts, agentProject, agent.id, agent.name, spawnDurableAgent]);

  const wake = useCallback((mode: WakeMode, sessionId?: string) => reserve(async () => {
    setWakeError(null);
    await startWake(mode, sessionId);
  }), [reserve, startWake]);

  // Wake picks up the last session when there is one (#2019).
  // A satellite says whether it has a session; older ones don't, and start fresh.
  const canResume = hasLastSession || (isRemote && agent.hasSession === true);
  const defaultMode: WakeMode = canResume ? 'resume' : 'fresh';

  // Such a provider offers the terminal here instead: the person's choice,
  // saved as the agent's runtime like the Chat / CLI switch. The terminal
  // starts with no first message; the draft stays in the chat composer, and
  // Copy message is there for pasting it into the terminal.
  const offerTerminal = explicitFailure && !!agentProject;
  // One reservation covers both steps, so no Retry or second click can start in between.
  const openInTerminal = useCallback(() => reserve(async () => {
    if (!agentProject) return;
    setWakeError(null);
    try {
      await window.clubhouse.agent.updateDurableConfig(agentProject.path, agent.id, { runtimeMode: 'terminal' });
    } catch (err) {
      tel.event('clubhouse.ui.action_failed', [ATTR.uiAction('agent_wake'), ATTR.errorType('unknown')]);
      tel.exception(err, { handled: true, attrs: [ATTR.uiAction('agent_wake')] });
      setWakeError(`Couldn't switch ${agent.name} to the terminal: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    await startWake(defaultMode, undefined, { withoutTask: true });
  }), [reserve, startWake, agentProject, agent.id, agent.name, defaultMode]);
  const copyMessage = useCallback(() => {
    void navigator.clipboard.writeText(task.trim()).then(
      () => useToastStore.getState().addToast('Message copied', 'info'),
      () => useToastStore.getState().addToast("Couldn't copy the message", 'info'),
    );
  }, [task]);

  const wakeItems: MenuEntry[] = [
    { id: 'resume', label: 'Wake and resume last session', disabled: !canResume, selected: defaultMode === 'resume', onSelect: () => { void wake('resume'); } },
    { id: 'fresh', label: 'Wake with a fresh session', selected: defaultMode === 'fresh', onSelect: () => { void wake('fresh'); } },
    ...(sessionsAvailable ? [
      { id: 'sep', separator: true as const },
      { id: 'browse', label: 'Browse sessions…', onSelect: () => setSessionPickerOpen(true) },
    ] : []),
  ];

  const handleResumeSession = useCallback(async (sessionId: string) => {
    if (isRemote) {
      if (wakingRef.current || agentsWaking.has(agent.id)) throw new Error('A wake is already in progress for this agent.');
      await reserve(() => startWake('resume', sessionId, { throwOnFailure: true }));
    } else {
      setSessionPickerOpen(false);
      void wake('resume', sessionId);
    }
  }, [isRemote, agent.id, reserve, startWake, wake]);

  const onComposerKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (ready) void wake(defaultMode);
    }
  };

  // Close the wake menu if the agent wakes some other way
  useEffect(() => { if (agent.status !== 'sleeping' && agent.status !== 'error') setWakeMenu(null); }, [agent.status]);

  const hasOwnIcon = !!agent.emoji || (!!agent.icon && !!storeIconUrl);
  const mascotSize = compact ? 56 : 88;
  const shortcut = window.clubhouse?.platform === 'darwin' ? '⌘↵' : 'Ctrl+Enter';

  const headline = failed ? `${agent.name} couldn't start` : isDispatcher ? `${agent.name} is asleep` : isDurable ? greeting : 'Session ended';
  const subline = failed ? (
    <>
      <span className="font-mono text-xs text-ctp-subtext1" data-testid="launch-error">
        {agent.errorMessage || `${cliName(cli)} exited before it started.`}
      </span>{' '}
      Check that the CLI is installed and signed in, then retry.
    </>
  ) : isDispatcher ? (
    `Ask ${agent.name} something to wake it, or press Wake to carry on where you left off.`
  ) : isDurable ? (
    `${agent.name} is sleeping. Give it a task to wake up with, or press Wake to pick up where it left off.`
  ) : (
    `${agent.name} has finished.`
  );

  // Why it's asleep (idle, Stop, another agent, the CLI exiting) when known (#2104).
  const toolbarDetail = failed
    ? 'failed to launch'
    : agent.lastSleep ? `${describeSleep(agent.lastSleep)}, ${formatAgo(Date.parse(agent.lastSleep.at))}`
    : last?.lastActiveAt ? `last active ${formatAgo(last.lastActiveAt)}` : undefined;

  return (
    <div ref={rootRef} className="flex flex-col h-full bg-ctp-base" data-testid="sleeping-agent" data-agent-pane={details ? agent.id : undefined}>
      <StateToolbar
        status={failed ? 'error' : 'sleeping'}
        detail={toolbarDetail}
        testId="sleeping-toolbar"
        right={(
          <>
            <ModelLabel orchestrator={cli} model={agent.model} />
            {sessionsAvailable && (
              <>
                <ToolbarSeparator />
                <Button kind="quiet" onClick={() => setSessionPickerOpen(true)} data-testid="sessions-button">
                  Sessions
                </Button>
              </>
            )}
            {details && (
              <>
                <ToolbarSeparator />
                <DetailsToggle />
              </>
            )}
            {rowActions.length > 0 && (
              <Tooltip content="More actions">
                <Button
                  kind="quiet"
                  icon={<OverflowIcon />}
                  aria-label={`More actions for ${agent.name}`}
                  aria-haspopup="menu"
                  aria-expanded={moreMenu !== null}
                  data-testid="sleeping-more"
                  className={moreMenu ? 'bg-surface-0 text-ctp-text' : ''}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setMoreMenu(moreMenu ? null : { x: r.right - 180, y: r.bottom + 4 });
                  }}
                />
              </Tooltip>
            )}
          </>
        )}
      />
      {isDurable && !isDispatcher && <HelperHeader agent={agent} />}

      <div className="flex-1 min-h-0 flex">
        <div ref={contentRef} className="flex-1 min-w-0 overflow-y-auto">
          <div
            className="mx-auto w-full max-w-[652px] px-4 pb-8 flex flex-col items-center text-center"
            style={{ paddingTop: compact ? 24 : 'clamp(32px, 11vh, 92px)' }}
          >
            {isDispatcher ? (
              <span data-testid="dispatcher-wake-avatar"><AgentAvatar agent={agent} size="lg" iconUrl={storeIconUrl} /></span>
            ) : hasOwnIcon ? (
              <AgentIconTile agent={agent} iconUrl={storeIconUrl} size={compact ? 40 : 56} />
            ) : (
              <SleepingMascot orchestrator={cli} size={mascotSize} error={failed} />
            )}

            <h1 className="mt-2.5 text-xl font-semibold text-ctp-text" data-testid="sleeping-greeting">{headline}</h1>
            <p className="mt-1.5 max-w-[520px] text-[12.5px] leading-normal text-ctp-overlay1">{subline}</p>

            {isRemote && isDurable && <p className="mt-2 text-xs text-ctp-subtext0" role="status" data-testid="remote-wake-runtime">
              {remoteWakeView.key !== remoteWakeKey || remoteWakeView.loading ? 'Checking the host next wake view...'
                : remoteWakeView.nextRuntime ? `Next wake on ${remoteComputer || 'the other computer'}: ${remoteWakeView.nextRuntime === 'chat' ? 'Chat' : 'CLI'}.`
                  : 'Next wake view is unknown. The host could not confirm its runtime setting.'}
            </p>}

            {isDurable && (
              <div
                className={`relative w-full ${hasOwnIcon && !compact && !isDispatcher ? 'mt-[46px]' : 'mt-[22px]'} rounded-lg border border-surface-1 bg-ctp-mantle text-left focus-within:border-surface-2`}
                data-testid="wake-composer"
              >
                {hasOwnIcon && !compact && !isDispatcher && (
                  <span className="absolute right-4 -top-[41px] pointer-events-none">
                    <SleepingMascot orchestrator={cli} size={48} error={failed} />
                  </span>
                )}
                <textarea
                  value={task}
                  onChange={(e) => { taskRevision.current++; setTask(e.target.value); }}
                  onKeyDown={onComposerKey}
                  rows={2}
                  aria-label={`Task for ${agent.name}`}
                  placeholder={explicitFailure ? 'Your message stays here, unsent, until you send it from chat' : failed ? 'Retry with a task, or leave this empty to retry the last session' : isDispatcher ? `Ask ${agent.name} something` : `Describe a task for ${agent.name}`}
                  data-testid="wake-task-input"
                  className="block w-full min-h-[58px] max-h-48 resize-none bg-transparent px-3.5 pt-3 text-[13px] leading-normal text-ctp-text placeholder:text-ctp-overlay0 outline-none"
                />
                <div className="h-[42px] flex items-center gap-1.5 pl-3.5 pr-2">
                  <ModelLabel orchestrator={cli} model={agent.model} />
                  <span className="ml-auto flex items-center"><Kbd>{shortcut}</Kbd></span>
                  {offerTerminal && task.trim() && (
                    <Button kind="ghost" onClick={copyMessage} data-testid="copy-message-button">
                      Copy message
                    </Button>
                  )}
                  {offerTerminal && (
                    <Button kind="ghost" onClick={() => { void openInTerminal(); }} disabled={waking || !ready} data-testid="open-in-terminal-button">
                      Open in terminal
                    </Button>
                  )}
                  {failed && !isRemote && (
                    <Button kind="ghost" onClick={() => (isDispatcher ? openDispatcherSettings() : agent.creationFailed ? openAgentSettings(agent.id) : openAgentSettingsOn(agent.id, 'runtime'))} data-testid="open-settings-button">
                      {isDispatcher || agent.creationFailed ? 'Open settings' : 'Change CLI'}
                    </Button>
                  )}
                  <span className="inline-flex flex-shrink-0">
                    <Button
                      kind="primary"
                      onClick={() => { void wake(defaultMode); }}
                      disabled={waking || !ready}
                      data-testid="wake-button"
                      className="rounded-r-none"
                    >
                      {offerTerminal ? 'Retry chat' : failed ? 'Retry' : 'Wake'}
                    </Button>
                    <Button
                      kind="primary"
                      aria-label="More ways to wake"
                      aria-haspopup="menu"
                      aria-expanded={wakeMenu !== null}
                      disabled={waking}
                      data-testid="wake-dropdown-toggle"
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        setWakeMenu(wakeMenu ? null : { x: r.right - 240, y: r.bottom + 4 });
                      }}
                      className="rounded-l-none border-l-ctp-base"
                      icon={(
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      )}
                    />
                  </span>
                </div>
              </div>
            )}

            {wakeError && (
              <p role="alert" className="w-full mt-2 text-left text-xs text-ctp-error" data-testid="wake-error">{wakeError}</p>
            )}

            {/* An orchestrator's cards sit here while asleep (#2232), unless the details column shows them. */}
            {!compact && !detailsOpen && isDurable && !isRemote && agentProject && <SleepingOrchestration agent={agent} projectPath={agentProject.path} />}
            {remoteHelperCandidate && <div ref={setRemoteInlineTarget} data-testid="sleeping-remote-helper-slot">{remoteInlineVisible && !remoteHelperAdmitted && <CardNote>The selected remote agent and project do not identify the same host. Helper details are unavailable here.</CardNote>}</div>}

            {isDispatcher && !isRemote && <Suspense fallback={<p role="status">Loading saved conversation…</p>}><DispatcherSavedConversation agent={agent} /></Suspense>}
            {/* The Dispatcher's last session is its conversation: no branch or files. */}
            {!compact && last && ((last.loading && last.sessionId) || last.summary || (!isDispatcher && (last.filesModified.length > 0 || agent.branch))) && (
              <LastSession
                info={isDispatcher ? { ...last, filesModified: [] } : last}
                branch={isDispatcher ? undefined : agent.branch}
                baseDir={agent.worktreePath || agentProject?.path}
                onBrowse={sessionsAvailable ? () => setSessionPickerOpen(true) : undefined}
              />
            )}
          </div>
        </div>
        {/* One remote Details read owner survives moving its helper card between inline and column views. */}
        {remoteHelperAdmitted ? <RemoteAgentDetailsView agent={agent} helpersOnly={!detailsOpen} readEnabled={detailsOpen || remoteInlineVisible} inlineTarget={remoteInlineTarget} />
          : detailsOpen && <AgentDetails agent={agent} lastSession={last} />}
      </div>

      {wakeMenu && (
        <PopupMenu items={wakeItems} position={wakeMenu} label="Wake options" testId="wake-dropdown-menu" minWidth={240} onClose={() => setWakeMenu(null)} />
      )}
      {moreMenu && <AgentContextMenu actions={rowActions} position={moreMenu} onClose={() => setMoreMenu(null)} />}

      {sessionPickerOpen && sessionsAvailable && (
        <SessionPickerDialog
          agentId={agent.id}
          projectPath={agentProject?.path}
          remoteTarget={remoteSessionTarget}
          orchestrator={isRemote ? undefined : cli}
          onResume={handleResumeSession}
          onClose={() => setSessionPickerOpen(false)}
        />
      )}

      {/* Session name prompt dialog (shown after agent stops if setting enabled) */}
      {sessionNamePromptFor === agent.id && agentProject && (
        <SessionNamePromptDialog
          agentId={agent.id}
          projectPath={agentProject.path}
          onDone={() => setSessionNamePrompt(null)}
        />
      )}
    </div>
  );
}

/** The agent's own icon or emoji, which leads when set. */
function AgentIconTile({ agent, iconUrl, size }: { agent: Agent; iconUrl?: string; size: number }) {
  const radius = Math.round(size * 0.22);
  if (agent.emoji) {
    return (
      <span className="grid place-items-center bg-surface-0" style={{ width: size, height: size, borderRadius: radius, fontSize: size * 0.55 }} role="img" aria-label={agent.name} data-testid="agent-icon-hero">
        {agent.emoji}
      </span>
    );
  }
  return (
    <img src={iconUrl} alt={agent.name} draggable={false} className="object-cover" style={{ width: size, height: size, borderRadius: radius }} data-testid="agent-icon-hero" />
  );
}

function LastSession({ info, branch, baseDir, onBrowse }: {
  info: LastSessionInfo;
  branch?: string;
  baseDir?: string;
  onBrowse?: () => void;
}) {
  const meta = [
    info.lastActiveAt ? formatAgo(info.lastActiveAt) : null,
    info.durationMs > 0 ? formatShortDuration(info.durationMs) : null,
    info.costUsd > 0 ? formatUsd(info.costUsd) : null,
  ].filter(Boolean).join(' · ');
  const files = info.filesModified.map((f) => relativeTo(f, baseDir));
  const more = files.length - FILES_SHOWN;

  return (
    <section className="w-full mt-[30px] text-left" aria-label="Last session" data-testid="last-session">
      <SectionHead title="Last session" right={meta || undefined} />
      {info.summary && <Markdown text={info.summary} className="pt-0.5 pb-2.5 text-[13px] leading-[1.55] text-ctp-subtext1 break-words line-clamp-4" />}
      {!info.summary && info.loading && info.sessionId && (
        <p className="pt-0.5 pb-2.5 text-[13px] text-ctp-overlay1" aria-live="polite" data-testid="last-session-loading">Loading the last session…</p>
      )}
      {branch && (
        <div className="h-[30px] flex items-center gap-2 px-2 -mx-2 min-w-0" data-testid="last-session-branch">
          <span className="flex-shrink-0 text-ctp-overlay1 flex"><BranchIcon /></span>
          <span className="font-mono text-xs text-ctp-text truncate">{branch}</span>
          {info.hasGit && info.ahead > 0 && (
            <span className="text-xs text-ctp-overlay1 whitespace-nowrap">
              {plural(info.ahead, 'commit')} ahead{info.remote ? ` of ${info.remote}` : ''}
            </span>
          )}
          {info.hasGit && (
            <span className="ml-auto text-xs text-ctp-overlay1 whitespace-nowrap">
              {info.uncommitted > 0 ? `${plural(info.uncommitted, 'uncommitted file')}` : 'nothing uncommitted'}
            </span>
          )}
        </div>
      )}
      {files.slice(0, FILES_SHOWN).map((f) => <FileRow key={f} path={f} height={30} />)}
      {(more > 0 || onBrowse) && (
        <div className="h-7 flex items-center text-xs text-ctp-overlay1">
          {more > 0 && <span>{plural(more, 'more file')}</span>}
          {onBrowse && (
            <button type="button" onClick={onBrowse} className="ml-auto text-ctp-accent hover:underline cursor-pointer focus-ring rounded" data-testid="browse-sessions-link">
              Browse sessions
            </button>
          )}
        </div>
      )}
    </section>
  );
}

// Re-export with old name for backwards compatibility during migration
export { SleepingAgent as SleepingClaude };
