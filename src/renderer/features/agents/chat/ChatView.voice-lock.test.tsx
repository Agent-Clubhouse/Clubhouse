import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Agent, SatelliteSnapshot } from '../../../../shared/types';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import type { GrantRequest } from '../../../../shared/grant-requests';
import { createChatViewState, foldChatEvents } from '../../../stores/chatStore';
import { useAnnexClientStore, type SatelliteConnection } from '../../../stores/annexClientStore';
import { useGrantRequestStore } from '../../../stores/grantRequestStore';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { IDLE_CALL } from '../../dispatcher/voice/voice-call';
import { useVoiceCallStore } from '../../dispatcher/voice/voiceCallStore';
import { IDLE_REMOTE_CALL } from '../../dispatcher/voice-remote/remote-voice-call';
import { useRemoteVoiceCallStore } from '../../dispatcher/voice-remote/remoteVoiceCallStore';
import { GrantRequestDialog } from '../GrantRequestDialog';
import { ChatViewBody } from './ChatView';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';
import { RemoteChatContext } from './remote-chat';
import { useChatDraftStore, type ChatActions } from './useChatSession';

const VOICE_LOCK_REASON = 'Voice call in progress — end the call to send messages here.';

const localDispatcher: Agent = {
  id: 'dispatcher-chat',
  projectId: DISPATCHER_PROJECT_ID,
  name: 'Dispatcher',
  kind: 'durable',
  status: 'running',
  color: 'indigo',
};

const regularAgent: Agent = {
  id: FIXTURE_AGENT_ID,
  projectId: 'proj-1',
  name: 'gallant-swift',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
};

const remoteDispatcher: Agent = {
  id: 'remote||sat-1||remote-disp-chat',
  projectId: `remote||sat-1||${DISPATCHER_PROJECT_ID}`,
  name: 'Remote Dispatcher',
  kind: 'durable',
  status: 'running',
  color: 'indigo',
};

function makeActions(): ChatActions & { [K in keyof ChatActions]: ReturnType<typeof vi.fn> } {
  return {
    send: vi.fn(async () => ({ delivery: 'prompt' as const })),
    interrupt: vi.fn(async () => true),
    respondPermission: vi.fn(async () => true),
    answerQuestion: vi.fn(async () => true),
    setLevel: vi.fn(async () => true),
    removeQueued: vi.fn(async () => true),
  };
}

function makeSatellite(id: string, voiceCallActive: boolean, state: SatelliteConnection['state'] = 'connected'): SatelliteConnection {
  const snapshot: SatelliteSnapshot = {
    projects: [],
    agents: {},
    quickAgents: {},
    theme: {},
    orchestrators: {},
    pendingPermissions: [],
    lastSeq: 1,
    dispatcher: {
      enabled: true,
      projectId: DISPATCHER_PROJECT_ID,
      agent: { ...localDispatcher, id: 'remote-disp-chat' },
      voiceCallActive,
    },
  };
  return {
    id,
    alias: 'Studio',
    icon: 'computer',
    color: 'indigo',
    fingerprint: id,
    state,
    host: '127.0.0.1',
    mainPort: 1,
    pairingPort: 2,
    snapshot,
    lastError: null,
  };
}

const originalDispatcherApi = window.clubhouse.dispatcher;

beforeEach(() => {
  useChatDraftStore.setState({ drafts: {}, attachments: {}, pendingSends: {}, failedSends: {}, uncertainDrafts: {} });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useAnnexClientStore.setState({ satellites: [] });
  useVoiceCallStore.setState({
    call: IDLE_CALL,
    screen: 'closed',
    hosted: false,
    flag: null,
    grouped: false,
  });
  useRemoteVoiceCallStore.setState({
    call: IDLE_REMOTE_CALL,
    hosted: false,
    machine: null,
  });
  useDispatcherStore.getState().setState({
    ...DISPATCHER_OFF,
    enabled: true,
    running: true,
    chatRunning: true,
    agentId: 'dispatcher-controller',
    path: '/dispatcher',
    chatAgentId: localDispatcher.id,
    chatPath: '/dispatcher-chat',
    voiceCallActive: false,
  });
  window.clubhouse.dispatcher = {
    ...originalDispatcherApi,
    getTeaching: vi.fn(async () => ({ agents: [] })),
    onAgentCardChanged: () => () => {},
  };
});

afterEach(() => {
  cleanup();
  window.clubhouse.dispatcher = originalDispatcherApi;
  useDispatcherStore.getState().setState(null);
  useAnnexClientStore.setState({ satellites: [] });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
});

describe('Dispatcher Chat inline Composer lock during active voice calls (#5929)', () => {
  it('locks Composer inline and disables DispatcherChatIntro while voiceCallActive is true, keeps VoiceCallButton and approval cards interactive, adds no extra banner, and unlocks when the call ends', async () => {
    const actions = makeActions();
    useChatDraftStore.setState({ drafts: { [localDispatcher.id]: 'hold on' }, attachments: {} });
    useVoiceCallStore.setState({
      hosted: true,
      flag: true,
      call: { ...IDLE_CALL, phase: 'live', micLive: true },
      screen: 'hidden',
    });
    const approval: GrantRequest = {
      requestId: 'req-voice-1',
      kind: 'call',
      agentId: 'dispatcher-controller',
      agentName: 'Dispatcher',
      projectPath: '/dispatcher',
      actions: ['project.add'],
      where: 'a project',
      toolName: 'add_project',
      argumentsText: '{}',
      details: '{}',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(86400000).toISOString(),
    };
    useGrantRequestStore.getState().add(approval);

    const permissionEvents = chatFixture('claude', 'approval').map((e) => ({ ...e, agentId: localDispatcher.id }));
    const permissionState = foldChatEvents(undefined, localDispatcher.id, permissionEvents);

    render(
      <>
        <ChatViewBody agent={localDispatcher} state={permissionState} actions={actions} context="main" />
        <GrantRequestDialog />
      </>,
    );

    const composer = screen.getByTestId('chat-composer');
    const textbox = within(composer).getByRole('textbox');
    expect(textbox).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('chat-send-primary')).not.toBeDisabled();

    // Activate voice call -> Composer locks inline with no extra banner.
    act(() => {
      const current = useDispatcherStore.getState().state!;
      useDispatcherStore.getState().setState({ ...current, voiceCallActive: true });
    });

    expect(textbox).toHaveAttribute('aria-disabled', 'true');
    expect(textbox).toHaveAttribute('aria-placeholder', VOICE_LOCK_REASON);
    expect(screen.getByTestId('chat-send-primary')).toBeDisabled();
    // No separate banner element outside the composer shows the voice-lock text.
    expect(screen.queryByText(VOICE_LOCK_REASON)).not.toBeInTheDocument();

    // VoiceCallButton stays fully interactive inside the composer.
    const voiceButton = screen.getByTestId('voice-call-button');
    expect(voiceButton).not.toBeDisabled();
    fireEvent.click(voiceButton);
    expect(useVoiceCallStore.getState().screen).toBe('shown');

    // Pending permission card remains fully interactive during the voice call.
    const pinnedApproval = screen.getByTestId('chat-pinned-approval');
    const allowBtn = pinnedApproval.querySelector<HTMLButtonElement>('[data-option-kind="allow_once"]')!;
    expect(allowBtn).not.toBeDisabled();
    await act(async () => { fireEvent.click(allowBtn); });
    expect(actions.respondPermission).toHaveBeenCalledOnce();

    // Pending Clubhouse approval bar remains fully interactive during the voice call.
    const grantBar = screen.getByTestId('dispatcher-pending-approvals');
    const reviewBtn = within(grantBar).getByRole('button', { name: 'Review' });
    expect(reviewBtn).not.toBeDisabled();
    await act(async () => { fireEvent.click(reviewBtn); });
    expect(screen.getByTestId('grant-request-dialog')).toBeInTheDocument();

    // End the voice call -> Composer unlocks cleanly.
    act(() => {
      const current = useDispatcherStore.getState().state!;
      useDispatcherStore.getState().setState({ ...current, voiceCallActive: false });
    });

    expect(textbox).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('chat-send-primary')).not.toBeDisabled();
  });

  it('disables DispatcherChatIntro quick-start suggestion chips while voiceCallActive is true and re-enables them after', async () => {
    const actions = makeActions();
    useDispatcherStore.getState().setState({
      ...useDispatcherStore.getState().state!,
      voiceCallActive: true,
    });
    const emptyState = createChatViewState(localDispatcher.id);

    render(<ChatViewBody agent={localDispatcher} state={emptyState} actions={actions} context="main" />);

    const suggestions = await screen.findAllByTestId('dispatcher-suggestion');
    expect(suggestions.length).toBeGreaterThan(0);
    for (const button of suggestions) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(actions.send).not.toHaveBeenCalled();

    act(() => {
      const current = useDispatcherStore.getState().state!;
      useDispatcherStore.getState().setState({ ...current, voiceCallActive: false });
    });

    await waitFor(() => {
      for (const button of screen.getAllByTestId('dispatcher-suggestion')) {
        expect(button).not.toBeDisabled();
      }
    });
  });

  it('locks a remote Dispatcher Chat Composer from the satellite snapshot and unlocks when cleared or disconnected', () => {
    const actions = makeActions();
    useChatDraftStore.setState({ drafts: { [remoteDispatcher.id]: 'hi remote' }, attachments: {} });
    useAnnexClientStore.setState({ satellites: [makeSatellite('sat-1', true, 'connected')] });
    const events = chatFixture('claude', 'conversation').map((e) => ({ ...e, agentId: remoteDispatcher.id }));
    const remoteState = foldChatEvents(undefined, remoteDispatcher.id, events);

    render(
      <RemoteChatContext.Provider value={{ machineName: 'Studio' }}>
        <ChatViewBody agent={remoteDispatcher} state={remoteState} actions={actions} context="main" />
      </RemoteChatContext.Provider>,
    );

    const textbox = within(screen.getByTestId('chat-composer')).getByRole('textbox');
    expect(textbox).toHaveAttribute('aria-disabled', 'true');
    expect(textbox).toHaveAttribute('aria-placeholder', VOICE_LOCK_REASON);
    expect(screen.getByTestId('chat-send')).toBeDisabled();

    act(() => {
      useAnnexClientStore.setState({ satellites: [makeSatellite('sat-1', false, 'connected')] });
    });

    expect(textbox).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('chat-send')).not.toBeDisabled();

    // Re-lock then disconnect satellite -> does not stay stuck locked.
    act(() => {
      useAnnexClientStore.setState({ satellites: [makeSatellite('sat-1', true, 'connected')] });
    });
    expect(textbox).toHaveAttribute('aria-disabled', 'true');
    act(() => {
      useAnnexClientStore.setState({ satellites: [makeSatellite('sat-1', true, 'disconnected')] });
    });
    expect(textbox).toHaveAttribute('aria-disabled', 'false');
  });

  it('never locks regular non-Dispatcher agents while a Dispatcher voice call is active', () => {
    const actions = makeActions();
    useChatDraftStore.setState({ drafts: { [regularAgent.id]: 'normal message' }, attachments: {} });
    useDispatcherStore.getState().setState({
      ...useDispatcherStore.getState().state!,
      voiceCallActive: true,
    });
    const state = foldChatEvents(undefined, regularAgent.id, chatFixture('claude', 'conversation'));

    render(<ChatViewBody agent={regularAgent} state={state} actions={actions} context="main" />);

    const textbox = within(screen.getByTestId('chat-composer')).getByRole('textbox');
    expect(textbox).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('chat-send')).not.toBeDisabled();
  });
});
