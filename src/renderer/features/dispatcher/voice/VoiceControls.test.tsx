/**
 * The voice controls in jsdom with a mocked getUserMedia and RTCPeerConnection
 * and a mocked preload: the microphone is asked for only on start, the
 * indicator shows whenever a microphone track is live, and every way the view
 * or the call ends stops the microphone.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VOICE_DISPATCHER_FLAG, type VoiceSessionEnded } from '../../../../shared/voice';
import { VoiceControls } from './VoiceControls';
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream } from './__tests__/voice-fakes';

const streams: FakeStream[] = [];
const peers: FakePeer[] = [];
const getUserMedia = vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; });
const startSession = vi.fn(async (_offer: string) => ({ ok: true as const, sessionId: 'live_1', answerSdp: FAKE_ANSWER }));
const stopSession = vi.fn(async () => undefined);
const ended = new Set<(e: VoiceSessionEnded) => void>();
const flagListeners = new Set<(enabled: boolean) => void>();
let flag = true;
/** Main's notice that the voice flag was saved, as every window hears it. */
function saveFlag(enabled: boolean) {
  flag = enabled;
  act(() => { for (const l of [...flagListeners]) l(enabled); });
}

function install() {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('RTCPeerConnection', class extends FakePeer { constructor() { super(); peers.push(this); } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
  const w = window as unknown as { clubhouse: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    app: { ...(w.clubhouse?.app as object), getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flag })) },
    voice: {
      getKeyStatus: vi.fn(), checkKeyAgain: vi.fn(), startSession, stopSession,
      onSessionEnded: (l: (e: VoiceSessionEnded) => void) => { ended.add(l); return () => { ended.delete(l); }; },
      onFlagChanged: (l: (enabled: boolean) => void) => { flagListeners.add(l); return () => { flagListeners.delete(l); }; },
    },
  };
}

const tracks = () => streams.flatMap((s) => s.tracks);
const liveTracks = () => tracks().filter((t) => t.readyState === 'live');
const indicator = () => screen.queryByTestId('voice-mic-indicator');

/** The indicator shows exactly when a microphone track is live. */
function expectIndicatorMatchesMic() {
  expect(!!indicator()).toBe(liveTracks().length > 0);
}

async function talk() {
  fireEvent.click(await screen.findByTestId('voice-start'));
  await screen.findByTestId('voice-stop');
  await waitFor(() => expect(screen.getByTestId('voice-stop')).toHaveTextContent('Stop talking'));
  expect(indicator()).toBeInTheDocument();
  expectIndicatorMatchesMic();
}

beforeEach(() => {
  streams.length = 0;
  peers.length = 0;
  ended.clear();
  flagListeners.clear();
  getUserMedia.mockClear();
  startSession.mockClear();
  stopSession.mockClear();
  flag = true;
  install();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('VoiceControls', () => {
  it('shows nothing with the voice flag off and never asks for the microphone', async () => {
    flag = false;
    const { container } = render(<VoiceControls />);
    await waitFor(() => expect(window.clubhouse.app.getExperimentalSettings).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('asks for the microphone only after Talk, and sends main only the offer', async () => {
    render(<VoiceControls />);
    await screen.findByTestId('voice-start');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(indicator()).toBeNull();
    await talk();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(startSession.mock.calls).toEqual([[FAKE_OFFER]]);
    expect(peers[0].setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: FAKE_ANSWER });
  });

  it('Stop talking turns the microphone and the indicator off', async () => {
    render(<VoiceControls />);
    await talk();
    fireEvent.click(screen.getByTestId('voice-stop'));
    expect(liveTracks()).toHaveLength(0);
    expect(indicator()).toBeNull();
    expect(peers[0].close).toHaveBeenCalled();
    expect(stopSession).toHaveBeenCalledWith('live_1');
  });

  it('follows the flag as it is saved: turning it off ends the call and says so', async () => {
    render(<VoiceControls />);
    await talk();
    saveFlag(false);
    expect(liveTracks()).toHaveLength(0);
    expect(indicator()).toBeNull();
    expect(stopSession).toHaveBeenCalledWith('live_1');
    expect(screen.getByTestId('voice-turned-off')).toHaveTextContent('Voice was turned off.');
    expect(screen.queryByTestId('voice-start')).toBeNull();
    saveFlag(true);
    expect(await screen.findByTestId('voice-start')).toBeInTheDocument();
    expect(screen.queryByTestId('voice-turned-off')).toBeNull();
  });

  it('appears when the flag is turned on after the view opened', async () => {
    flag = false;
    const { container } = render(<VoiceControls />);
    await waitFor(() => expect(window.clubhouse.app.getExperimentalSettings).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    saveFlag(true);
    expect(await screen.findByTestId('voice-start')).toBeInTheDocument();
  });

  it('says where the talk shows when the chat is in its own window', async () => {
    render(<VoiceControls poppedOut />);
    expect(await screen.findByTestId('voice-popout-note')).toHaveTextContent("What you say shows in the Dispatcher's own window.");
  });

  it.each(['expired', 'turned_off', 'window_closed', 'connection_lost', 'content'] as const)('main ending the session (%s) turns them off', async (reason) => {
    render(<VoiceControls />);
    await talk();
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason }); });
    expect(liveTracks()).toHaveLength(0);
    expectIndicatorMatchesMic();
    expect(screen.getByTestId('voice-start')).toBeInTheDocument();
  });

  it('shows why when main refuses, with the microphone off', async () => {
    startSession.mockResolvedValueOnce({ ok: false, code: 'no_key', message: 'OPENAI_API_KEY was not found. Set it in your shell, then choose Check again.' } as never);
    render(<VoiceControls />);
    fireEvent.click(await screen.findByTestId('voice-start'));
    expect(await screen.findByTestId('voice-error')).toHaveTextContent('OPENAI_API_KEY was not found');
    expect(liveTracks()).toHaveLength(0);
    expect(indicator()).toBeNull();
  });

  it('a failed connection turns them off', async () => {
    render(<VoiceControls />);
    await talk();
    act(() => peers[0].fail());
    expect(liveTracks()).toHaveLength(0);
    expect(indicator()).toBeNull();
    expect(screen.getByTestId('voice-error')).toHaveTextContent('Voice lost its connection.');
  });

  it('closing the view turns them off and ends the session', async () => {
    const { unmount } = render(<VoiceControls />);
    await talk();
    unmount();
    expect(liveTracks()).toHaveLength(0);
    expect(stopSession).toHaveBeenCalled();
  });

  it.each(['pagehide', 'beforeunload'])('the window going away (%s) turns them off', async (type) => {
    render(<VoiceControls />);
    await talk();
    act(() => { window.dispatchEvent(new Event(type)); });
    expect(liveTracks()).toHaveLength(0);
    expect(indicator()).toBeNull();
    expect(stopSession).toHaveBeenCalled();
  });

  it('the indicator goes off if the microphone goes away on its own', async () => {
    render(<VoiceControls />);
    await talk();
    act(() => tracks()[0].lose());
    expect(indicator()).toBeNull();
  });
});
