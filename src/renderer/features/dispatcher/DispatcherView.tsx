import { isRecoveryTerminal } from '../../../shared/provider-recovery';
import { DispatcherRecoveryTerminal } from './DispatcherRecoveryTerminal';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useAgentStore } from '../../stores/agentStore';
import { AgentTerminal } from '../agents/AgentTerminal';
import { AgentRuntimePane } from '../agents/chat/AgentRuntimePane';
import { SleepingAgent } from '../agents/SleepingAgent';
import { HeadlessAgentView } from '../agents/HeadlessAgentView';
import { Button } from '../../components/Button';
import { useDispatcherAgentId, useDispatcherStore } from './dispatcherStore';
import { DispatcherSetup } from './DispatcherSetup';
import { SetupOffer } from './SetupOffer';
import { useDispatcherDebug, useDispatcherDebugTarget, useDispatcherWorkOpen } from './dispatcherDebug';
import { useSelectedDispatcherHelper } from './dispatcherHelpers';
import { TabList, tabPanelProps } from '../../components/TabList';
import { DispatcherInspector } from './inspector/DispatcherInspector';
import { DispatcherHelperDebugView, DispatcherHelperView, DispatcherScribeDebugView, DispatcherWorkView } from './DispatcherWorkView';
import { usePopouts } from '../../hooks/usePopouts';
import { PoppedOutPlaceholder } from '../popout/PoppedOutPlaceholder';
import { useFollowedLead, useLeadStore } from './leadStore';
import { FollowerDispatcherView } from './FollowerDispatcherView';
import { useRemoteDispatcherSelection } from './remoteDispatcherSelection';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { resolveRemoteDispatcherTarget } from './remoteDispatcherTarget';
import { RemoteDispatcherDetails } from './RemoteDispatcherDetails';
import { RemoteControllerChatView } from './RemoteControllerChatView';
import { RemoteApprovals } from './RemoteApprovals';
import { VoiceControls } from './voice/VoiceControls';
import { RemoteDispatcherCall } from './RemoteDispatcherCall';
import { VoiceCallApprovals } from './VoiceCallApprovals';

/**
 * The Dispatcher's own view (#2538): the same agent pane a project agent
 * gets (chat or terminal, the sleeping view, Agent details), shown without
 * an active project. Its settings live in Settings > Dispatcher, which the
 * ⋯ menu and the details Settings card link to.
 *
 * Until it is set up (#3047) the view shows setup instead, and setup opened
 * again from the chat or its menu shows here too. After Set up later, a line
 * above the chat offers it again.
 *
 * With the debug view on (#3188), its controller's row shows that agent's chat
 * here instead, read-only.
 *
 * While its chat is popped out (#3235) the view shows where it went, as a
 * project agent's pane does; setup still shows here.
 *
 * On a computer following another's lead (#3352), the view is the lead's chat
 * (FollowerDispatcherView) until a person takes back.
 *
 * With the debug view on, an Inspect tab beside its chat (#3912) shows what it
 * works from: instructions, skills and memory (DispatcherInspector). The chat
 * stays mounted while Inspect shows. With debug off there is no tab and
 * nothing is fetched.
 *
 * With experimental voice on, a call starts from the call button in this
 * computer's running chat's composer (VoiceCallButton); what is said goes
 * into that chat. The call belongs to the window (VoiceCallHost), so leaving
 * this view never ends it. While its screen shows, it covers the view
 * (VoiceControls, VoiceCallOverlay), with the chat's own approval cards under
 * the avatar (VoiceCallApprovals).
 */
export function DispatcherView() {
  const agentId = useDispatcherAgentId();
  const agent = useAgentStore((s) => (agentId ? s.agents[agentId] : undefined));
  const loadError = useDispatcherStore((s) => s.loadError);
  const retryLoad = useDispatcherStore((s) => s.retryLoad);
  const state = useDispatcherStore((s) => s.state);
  const setupOpen = useDispatcherStore((s) => s.setupOpen);
  const setSetupOpen = useDispatcherStore((s) => s.setSetupOpen);
  const workOpen = useDispatcherWorkOpen();
  const debugTarget = useDispatcherDebugTarget();
  const selectedHelper = useSelectedDispatcherHelper();
  const { findAgentPopout } = usePopouts();
  const followed = useFollowedLead();
  const remoteMachine = useRemoteDispatcherSelection((s) => s.machine);
  const remoteController = useRemoteDispatcherSelection((s) => s.controller);
  const localSelected = useRemoteDispatcherSelection((s) => s.local);
  const approvalsOnly = useRemoteDispatcherSelection((s) => s.approvalsOnly);
  const satellites = useAnnexClientStore((s) => s.satellites);
  // Another computer's Dispatcher picked in the sidebar: looked up by its machine, the same from either side.
  const remoteTarget = remoteMachine ? resolveRemoteDispatcherTarget(remoteMachine, satellites, followed?.state.lead?.machine) : null;
  const remoteChat = remoteTarget?.kind === 'chat' ? remoteTarget.chat : null;
  const remoteId = remoteChat?.id ?? null;
  const remoteAgent = useRemoteProjectStore((s) => remoteId ? s.remoteAgents[remoteId] : undefined);

  // A pick that has become the followed lead is the follower view now, not a pick: otherwise Take back would keep it.
  const pickIsLead = remoteTarget?.kind === 'lead';
  useEffect(() => {
    if (pickIsLead && !remoteController) useRemoteDispatcherSelection.getState().select(null, false);
  }, [pickIsLead, remoteController]);


  const debug = useDispatcherDebug();
  const [tab, setTab] = useState<InspectTab>('chat');
  const tabsId = useId();
  useEffect(() => { if (!debug) setTab('chat'); }, [debug]);
  const withInspect = (content: ReactNode): ReactNode => (debug
    ? <InspectTabs idPrefix={tabsId} tab={tab} onTab={setTab}>{content}</InspectTabs>
    : content);

  // While the voice call screen is up, what is behind it (the chat, setup's offer) is inert, so Tab stays on the screen.
  const [callScreen, setCallScreen] = useState(false);

  // A false→true change is what moves focus into the terminal (AgentTerminal).
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setFocused(true));
    return () => cancelAnimationFrame(raf);
  }, [agentId]);

  if (remoteMachine && remoteController) return <RemoteControllerChatView key={remoteMachine} machine={remoteMachine} />;
  if (remoteTarget?.kind === 'details') return <RemoteDispatcherDetails machineId={remoteMachine!} />;
  // The live copy follows run state; the snapshot's copy shows it until that arrives.
  if (remoteChat) {
    const shown = remoteAgent ?? remoteChat;
    if (isRecoveryTerminal(shown) && !localSelected && !approvalsOnly && satellites.some((sat) => sat.fingerprint.toLowerCase() === remoteMachine?.toLowerCase() && sat.state === 'connected')) return <DispatcherRecoveryTerminal key={`${shown.id}:${shown.providerRecovery!.attemptId}`} agent={shown} isSelectionCurrent={() => {
      const pick = useRemoteDispatcherSelection.getState();
      if (pick.machine !== remoteMachine || pick.controller || pick.local || pick.approvalsOnly) return false;
      const target = resolveRemoteDispatcherTarget(pick.machine!, useAnnexClientStore.getState().satellites, useLeadStore.getState().state?.lead?.machine);
      return target.kind === 'chat' && target.chat.id === shown.id;
    }} />;
    // Experimental voice: Call sits above the other computer's chat; its call screen covers the view.
    return (
      <div className="relative h-full flex flex-col bg-ctp-base" data-testid="remote-dispatcher-view">
        <RemoteDispatcherCall machine={remoteMachine} agent={shown} />
        <div className="flex-1 min-h-0"><AgentRuntimePane key={remoteChat.id} agent={{ ...shown, executionMode: 'chat' }} terminal={null} canSwitch={false} /></div>
      </div>
    );
  }

  if (selectedHelper) return <DispatcherHelperView key={selectedHelper} agentId={selectedHelper} />;
  if (debugTarget?.kind === 'helper') return <DispatcherHelperDebugView key={debugTarget.agentId} agentId={debugTarget.agentId} />;
  if (debugTarget?.kind === 'scribe') return <DispatcherScribeDebugView key={debugTarget.scribeId} scribeId={debugTarget.scribeId} fallbackAgentId={debugTarget.agentId} />;
  if (workOpen && state?.agentId) return <DispatcherWorkView agentId={state.agentId} />;

  // Following another computer's lead (#3352): its chat, with this computer's kept one click away.
  if (followed && state?.chatAgentId) {
    return <FollowerDispatcherView earlier={localSelected} onEarlierChange={(earlier) => useRemoteDispatcherSelection.getState().select(null, earlier)} lead={followed} localChatId={state.chatAgentId} localName={agent?.name ?? state.config?.name ?? 'Dispatcher'} />;
  }

  const setupStatus = state?.setup?.status;
  if (state?.config && (setupStatus === 'pending' || setupOpen)) {
    return (
      <div className="relative h-full bg-ctp-base" data-testid="dispatcher-view" data-agent-id={agentId ?? undefined}>
        <DispatcherSetup state={state} reopened={setupStatus !== 'pending'} onClose={() => setSetupOpen(false)} />
      </div>
    );
  }

  // Voice needs this computer's running Dispatcher chat: none while it sleeps, has failed or runs headless.
  const notRunning = !!agent && (agent.status === 'sleeping' || agent.status === 'error' || agent.headless);

  const popout = agentId ? findAgentPopout(agentId) : undefined;
  if (agent && popout) {
    // A call already on keeps its screen in this window, outside Inspect.
    return (
      <div className="relative h-full flex flex-col bg-ctp-base" data-testid="dispatcher-view" data-agent-id={agent.id}>
        {notRunning ? null : <VoiceControls onScreenChange={setCallScreen} approvals={() => <VoiceCallApprovals />} />}
        <div className="flex-1 min-h-0" inert={callScreen} data-testid="dispatcher-behind-call">{withInspect(<PoppedOutPlaceholder type="agent" name={agent.name} agentId={agent.id} windowId={popout.windowId} />)}</div>
      </div>
    );
  }

  if (!agent) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 bg-ctp-base" data-testid="dispatcher-view">
        {loadError ? (
          <>
            <p role="alert" className="max-w-md text-center text-sm text-ctp-error" data-testid="dispatcher-load-error">
              Couldn’t load the Dispatcher. {loadError}
            </p>
            <Button onClick={retryLoad}>Retry</Button>
          </>
        ) : (
          <p className="text-sm text-ctp-subtext0" role="status">Loading the Dispatcher</p>
        )}
      </div>
    );
  }

  let pane: React.ReactNode;
  if (agent.status === 'sleeping' || agent.status === 'error') pane = <SleepingAgent agent={agent} details />;
  else if (agent.headless) pane = <HeadlessAgentView agent={agent} />;
  else pane = <AgentRuntimePane key={agent.id} agent={agent} terminal={<AgentTerminal agentId={agent.id} focused={focused} />} />;

  if (notRunning) {
    pane = <div className="h-full flex flex-col"><div className="flex-shrink-0 px-7"><RemoteApprovals /></div><div className="flex-1 min-h-0">{pane}</div></div>;
  }

  // Experimental voice: during a call its screen covers this view, outside Inspect, and what is behind it is inert;
  // the approval cards show on it, answered only by a click. The call itself belongs to the window, not this view.
  const voice = notRunning ? null : <VoiceControls onScreenChange={setCallScreen} approvals={() => <VoiceCallApprovals />} />;
  const behind = <div className="flex-1 min-h-0" inert={callScreen} data-testid="dispatcher-behind-call">{withInspect(pane)}</div>;

  if (setupStatus === 'later') {
    return (
      <div className="relative h-full flex flex-col bg-ctp-base" data-testid="dispatcher-view" data-agent-id={agent.id}>
        <div className="contents" inert={callScreen}><SetupOffer name={agent.name} /></div>
        {voice}
        {behind}
      </div>
    );
  }

  return (
    <div className="relative h-full flex flex-col bg-ctp-base" data-testid="dispatcher-view" data-agent-id={agent.id}>
      {voice}
      {behind}
    </div>
  );
}

type InspectTab = 'chat' | 'inspect';

const INSPECT_TABS: ReadonlyArray<{ id: InspectTab; label: string }> = [
  { id: 'chat', label: 'Chat' },
  { id: 'inspect', label: 'Inspect' },
];

/**
 * Chat and Inspect, in Dispatcher debug only (#3912). The chat is hidden, not
 * unmounted, so its terminal and scroll position survive a look at Inspect.
 * The inspector mounts, and so fetches, only while its tab is chosen.
 */
function InspectTabs({ idPrefix, tab, onTab, children }: { idPrefix: string; tab: InspectTab; onTab: (tab: InspectTab) => void; children: ReactNode }) {
  const inspecting = tab === 'inspect';
  return (
    <div className="h-full flex flex-col" data-testid="dispatcher-inspect-tabs">
      <TabList<InspectTab>
        label="Dispatcher view"
        idPrefix={idPrefix}
        value={tab}
        options={INSPECT_TABS}
        onChange={onTab}
        className="flex-shrink-0 flex gap-1 px-7 py-1.5 border-b border-surface-0"
        tabClassName={(selected) => `h-7 px-2.5 rounded-md text-xs cursor-pointer ${selected ? 'bg-surface-1 text-ctp-text' : 'text-ctp-subtext0 hover:bg-surface-0'}`}
        testIdPrefix="dispatcher-tab"
      />
      <div className={inspecting ? 'hidden' : 'flex-1 min-h-0'} {...(!inspecting && tabPanelProps(idPrefix, tab))} data-testid="dispatcher-chat-panel">
        {children}
      </div>
      {inspecting && (
        <div className="flex-1 min-h-0" {...tabPanelProps(idPrefix, tab)}>
          <DispatcherInspector />
        </div>
      )}
    </div>
  );
}
