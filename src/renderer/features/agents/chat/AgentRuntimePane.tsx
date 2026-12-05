import { ANTIGRAVITY_PROVIDER_ID } from '../../../../shared/providers/antigravity';
import { ANTIGRAVITY_CLI_TRANSCRIPT_UNAVAILABLE } from '../antigravity-transcript';
import { ProviderRecoveryNotice } from './ProviderRecoveryNotice';
import { FOCUS_ACTIVE_TERMINAL_EVENT } from '../AgentTerminal';
/**
 * Picks the agent pane's view: ChatView for agents running in the chat
 * runtime, the terminal otherwise. With the Chat flag saved off it renders the
 * terminal from the first paint, and loads the chat view only for an agent main
 * says is still live in chat: one started before Chat went off, seen from a
 * window opened after.
 *
 * The Chat / CLI switch hands the agent over by setting its runtime
 * override and restarting it with resume, so the CLI keeps its context
 * (docs/structured-chat-research.md §7.1, decision 8: switch freely when idle;
 * during a turn, confirm "Interrupt and switch?" first).
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { isAgentRuntimeInfo, isRuntimeSwitchResult, type AgentRuntimeSwitchResult } from '../../../../shared/agent-runtime-switch';
import type { AgentRuntimeMode, ChatAgentRuntimeInfo } from '../../../../shared/chat';
import { chatEventCount, useChatStore } from '../../../stores/chatStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useToastStore } from '../../../stores/toastStore';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { RemoteChatContext, type RemoteChatInfo } from './remote-chat';
import { findLocalProject, useLocalProject } from '../../dispatcher/dispatcherStore';
import { ConfirmDestructiveAction } from '../../../components/ConfirmDestructiveAction';
import { TerminalPaneToolbar } from '../pane/AgentPaneToolbar';
import { AgentDetails } from '../details/AgentDetails';
import { HelperHeader } from '../helpers/HelperHeader';
import { SetupChangedBar } from '../../managed/SetupChangedBar';
import { DetailsToggle } from '../details/DetailsToggle';
import { useAgentDetailsStore } from '../details/detailsStore';
import { useNarrow } from '../pane/useNarrow';
import { ChangesReview } from '../review/ChangesReview';
import { useAgentReview } from '../review/useAgentReview';
import { isNewChromeEnabled } from '../../../chrome/chromeFlag';
import type { ChatViewContext } from './ChatView';
import { isRunningState } from './view-model';
import { rendererLog } from '../../../plugins/renderer-logger';
import { recordBreadcrumb } from '../../../telemetry/breadcrumbs';
import { loadChatFlag, resetChatFlag, useChatFlag } from './chat-flag';

const ChatView = lazy(() => import('./ChatView'));

const SWITCH_LOG_NS = 'ui:chat:switch';

export { loadChatFlag, useChatFlag };

/** For tests and for the Chat view setting. */
export function resetChatFlagCache(): void {
  resetChatFlag();
  runtimeCache.clear();
}

interface RuntimeDisplayInfo extends ChatAgentRuntimeInfo { switchAvailable?: boolean; hostRuntimeKnown?: boolean }
const NO_CHAT: RuntimeDisplayInfo = { chat: false, live: false, chatAvailable: false };

/** For an agent on another desktop, that desktop's name; null for this machine's agents. */
function useRemoteChatMachine(agent: Agent): RemoteChatInfo | null {
  const satelliteId = isRemoteProjectId(agent.projectId) ? parseNamespacedId(agent.id)?.satelliteId ?? null : null;
  const name = useAnnexClientStore((s) => (satelliteId ? s.satellites.find((sat) => sat.id === satelliteId)?.alias ?? null : null));
  return useMemo(() => (satelliteId ? { machineName: name || 'another computer' } : null), [satelliteId, name]);
}

/** A chat runtime is running the agent now. Older answers have no `live`; their `chat` meant the same. */
export function isChatLive(info: ChatAgentRuntimeInfo): boolean {
  return info.live ?? info.chat;
}

/** Created, spawning or waking: its runtime may not have started yet. */
export function isAgentStarting(agent: Pick<Agent, 'status'>): boolean {
  return agent.status === 'creating' || agent.status === 'spawning' || agent.status === 'waking';
}

/**
 * Last known runtime per agent: a pane remounting for an agent starts from it
 * instead of NO_CHAT. `starting` records whether it was asked while the agent
 * was starting, so an answer from before a wake (terminal, since nothing ran)
 * isn't shown for the wake itself (#2206).
 */
const runtimeCache = new Map<string, { info: RuntimeDisplayInfo; starting: boolean }>();

function cachedInfo(agentId: string, starting: boolean): RuntimeDisplayInfo | null {
  const cached = runtimeCache.get(agentId);
  if (!cached || (starting && !cached.starting)) return null;
  return cached.info;
}

/**
 * Which runtime the agent is in, re-checked when it starts, stops or opens a
 * chat session. While it is starting, `chat` is the runtime it is starting
 * into. Null while the first answer for an eligible agent is pending.
 *
 * Live chat events outrank a "not chat" answer (#2218): an answer that crossed
 * chat events in flight is asked again rather than shown, and chat events
 * arriving while the pane shows the terminal ask again. Main can briefly say
 * "not chat" while a chat runtime swaps sessions, and nothing else would ask
 * again once the swap finished.
 */
export function useAgentRuntimeInfo(agent: Agent, enabled: boolean, revision = 0): RuntimeDisplayInfo | null {
  const starting = isAgentStarting(agent);
  // Tagged with the agent id, so a result for a different agent is never shown,
  // and with whether it was set for an eligible agent, so the NO_CHAT set
  // before the flag loaded is never returned once it has (#2206).
  const [entry, setEntry] = useState<{ agentId: string; eligible: boolean; info: RuntimeDisplayInfo | null; hostKey?: string }>(() => ({ agentId: agent.id, eligible: true, info: cachedInfo(agent.id, starting) }));
  const chatSession = useChatStore((s) => s.agents[agent.id]?.sessionId ?? null);
  // A chat runtime runs it, as far as this window's chat events (or main's last answer) say.
  const chatLive = useChatStore((s) => s.live[agent.id] === true);
  const [recheck, setRecheck] = useState(0);
  const projectPath = useLocalProject(agent.projectId)?.path;
  const remote = isRemoteProjectId(agent.projectId);
  const remoteAddress = remote ? parseNamespacedId(agent.id) : null;
  const remoteConnection = useAnnexClientStore((state) => remoteAddress ? state.satellites.find((satellite) => satellite.id === remoteAddress.satelliteId) : undefined);
  // Coalesce ordinary status/snapshot bursts, but read a new connection or explicit switch immediately.
  const remoteRequestIdentity = useRef<string | null>(null);
  const remoteReadKey = remote ? `${remoteAddress?.satelliteId}:${remoteConnection?.connectionGeneration ?? 0}:${remoteConnection?.snapshotReceipt ?? ''}:${remoteConnection?.state ?? ''}:${revision}:${agent.status}:${agent.executionMode ?? ''}` : '';
  const eligible = agent.kind === 'durable' && (remote ? remoteConnection?.state === 'connected' : enabled);
  useEffect(() => {
    if (!eligible) { remoteRequestIdentity.current = null; setEntry({ agentId: agent.id, eligible: false, info: NO_CHAT }); return; }
    // Drop a NO_CHAT left from before the flag loaded: until the answer comes, it's the last known runtime or unknown.
    setEntry((prev) => {
      const info = cachedInfo(agent.id, starting);
      return prev.agentId === agent.id && prev.eligible && prev.info === info ? prev : { agentId: agent.id, eligible: true, info };
    });
    let cancelled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const eventsBefore = chatEventCount(agent.id);
    const apply = (info: RuntimeDisplayInfo) => {
      if (cancelled) return;
      if (!remote && !info.chat && chatEventCount(agent.id) !== eventsBefore && useChatStore.getState().live[agent.id] === true) {
        // Chat events arrived while this answer was in flight and say chat runs
        // the agent: the answer is older than them. Ask again, keeping the view.
        setRecheck((n) => n + 1);
        return;
      }
      runtimeCache.set(agent.id, { info, starting });
      // Status surfaces overlay chat state only while chat runs the agent (#2208),
      // not while it is only starting into chat.
      useChatStore.getState().setRuntimeLive(agent.id, isChatLive(info));
      setEntry({ agentId: agent.id, eligible: true, info, hostKey: remoteReadKey });
    };
    if (remoteAddress) {
      const identity = JSON.stringify([agent.id, remoteAddress.satelliteId, remoteConnection?.connectionGeneration, remoteConnection?.state, revision]);
      const immediate = remoteRequestIdentity.current !== identity;
      remoteRequestIdentity.current = identity;
      const read = () => {
        if (cancelled) return;
        void Promise.resolve().then(() => cancelled ? null : window.clubhouse.annexClient.runtimeInfo(remoteAddress.satelliteId, remoteAddress.agentId)).then((value) => {
          if (!isAgentRuntimeInfo(value, remoteAddress.agentId)) { apply(NO_CHAT); return; }
          apply({ chat: value.chat, live: value.chat, chatAvailable: value.chatAvailable,
            switchAvailable: value.switchAvailable, hostRuntimeKnown: true });
        }).catch(() => apply(NO_CHAT));
      };
      if (immediate) read();
      else refreshTimer = setTimeout(read, 100);
    } else {
      window.clubhouse.chat.getAgentRuntime(agent.id, agent.orchestrator, { projectPath, starting })
        .then((r) => apply(r ?? NO_CHAT))
        .catch(() => apply(NO_CHAT));
    }
    return () => { cancelled = true; if (refreshTimer !== undefined) clearTimeout(refreshTimer); };
  }, [eligible, agent.id, agent.orchestrator, agent.status, chatSession, projectPath, starting, recheck, revision, agent.executionMode, remoteAddress?.satelliteId, remoteAddress?.agentId, remoteConnection?.state, remoteConnection?.connectionGeneration, remoteConnection?.snapshotReceipt, remoteReadKey]);
  const showsTerminal = eligible && entry.agentId === agent.id && entry.eligible && entry.info?.chat === false;
  useEffect(() => {
    // Chat events after a "not chat" answer: chat runs it now, so ask again.
    if (showsTerminal && chatLive) setRecheck((n) => n + 1);
  }, [showsTerminal, chatLive]);
  if (!eligible) return NO_CHAT;
  if (entry.agentId !== agent.id || !entry.eligible) {
    const cached = cachedInfo(agent.id, starting);
    return remote && cached ? { ...cached, switchAvailable: false } : cached;
  }
  return remote && entry.info && entry.hostKey !== remoteReadKey ? { ...entry.info, switchAvailable: false } : entry.info;
}

/** Restart a durable agent in the other runtime, resuming its CLI session. */
export async function switchAgentRuntime(agent: Agent, mode: AgentRuntimeMode): Promise<AgentRuntimeSwitchResult> {
  const meta = { agentId: agent.id, to: mode };
  recordBreadcrumb('event', `runtime.switch.${mode}`);
  rendererLog(SWITCH_LOG_NS, 'info', 'Runtime switch requested', { meta });
  try {
    const remote = isRemoteProjectId(agent.projectId) ? parseNamespacedId(agent.id) : null;
    if (isRemoteProjectId(agent.projectId) && !remote) throw new Error('Remote agent identity unavailable');
    let result: AgentRuntimeSwitchResult;
    if (remote) {
      const project = parseNamespacedId(agent.projectId);
      if (!project || project.satelliteId !== remote.satelliteId) throw new Error('Remote agent and project do not identify the same computer');
      const expectedRuntime = agent.executionMode === 'chat' ? 'chat' : agent.executionMode === 'pty' ? 'terminal' : undefined;
      result = await window.clubhouse.annexClient.runtimeSwitch(remote.satelliteId, remote.agentId, mode, expectedRuntime);
      if (!isRuntimeSwitchResult(result, remote.agentId) || result.runtime !== mode) throw new Error('The host did not confirm the selected runtime. Refresh the agent before retrying.');
      useRemoteProjectStore.setState((state) => {
        const existing = state.remoteAgents[agent.id];
        return existing ? { remoteAgents: { ...state.remoteAgents, [agent.id]: { ...existing, executionMode: result.runtime === 'chat' ? 'chat' : 'pty' } } } : state;
      });
    } else {
      const project = findLocalProject(agent.projectId);
      if (!project) throw new Error('Project not found');
      result = await window.clubhouse.agent.switchRuntime(project.id, agent.id, mode);
      if (!isRuntimeSwitchResult(result, agent.id) || result.runtime !== mode) throw new Error('The runtime switch was not confirmed. Refresh the agent before retrying.');
      useAgentStore.setState((state) => {
        const existing = state.agents[agent.id];
        return existing ? { agents: { ...state.agents, [agent.id]: { ...existing, executionMode: result.runtime === 'chat' ? 'chat' : 'pty' } } } : state;
      });
    }
    const previous = runtimeCache.get(agent.id)?.info;
    runtimeCache.set(agent.id, { info: { ...(previous ?? NO_CHAT), chat: result.runtime === 'chat', live: result.runtime === 'chat' }, starting: false });
    useChatStore.getState().setRuntimeLive(agent.id, result.runtime === 'chat');
    rendererLog(SWITCH_LOG_NS, 'info', 'Runtime switch confirmed', { meta: { ...meta, resumed: result.resumed } });
    return result;
  } catch (err) {
    recordBreadcrumb('error', `runtime.switch_failed.${mode}`);
    rendererLog(SWITCH_LOG_NS, 'error', 'Runtime switch failed', { meta: { ...meta, error: err instanceof Error ? err.message : String(err) } });
    throw err;
  }
}

interface Props {
  agent: Agent;
  /** The terminal view, rendered unchanged when the agent isn't in chat. */
  terminal: ReactNode;
  /**
   * Show the Chat / CLI switch. Views outside the main agent pane
   * (popouts, canvas, plugins) render whichever runtime the agent is in and
   * leave switching to the main pane.
   */
  canSwitch?: boolean;
  /** Where the chat view is shown, for its behaviour and data-view-context. */
  context?: ChatViewContext;
}

/** How long the pending view stays blank before saying it's connecting, so a fast answer doesn't flash text. */
export const PENDING_NOTE_DELAY_MS = 400;

/**
 * Shown instead of the terminal while it isn't known yet whether this agent
 * runs in chat, and while the chat view loads. Blank at first, then a quiet
 * "Connecting" note if it takes a while (#2089).
 */
function RuntimePending({ agentName }: { agentName: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), PENDING_NOTE_DELAY_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="h-full bg-ctp-base flex items-center justify-center" data-testid="agent-runtime-pending" aria-busy="true">
      {slow && <span className="text-xs text-ctp-overlay1" role="status">Connecting to {agentName}…</span>}
    </div>
  );
}

export function AgentRuntimePane({ agent, terminal, canSwitch = true, context = 'main' }: Props) {
  const remoteChatMachine = useRemoteChatMachine(agent);
  const flag = useChatFlag();
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const info = useAgentRuntimeInfo(agent, flag !== null, runtimeRevision);
  // Only a local durable agent can be in chat; everything else is the terminal from the first paint.
  const couldBeChat = agent.kind === 'durable' && !isRemoteProjectId(agent.projectId);
  // Busy in either runtime: chat from its events, the terminal from hook status.
  const chatBusy = useChatStore((s) => isRunningState(s.agents[agent.id]?.state ?? null));
  const localHookState = useAgentStore((s) => s.agentDetailedStatus[agent.id]?.state);
  const remoteHookState = useRemoteProjectStore((s) => s.remoteAgentDetailedStatus[agent.id]?.state);
  const hookState = remoteChatMachine ? remoteHookState : localHookState;
  const terminalBusy = hookState === 'working' || hookState === 'needs_permission';
  const [switching, setSwitching] = useState(false);
  const [confirm, setConfirm] = useState<AgentRuntimeMode | null>(null);

  const doSwitch = useCallback(async (mode: AgentRuntimeMode) => {
    setConfirm(null);
    setSwitching(true);
    try {
      await switchAgentRuntime(agent, mode);
      setRuntimeRevision((value) => value + 1);
    } catch (err) {
      // telemetry-exempt: shown to the user; chat stays independent of telemetry (research §7.3), which maps chat events itself.
      useToastStore.getState().addToast(`Couldn't switch to ${mode === 'chat' ? 'Chat' : 'Terminal'}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSwitching(false);
    }
  }, [agent]);

  const requestSwitch = (mode: AgentRuntimeMode) => {
    const busy = mode === 'terminal' ? chatBusy : terminalBusy;
    if (busy) setConfirm(mode);
    else void doSwitch(mode);
  };

  const confirmDialog = (
    <ConfirmDestructiveAction
      open={confirm !== null}
      title="Interrupt and switch?"
      description={`${agent.name} is working. Switching to ${confirm === 'chat' ? 'Chat' : 'the Terminal view'} stops the current turn, then resumes the same session there.`}
      confirmLabel="Interrupt and switch"
      onConfirm={() => { if (confirm) void doSwitch(confirm); }}
      onCancel={() => setConfirm(null)}
    />
  );

  // Remote display and capability come from the host, regardless of this window's Chat flag.
  if (remoteChatMachine) {
    const chat = info?.hostRuntimeKnown ? info.chat : agent.executionMode === 'chat';
    const canChange = canSwitch && info?.switchAvailable === true;
    if (chat) return <>
      <RemoteChatContext.Provider value={remoteChatMachine}>
        <div className="flex flex-col h-full"><ProviderRecoveryNotice agent={agent} />
        <Suspense fallback={<RuntimePending agentName={agent.name} />}>
          <ChatView agent={agent} context={context} switching={switching} onSwitchToTerminal={canChange ? () => requestSwitch('terminal') : undefined} />
        </Suspense></div>
      </RemoteChatContext.Provider>
      {confirmDialog}
    </>;
    const terminalView = canChange && info?.chatAvailable ? <MainTerminal agent={agent} terminal={terminal} runtime={{ value: 'terminal', onChange: () => requestSwitch('chat'), disabled: switching }} /> : canSwitch ? <MainTerminal agent={agent} terminal={terminal} /> : terminal;
    return <>
      {agent.orchestrator === ANTIGRAVITY_PROVIDER_ID ? <div className="flex flex-col h-full">
        <p role="status" className="px-3 py-2 text-xs text-ctp-subtext0">{ANTIGRAVITY_CLI_TRANSCRIPT_UNAVAILABLE} This view shows the host’s CLI screen. Chat conversations recorded by Clubhouse are available in Chat.</p>
        <div className="flex-1 min-h-0">{terminalView}</div>
      </div> : terminalView}
      {confirmDialog}
    </>;
  }
  const plainTerminal = canSwitch ? <MainTerminal agent={agent} terminal={terminal} /> : <>{terminal}</>;
  if (!couldBeChat || (flag === false && !info?.chat)) return plainTerminal;
  if (flag === null || info === null) return <RuntimePending agentName={agent.name} />;

  if (info.chat) {
    // Waking into chat: wait for the chat runtime rather than show the terminal or a chat it can't take yet.
    if (!isChatLive(info) && isAgentStarting(agent)) return <RuntimePending agentName={agent.name} />;
    return (
      <>
        <Suspense fallback={<RuntimePending agentName={agent.name} />}>
          <ChatView agent={agent} context={context} switching={switching} onSwitchToTerminal={canSwitch ? () => requestSwitch('terminal') : undefined} />
        </Suspense>
        {confirmDialog}
      </>
    );
  }

  if (!info.chatAvailable || !canSwitch) return plainTerminal;

  return (
    <>
      <MainTerminal agent={agent} terminal={terminal} runtime={{ value: 'terminal', onChange: () => requestSwitch('chat'), disabled: switching }} />
      {confirmDialog}
    </>
  );
}

/** A terminal in the main pane: the pane toolbar above it and Agent details beside it (#2032). */
function MainTerminal({ agent, terminal, runtime }: { agent: Agent; terminal: ReactNode; runtime?: { value: 'terminal'; onChange: () => void; disabled?: boolean } }) {
  const paneRef = useRef<HTMLDivElement>(null);
  // Below 640px of pane there's no room beside the terminal, so details hides.
  const paneNarrow = useNarrow(paneRef);
  const detailsOpen = useAgentDetailsStore((s) => s.open) && !paneNarrow;
  const hook = useAgentStore((s) => s.agentDetailedStatus[agent.id]);
  const review = useAgentReview(agent, `${hook?.state ?? ''}:${hook?.toolName ?? ''}:${agent.status}`);
  return (
    <div ref={paneRef} className="flex flex-col h-full" data-agent-pane={agent.id}>
      <div data-testid={runtime ? 'terminal-runtime-bar' : 'terminal-pane-bar'}>
        <TerminalPaneToolbar
          agent={agent}
          runtime={runtime}
          review={review.view}
          detailsToggle={<DetailsToggle />}
          showMenu
          showName={!isNewChromeEnabled()}
        />
      </div>
      <ProviderRecoveryNotice agent={agent} onOpenTerminal={() => {
        review.view?.onClose();
        window.dispatchEvent(new Event(FOCUS_ACTIVE_TERMINAL_EVENT));
      }} />
      <HelperHeader agent={agent} />
      <SetupChangedBar agent={agent} variant="strip" />
      {review.active && review.cwd && (
        <ChangesReview agentName={agent.name} cwd={review.cwd} branch={review.branch} onChanged={review.reload} />
      )}
      {/* Hidden, not unmounted, while reviewing: the terminal keeps its session and scrollback. */}
      <div className={`flex-1 min-h-0 flex ${review.active ? 'hidden' : ''}`}>
        <div className="flex-1 min-w-0 relative">{terminal}</div>
        {detailsOpen && <AgentDetails agent={agent} branch={review.branch} onReviewAll={review.cwd ? review.open : undefined} />}
      </div>
    </div>
  );
}
