/**
 * The window's voice call in jsdom, with a mocked getUserMedia and
 * RTCPeerConnection and a mocked preload: VoiceCallHost owns the call (as
 * the app shell does), the composer's VoiceCallButton starts it, and the
 * Dispatcher view's call screen slot (VoiceControls) shows it. The
 * microphone is asked for only on start, every way the call ends stops it, and
 * leaving the Dispatcher view never does (#5158).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { VOICE_DISPATCHER_FLAG, type VoiceMediaOffer, type VoicePrepareResult, type VoiceSessionEnded, type VoiceTranscriptChanged } from '../../../../shared/voice';
import type { DispatcherState } from '../../../../shared/dispatcher-types';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useDispatcherStore } from '../dispatcherStore';
import { useChatStore } from '../../../stores/chatStore';
import type { ChatEvent } from '../../../../shared/chat';
import { groupChatItems } from '../group-chat';
import { VoiceControls } from './VoiceControls';
import { VoiceCallHost } from './VoiceCallHost';
import { VoiceCallButton } from './VoiceCallButton';
import { CosmicIndicatorV3 } from './indicator/CallIndicator';
import { VoiceCallPill } from './VoiceCallPill';
import type { LevelContext, LevelMeterDeps } from './useAudioLevel';
import { resetVoiceCallStoreForTests, useVoiceCallStore, voiceCall } from './voiceCallStore';
import { useVoiceUsage, usageMinutes } from './useVoiceUsage';
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream } from './__tests__/voice-fakes';

const CHAT = 'disp_chat';
const streams: FakeStream[] = [];
const peers: FakePeer[] = [];
const getUserMedia = vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; });
const startSession = vi.fn(async (_media: VoiceMediaOffer) => ({ ok: true as const, sessionId: 'live_1', answerSdp: FAKE_ANSWER }));
const stopSession = vi.fn(async () => undefined);
const ended = new Set<(e: VoiceSessionEnded) => void>();
const flagListeners = new Set<(enabled: boolean) => void>();
const wordsListeners = new Set<(changed: VoiceTranscriptChanged) => void>();
let flag = true;
let disclosureAccepted = true;
const isDisclosureAccepted = vi.fn(async () => disclosureAccepted);
const acceptDisclosure = vi.fn(async () => { disclosureAccepted = true; });
const prepare = vi.fn(async (): Promise<VoicePrepareResult> => ({ ok: true }));
let usageToday: unknown = { minutes: 12.4, dollars: 0.5 };
const getUsage = vi.fn(async () => usageToday);
/** Main's notice that the voice flag was saved, as every window hears it. */
function saveFlag(enabled: boolean) {
  flag = enabled;
  act(() => { for (const l of [...flagListeners]) l(enabled); });
}

function install() {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('RTCPeerConnection', class extends FakePeer { constructor() { super(); peers.push(this); } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  const w = window as unknown as { clubhouse: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    app: { ...(w.clubhouse?.app as object), getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flag })) },
    voice: {
      getKeyStatus: vi.fn(), checkKeyAgain: vi.fn(), startSession, stopSession, isDisclosureAccepted, acceptDisclosure, prepare, getUsage,
      onSessionEnded: (l: (e: VoiceSessionEnded) => void) => { ended.add(l); return () => { ended.delete(l); }; },
      onFlagChanged: (l: (enabled: boolean) => void) => { flagListeners.add(l); return () => { flagListeners.delete(l); }; },
      onTranscriptChanged: (l: (changed: VoiceTranscriptChanged) => void) => { wordsListeners.add(l); return () => { wordsListeners.delete(l); }; },
    },
  };
  useDispatcherStore.setState({
    project: { id: 'dispatcher', name: 'Dispatcher', path: '/tmp/dispatcher' } as never,
    state: { enabled: true, running: true, agentId: 'disp_ctl', chatAgentId: CHAT, chatPath: '/tmp/dispatcher' } as unknown as DispatcherState,
  });
  useAgentStore.setState({ agents: { [CHAT]: { id: CHAT, projectId: 'dispatcher', name: 'Dispatcher', kind: 'durable', status: 'running', color: 'teal' } as Agent } });
}

const tracks = () => streams.flatMap((s) => s.tracks);
const liveTracks = () => tracks().filter((t) => t.readyState === 'live');
const overlay = () => screen.queryByTestId('voice-call-overlay');
const callButton = () => screen.queryByTestId('voice-call-button');

/**
 * The app shell (the host), the composer's call button for a chat, and, while
 * `view` is on, the Dispatcher view's call screen slot. Navigating away is
 * turning `view` off: the slot unmounts, the host stays.
 */
/** A level meter whose context the tests can see closing. Its frames run only when a test runs them, at `meterAmp`. */
const contexts: Array<{ close: ReturnType<typeof vi.fn> }> = [];
let meterAmp = 0;
const meterFrames: Array<() => void> = [];
const meter: LevelMeterDeps = {
  createContext: () => {
    const ctx = {
      createMediaStreamSource: () => ({ connect: () => undefined, disconnect: () => undefined }),
      createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData: (a: Float32Array) => { a.fill(meterAmp); } }),
      close: vi.fn(async () => undefined),
    };
    contexts.push(ctx);
    return ctx as unknown as LevelContext;
  },
  requestFrame: (cb) => { meterFrames.push(cb); return meterFrames.length; },
  cancelFrame: () => { meterFrames.length = 0; },
};
const runMeterFrame = () => act(() => { for (const cb of meterFrames.splice(0)) cb(); });

/** The accessible status regions (not those under aria-hidden) whose text changes while `run` runs. */
function statusChanges(run: () => void): HTMLElement[] {
  const watched = screen.getAllByRole('status').map((el) => {
    const o = new MutationObserver(() => undefined);
    o.observe(el, { subtree: true, childList: true, characterData: true });
    return { el, o };
  });
  run();
  return watched.filter(({ o }) => { const n = o.takeRecords().length; o.disconnect(); return n > 0; }).map(({ el }) => el);
}

function App({ agentId = CHAT, initialView = true, pending = 0 }: { agentId?: string; initialView?: boolean; pending?: number }) {
  const [view, setView] = useState(initialView);
  return (
    <>
      <VoiceCallHost>
        <VoiceCallPill pending={pending} onExpand={() => setView(true)} levelDeps={meter} reducedMotion />
      </VoiceCallHost>
      <button type="button" onClick={() => setView((v) => !v)} data-testid="navigate">navigate</button>
      {view && (
        <div data-testid="dispatcher-view">
          <VoiceControls reducedMotion levelDeps={{ createContext: () => null, requestFrame: () => 0, cancelFrame: () => undefined }} />
          <VoiceCallButton agentId={agentId} />
        </div>
      )}
    </>
  );
}

async function talk() {
  fireEvent.click(await screen.findByTestId('voice-call-button'));
  await waitFor(() => expect(overlay()).toHaveAttribute('data-status', 'active'));
  expect(liveTracks()).toHaveLength(1);
}

beforeEach(() => {
  resetVoiceCallStoreForTests();
  contexts.length = 0;
  meterAmp = 0;
  meterFrames.length = 0;
  streams.length = 0;
  peers.length = 0;
  ended.clear();
  flagListeners.clear();
  wordsListeners.clear();
  getUserMedia.mockClear();
  startSession.mockClear();
  stopSession.mockClear();
  isDisclosureAccepted.mockClear();
  acceptDisclosure.mockReset();
  acceptDisclosure.mockImplementation(async () => { disclosureAccepted = true; });
  prepare.mockReset();
  prepare.mockImplementation(async () => ({ ok: true }));
  getUsage.mockClear();
  usageToday = { minutes: 12.4, dollars: 0.5 };
  flag = true;
  disclosureAccepted = true;
  install();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the composer call button (#5161)', () => {
  it('is a labelled button for this computer\'s Dispatcher chat, reached by Tab and pressed with Enter', async () => {
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole('button', { name: 'Start voice call' });
    expect(button).toHaveAttribute('type', 'button');
    expect(getUserMedia).not.toHaveBeenCalled();
    button.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(overlay()).toHaveAttribute('data-status', 'active'));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('is hidden with the voice flag off, and never asks for the microphone', async () => {
    flag = false;
    render(<App />);
    await waitFor(() => expect(window.clubhouse.app.getExperimentalSettings).toHaveBeenCalled());
    await act(async () => undefined);
    expect(callButton()).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    saveFlag(true);
    expect(await screen.findByTestId('voice-call-button')).toBeInTheDocument();
  });

  it('is hidden for any other chat (another computer\'s Dispatcher, a project agent)', async () => {
    render(<App agentId="remote_dispatcher_chat" />);
    await waitFor(() => expect(useVoiceCallStore.getState().flag).toBe(true));
    expect(callButton()).toBeNull();
  });

  it('is hidden where no host owns calls (a popout window)', async () => {
    render(<VoiceCallButton agentId={CHAT} />);
    await act(async () => undefined);
    expect(callButton()).toBeNull();
  });

  it('during a call it brings the call screen back', async () => {
    render(<App />);
    await talk();
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(overlay()).toBeNull();
    const button = screen.getByRole('button', { name: 'Show voice call' });
    fireEvent.click(button);
    expect(overlay()).toHaveAttribute('data-status', 'active');
    expect(startSession).toHaveBeenCalledTimes(1);
  });
});

describe('the window\'s voice call', () => {
  it('shows successive chat replies during a call, after switching views, and on its ended screen', async () => {
    useChatStore.getState().reset(CHAT);
    useChatStore.setState((s) => ({ loaded: { ...s.loaded, [CHAT]: true } }));
    render(<App />);
    await talk();
    let seq = 0;
    const emit = (type: ChatEvent['type'], data: unknown) => act(() => {
      useChatStore.getState().applyEvent({ v: 2, agentId: CHAT, sessionId: 'call-chat', seq: ++seq, ts: Date.now() + 1, type, data } as ChatEvent);
    });
    emit('user_message', { messageId: 'spoken', source: 'voice', delivery: 'prompt', content: [{ type: 'text', text: 'Check the build' }] });
    emit('agent_message', { messageId: 'first', text: 'Checking the build.' });
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('Checking the build.');
    emit('user_message', { messageId: 'news', source: 'mcp', delivery: 'prompt', content: [{ type: 'text', text: '[FROM:Clubhouse] News for the user. Tell them in your own words.' }] });
    emit('agent_message_chunk', { messageId: 'second', text: 'The build ' });
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('The build');
    emit('agent_message', { messageId: 'second', text: 'The build passed.' });
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('The build passed.');
    expect(screen.getByTestId('voice-call-transcript')).not.toHaveTextContent('News for the user');
    fireEvent.click(screen.getByTestId('navigate'));
    fireEvent.click(screen.getByTestId('navigate'));
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('The build passed.');
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'provider_ended' }); });
    expect(overlay()).toHaveAttribute('data-status', 'ended');
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('The build passed.');
    const shown = groupChatItems(useChatStore.getState().agents[CHAT].items, { ownAgentIds: new Set([CHAT]) });
    expect(shown.filter((i) => i.kind === 'agent_message').map((i) => i.text)).toEqual(['Checking the build.', 'The build passed.']);
    useChatStore.getState().reset(CHAT);
  });

  it('keeps showing what is said on the call while none of it reaches the chat', async () => {
    useChatStore.getState().reset(CHAT);
    useChatStore.setState((s) => ({ loaded: { ...s.loaded, [CHAT]: true } }));
    render(<App />);
    await talk();
    act(() => {
      useChatStore.getState().applyEvent({ v: 2, agentId: CHAT, sessionId: 'call-chat', seq: 1, ts: Date.now(), type: 'agent_message', data: { messageId: 'r', text: 'I need an approval.' } } as ChatEvent);
    });
    const at = Date.now() + 1;
    const hear = (...texts: string[]) => act(() => {
      const turns = texts.map((text, seq) => ({ seq, speaker: seq % 2 ? 'voice' as const : 'person' as const, at: at + seq, text }));
      for (const l of [...wordsListeners]) l({ sessionId: 'live_1', turns });
    });
    const lines = () => [...screen.getByTestId('voice-call-transcript').querySelectorAll(':scope > li')].map((li) => li.textContent?.trim());
    hear('Can you approve that?', 'It needs you in');
    // One voice (#5252): once spoken call turns arrive, the chat model's written agent_message stays out of the call transcript.
    expect(lines()).toEqual(['YouCan you approve that?', 'DispatcherIt needs you in']);
    hear('Can you approve that?', 'It needs you in Clubhouse.', 'Okay.');
    expect(lines().slice(1)).toEqual(['DispatcherIt needs you in Clubhouse.', 'YouOkay.']);
    // Still there once the call ends on its own.
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'provider_ended' }); });
    expect(overlay()).toHaveAttribute('data-status', 'ended');
    expect(lines()).toHaveLength(3);
    expect(wordsListeners.size).toBe(0);
    useChatStore.getState().reset(CHAT);
  });

  it.each(['sleeping', 'error'] as const)('stops when the Dispatcher chat becomes %s while the pill is showing', async (status) => {
    render(<App />);
    await talk();
    fireEvent.click(screen.getByTestId('navigate'));
    expect(screen.getByTestId('voice-call-pill-status')).toHaveTextContent('On call');
    act(() => useAgentStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: { ...s.agents[CHAT], status } } })));
    expect(screen.getByTestId('voice-call-pill-status')).toHaveTextContent('Call ended');
    expect(screen.getByTestId('voice-call-pill-ended-message')).toHaveTextContent('Voice ended because the Dispatcher stopped.');
    expect(liveTracks()).toHaveLength(0);
    expect(peers[0].close).toHaveBeenCalledTimes(1);
    expect(stopSession.mock.calls).toEqual([['live_1']]);
    expect(flag).toBe(true);
  });

  it('asks for the microphone only after the call button, and sends main only the offer', async () => {
    render(<App />);
    await screen.findByTestId('voice-call-button');
    expect(getUserMedia).not.toHaveBeenCalled();
    await talk();
    expect(startSession.mock.calls).toEqual([[{ transport: 'webrtc', offerSdp: FAKE_OFFER }]]);
    expect(peers[0].setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: FAKE_ANSWER });
  });

  it('leaving the Dispatcher view never ends the call, and coming back shows it again (#5158)', async () => {
    render(<App />);
    await talk();
    fireEvent.click(screen.getByTestId('navigate'));
    expect(screen.queryByTestId('dispatcher-view')).toBeNull();
    expect(liveTracks()).toHaveLength(1);
    expect(peers[0].close).not.toHaveBeenCalled();
    expect(stopSession).not.toHaveBeenCalled();
    expect(useVoiceCallStore.getState().call.phase).toBe('live');
    fireEvent.click(screen.getByTestId('navigate'));
    expect(overlay()).toHaveAttribute('data-status', 'active');
    expect(startSession).toHaveBeenCalledTimes(1);
  });

  it('Hang up turns the microphone off, closes the connection and tells main once', async () => {
    render(<App />);
    await talk();
    // The timer runs from when the call connected, and stops where it ended.
    expect(useVoiceCallStore.getState().connectedAt).toEqual(expect.any(Number));
    expect(useVoiceCallStore.getState().endedAt).toBeNull();
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(useVoiceCallStore.getState().endedAt).toEqual(expect.any(Number));
    expect(liveTracks()).toHaveLength(0);
    expect(peers[0].close).toHaveBeenCalledTimes(1);
    expect(stopSession.mock.calls).toEqual([['live_1']]);
    expect(overlay()).toBeNull();
    // The window going away afterwards tells main nothing more.
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(stopSession).toHaveBeenCalledTimes(1);
  });

  it('follows the flag as it is saved: turning it off ends the call and says so', async () => {
    render(<App />);
    await talk();
    saveFlag(false);
    expect(liveTracks()).toHaveLength(0);
    expect(stopSession).toHaveBeenCalledWith('live_1');
    expect(overlay()).toHaveAttribute('data-status', 'ended');
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice ended because it or the Dispatcher was turned off.');
    expect(callButton()).toBeNull();
  });

  it.each(['expired', 'turned_off', 'window_closed', 'connection_lost', 'provider_ended', 'idle'] as const)('main ending the session (%s) turns the microphone off', async (reason) => {
    render(<App />);
    await talk();
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason }); });
    expect(liveTracks()).toHaveLength(0);
    expect(stopSession).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Start voice call' })).toBeInTheDocument();
  });

  it('a call left quiet too long says why', async () => {
    render(<App />);
    await talk();
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'idle' }); });
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice ended after a few quiet minutes.');
  });

  it('shows why when main refuses, with the microphone off', async () => {
    startSession.mockResolvedValueOnce({ ok: false, code: 'no_key', message: 'OPENAI_API_KEY was not found. Set it in your shell, then choose Check again.' } as never);
    render(<App />);
    fireEvent.click(await screen.findByTestId('voice-call-button'));
    expect(await screen.findByTestId('voice-call-ended-message')).toHaveTextContent('OPENAI_API_KEY was not found');
    expect(liveTracks()).toHaveLength(0);
  });

  it('a failed connection turns the microphone off and says so', async () => {
    render(<App />);
    await talk();
    act(() => peers[0].fail());
    expect(liveTracks()).toHaveLength(0);
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice lost its connection.');
  });

  it('the app shell going away ends the call and tells main once', async () => {
    const { unmount } = render(<App />);
    await talk();
    unmount();
    expect(liveTracks()).toHaveLength(0);
    expect(peers[0].close).toHaveBeenCalledTimes(1);
    expect(stopSession).toHaveBeenCalledTimes(1);
  });

  it.each(['pagehide', 'beforeunload'])('the window going away (%s) ends the call', async (type) => {
    render(<App />);
    await talk();
    act(() => { window.dispatchEvent(new Event(type)); });
    expect(liveTracks()).toHaveLength(0);
    expect(stopSession).toHaveBeenCalledTimes(1);
  });

  it('asks main to prepare before the microphone, every call, and asks for none when main refuses', async () => {
    render(<App />);
    await talk();
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(getUserMedia.mock.invocationCallOrder[0]);
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    prepare.mockResolvedValueOnce({ ok: false, code: 'off', message: 'Voice is turned off in Dispatcher settings.' });
    fireEvent.click(screen.getByTestId('voice-call-button'));
    expect(await screen.findByTestId('voice-call-ended-message')).toHaveTextContent('Voice is turned off in Dispatcher settings.');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledTimes(1);
  });

  it('shows no cost or minutes on the Dispatcher view (#5160)', async () => {
    render(<App />);
    await talk();
    expect(screen.queryByTestId('voice-usage')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Today:/);
  });
});

describe('the disclosure', () => {
  const disclosure = () => screen.queryByTestId('voice-disclosure');

  it('shows before the first call, with no microphone until Start voice', async () => {
    disclosureAccepted = false;
    render(<App />);
    fireEvent.click(await screen.findByTestId('voice-call-button'));
    const dialog = await screen.findByTestId('voice-disclosure');
    expect(dialog).toHaveTextContent('Before you talk to the Dispatcher');
    expect(dialog).toHaveTextContent('Voice never answers approvals or permission requests.');
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(overlay()).toHaveAttribute('data-status', 'active'));
    expect(acceptDisclosure).toHaveBeenCalledTimes(1);
    expect(disclosure()).toBeNull();
  });

  it('Cancel asks for nothing: no microphone, no session, nothing recorded', async () => {
    disclosureAccepted = false;
    render(<App />);
    fireEvent.click(await screen.findByTestId('voice-call-button'));
    fireEvent.click(await screen.findByTestId('voice-disclosure-cancel'));
    await waitFor(() => expect(disclosure()).toBeNull());
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(startSession).not.toHaveBeenCalled();
    expect(acceptDisclosure).not.toHaveBeenCalled();
  });

  it('a failed read of the answer shows the disclosure instead of starting', async () => {
    isDisclosureAccepted.mockRejectedValueOnce(new Error('no preload'));
    render(<App />);
    fireEvent.click(await screen.findByTestId('voice-call-button'));
    expect(await screen.findByTestId('voice-disclosure')).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('a failed save of the answer asks for no microphone', async () => {
    disclosureAccepted = false;
    acceptDisclosure.mockRejectedValueOnce(new Error('disk'));
    render(<App />);
    fireEvent.click(await screen.findByTestId('voice-call-button'));
    fireEvent.click(await screen.findByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(useVoiceCallStore.getState().disclosureError).toBe("Voice couldn't save your answer. Try again."));
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});

describe('useVoiceUsage (for the voice settings card, #5160)', () => {
  function Usage({ phase }: { phase: 'idle' | 'live' }) {
    const usage = useVoiceUsage(phase);
    return usage ? <span data-testid="usage">{usageMinutes(usage.minutes)} ${usage.dollars.toFixed(2)}</span> : null;
  }

  it("reads today's minutes and cost from main, and again when the phase changes", async () => {
    const { rerender } = render(<Usage phase="idle" />);
    expect(await screen.findByTestId('usage')).toHaveTextContent('12 min $0.50');
    usageToday = { minutes: 15, dollars: 0.65 };
    rerender(<Usage phase="live" />);
    await waitFor(() => expect(screen.getByTestId('usage')).toHaveTextContent('15 min $0.65'));
  });

  it('is null when the usage is malformed', async () => {
    usageToday = { minutes: -1, dollars: 'free' };
    render(<Usage phase="idle" />);
    await waitFor(() => expect(getUsage).toHaveBeenCalled());
    expect(screen.queryByTestId('usage')).toBeNull();
  });

  it.each([[0, '0 min'], [0.2, '<1 min'], [0.49, '<1 min'], [0.5, '1 min'], [12.4, '12 min']])('usageMinutes(%s) is %s', (minutes, text) => {
    expect(usageMinutes(minutes)).toBe(text);
  });
});

describe('the call pill (#5158)', () => {
  // The indicator loads with the first call (#4515); these tests are about what it shows once it has.
  beforeAll(async () => { await CosmicIndicatorV3.preload(); });

  const pill = () => screen.queryByTestId('voice-call-pill');

  async function away() {
    render(<App pending={1} />);
    await talk();
    fireEvent.click(screen.getByTestId('navigate'));
  }

  it('shows bottom-right once the call screen is gone, with avatar, ring, status, time, mute, hang-up and expand', async () => {
    render(<App />);
    await talk();
    expect(pill()).toBeNull();
    fireEvent.click(screen.getByTestId('navigate'));
    const p = screen.getByRole('region', { name: 'Voice call with Dispatcher' });
    expect(p).toHaveClass('fixed', 'bottom-4', 'right-4');
    expect(screen.getByTestId('voice-call-pill-ring')).toHaveAttribute('data-motion', 'reduced');
    expect(screen.getByTestId('voice-call-pill-status')).toHaveTextContent('On call');
    expect(screen.getByRole('timer')).toHaveTextContent('00:00');
    expect(screen.getByRole('button', { name: 'Mute' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open call screen' })).toBeInTheDocument();
  });

  it('shows on the Dispatcher view too after Show chat, with focus on it', async () => {
    render(<App />);
    await talk();
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(pill()).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open call screen' })).toHaveFocus());
  });

  it('expand brings back the full call screen and the pill goes', async () => {
    await away();
    fireEvent.click(screen.getByRole('button', { name: 'Open call screen' }));
    expect(screen.getByTestId('dispatcher-view')).toBeInTheDocument();
    expect(overlay()).toHaveAttribute('data-status', 'active');
    expect(pill()).toBeNull();
    expect(stopSession).not.toHaveBeenCalled();
  });

  it('mute in the pill mirrors the call: the track goes silent, and unmutes again', async () => {
    await away();
    const mute = screen.getByRole('button', { name: 'Mute' });
    fireEvent.click(mute);
    expect(mute).toHaveAttribute('aria-pressed', 'true');
    expect(useVoiceCallStore.getState().call.muted).toBe(true);
    expect(tracks()[0].enabled).toBe(false);
    expect(tracks()[0].readyState).toBe('live');
    expect(screen.getByTestId('voice-call-pill-muted')).toHaveTextContent('Muted');
    fireEvent.click(mute);
    expect(mute).toHaveAttribute('aria-pressed', 'false');
    expect(tracks()[0].enabled).toBe(true);
    expect(stopSession).not.toHaveBeenCalled();
  });

  it('mounts the compact cosmic indicator (#5173) at 56px; the approval waiting is in the pill\'s words, not on the indicator (#5678)', async () => {
    await away();
    const ring = screen.getByTestId('voice-call-pill-ring');
    expect(ring).toHaveClass('w-14', 'h-14');
    const indicator = within(ring).getByTestId('cosmic-indicator');
    expect(indicator).toHaveAttribute('data-state', 'listen');
    // Hidden from assistive tech: the pill owns the call's announcements.
    expect(within(ring).getByRole('status', { hidden: true })).toHaveTextContent(/^Voice call: listening$/);
    expect(screen.getByTestId('voice-call-pill-pending')).toHaveTextContent('1 waiting');
  });

  it('announces through the pill\'s own regions only: the indicator\'s is hidden, a mute or a speak/listen flip changes at most one', async () => {
    await away();
    const ring = screen.getByTestId('voice-call-pill-ring');
    expect(ring).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getAllByRole('status').filter((el) => ring.contains(el))).toEqual([]);
    const onMute = statusChanges(() => { fireEvent.click(screen.getByRole('button', { name: 'Mute' })); });
    expect(onMute.length).toBeLessThanOrEqual(1);
    expect(onMute.filter((el) => ring.contains(el))).toEqual([]);
    // The Dispatcher starts speaking: the indicator turns, and no accessible region says so.
    act(() => { peers[0].ontrack?.({ streams: [new FakeStream()] }); });
    const onFlip = statusChanges(() => { meterAmp = 0.3; runMeterFrame(); });
    expect(within(ring).getByTestId('cosmic-indicator')).toHaveAttribute('data-state', 'speak');
    expect(onFlip).toEqual([]);
  });

  it('shows the struck-through mic in the indicator at the pill size while muted', async () => {
    await away();
    const ring = screen.getByTestId('voice-call-pill-ring');
    expect(within(ring).queryByTestId('cosmic-indicator-muted')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    const icon = within(ring).getByTestId('cosmic-indicator-muted');
    // 10% of 56px is under 12px, so the 12px floor is what sizes it here.
    expect(icon).toHaveClass('min-w-[12px]', 'min-h-[12px]');
    expect(icon.querySelector('svg')).not.toBeNull();
    expect(within(ring).getByTestId('cosmic-indicator')).toHaveAttribute('data-muted', 'true');
    expect(within(ring).getByRole('status', { hidden: true })).toHaveTextContent('Voice call: microphone muted');
  });

  it('hang-up ends the call gracefully: tracks stopped, peer and audio context closed, main told once, pill gone', async () => {
    render(<App />);
    await talk();
    fireEvent.click(screen.getByTestId('navigate'));
    // The pill's ring meters the Dispatcher's voice while the call is on.
    act(() => { peers[0].ontrack?.({ streams: [new FakeStream()] }); });
    expect(contexts.length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));
    expect(liveTracks()).toHaveLength(0);
    expect(peers[0].close).toHaveBeenCalledTimes(1);
    for (const ctx of contexts) expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(stopSession.mock.calls).toEqual([['live_1']]);
    expect(pill()).toBeNull();
  });

  it('a call ended some other way says so in the pill until closed', async () => {
    await away();
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'connection_lost' }); });
    expect(screen.getByTestId('voice-call-pill-status')).toHaveTextContent('Call ended');
    expect(screen.getByTestId('voice-call-pill-ended-message')).toHaveTextContent('Voice lost its connection.');
    expect(screen.queryByRole('button', { name: 'Hang up' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(pill()).toBeNull();
  });

  it('muted with the screen hidden, a call that ended offers no Mute, and nothing unmutes it', async () => {
    render(<App />);
    await talk();
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    // Away from the Dispatcher view, so the end shows in the pill.
    fireEvent.click(screen.getByTestId('navigate'));
    const [track] = tracks();
    expect(track.enabled).toBe(false);
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'connection_lost' }); });
    expect(screen.getByTestId('voice-call-pill-status')).toHaveTextContent('Call ended');
    expect(screen.queryByRole('button', { name: 'Mute' })).toBeNull();
    expect(screen.queryByTestId('voice-call-pill-muted')).toBeNull();
    // Even asked directly, an ended call can't be unmuted: its track stays stopped and silent.
    act(() => { voiceCall.setMuted(false); });
    expect(useVoiceCallStore.getState().call).toMatchObject({ phase: 'idle', muted: false, micLive: false });
    expect(track.readyState).toBe('ended');
    expect(track.enabled).toBe(false);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledTimes(1);
    // Back on the Dispatcher view, the ended call screen offers no mute either.
    fireEvent.click(screen.getByTestId('navigate'));
    expect(overlay()).toHaveAttribute('data-status', 'ended');
    expect(screen.queryByTestId('voice-call-mute')).toBeNull();
    expect(screen.queryByRole('button', { name: /mute/i })).toBeNull();
  });

  it('shows waiting requests as a neutral count and offers nothing that answers one', async () => {
    await away();
    const p = screen.getByTestId('voice-call-pill');
    expect(screen.getByTestId('voice-call-pill-pending')).toHaveTextContent('1 waiting');
    const names = Array.from(p.querySelectorAll('button')).map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(['Mute', 'Hang up', 'Open call screen']);
    expect(p.textContent).not.toMatch(/Allow|Deny|Approve|Review/);
  });

  it('is not shown with no call', async () => {
    render(<App initialView={false} />);
    await waitFor(() => expect(useVoiceCallStore.getState().flag).toBe(true));
    expect(pill()).toBeNull();
  });
});
