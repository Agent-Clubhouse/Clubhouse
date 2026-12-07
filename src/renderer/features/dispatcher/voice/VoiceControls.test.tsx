/**
 * The voice controls in jsdom with a mocked getUserMedia and RTCPeerConnection
 * and a mocked preload: the microphone is asked for only on start, the
 * indicator shows whenever a microphone track is live, and every way the view
 * or the call ends stops the microphone.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VOICE_DISPATCHER_FLAG, type VoiceMediaOffer, type VoicePrepareResult, type VoiceSessionEnded } from '../../../../shared/voice';
import { VoiceControls, usageMinutes } from './VoiceControls';
import { FAKE_ANSWER, FAKE_OFFER, FakePeer, FakeStream } from './__tests__/voice-fakes';

const streams: FakeStream[] = [];
const peers: FakePeer[] = [];
const getUserMedia = vi.fn(async () => { const s = new FakeStream(); streams.push(s); return s; });
const startSession = vi.fn(async (_media: VoiceMediaOffer) => ({ ok: true as const, sessionId: 'live_1', answerSdp: FAKE_ANSWER }));
const stopSession = vi.fn(async () => undefined);
const ended = new Set<(e: VoiceSessionEnded) => void>();
const flagListeners = new Set<(enabled: boolean) => void>();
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
  const w = window as unknown as { clubhouse: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    app: { ...(w.clubhouse?.app as object), getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flag })) },
    voice: {
      getKeyStatus: vi.fn(), checkKeyAgain: vi.fn(), startSession, stopSession, isDisclosureAccepted, acceptDisclosure, prepare, getUsage,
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
    expect(startSession.mock.calls).toEqual([[{ transport: 'webrtc', offerSdp: FAKE_OFFER }]]);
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

  it.each(['expired', 'turned_off', 'window_closed', 'connection_lost', 'provider_ended'] as const)('main ending the session (%s) turns them off', async (reason) => {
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

  it('a call left quiet too long turns them off and says why', async () => {
    render(<VoiceControls />);
    await talk();
    act(() => { for (const l of [...ended]) l({ sessionId: 'live_1', reason: 'idle' }); });
    expect(liveTracks()).toHaveLength(0);
    expect(indicator()).toBeNull();
    expect(screen.getByTestId('voice-error')).toHaveTextContent('Voice ended after a few quiet minutes.');
  });

  it('asks main to prepare before the microphone, every call, and asks for none when main refuses', async () => {
    render(<VoiceControls />);
    await talk();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(getUserMedia.mock.invocationCallOrder[0]);
    fireEvent.click(screen.getByTestId('voice-stop'));
    prepare.mockResolvedValueOnce({ ok: false, code: 'off', message: 'Voice is turned off in Experimental settings.' });
    fireEvent.click(screen.getByTestId('voice-start'));
    expect(await screen.findByTestId('voice-error')).toHaveTextContent('Voice is turned off in Experimental settings.');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledTimes(1);
  });
});

describe('VoiceControls usage', () => {
  it("shows today's minutes and estimated cost quietly, and reads it again when a call ends", async () => {
    render(<VoiceControls />);
    expect(await screen.findByTestId('voice-usage')).toHaveTextContent('Today: 12 min, about $0.50');
    await talk();
    usageToday = { minutes: 15, dollars: 0.65 };
    fireEvent.click(screen.getByTestId('voice-stop'));
    await waitFor(() => expect(screen.getByTestId('voice-usage')).toHaveTextContent('Today: 15 min, about $0.65'));
  });

  it('a few seconds of use read "<1 min", not "0 min"', async () => {
    usageToday = { minutes: 0.2, dollars: 0.01 };
    render(<VoiceControls />);
    expect(await screen.findByTestId('voice-usage')).toHaveTextContent('Today: <1 min, about $0.01');
  });

  it.each([[0, '0 min'], [0.2, '<1 min'], [0.49, '<1 min'], [0.5, '1 min'], [12.4, '12 min']])('usageMinutes(%s) is %s', (minutes, text) => {
    expect(usageMinutes(minutes)).toBe(text);
  });

  it('hides the line when the usage can\'t be read or is malformed', async () => {
    usageToday = { minutes: -1, dollars: 'free' };
    render(<VoiceControls />);
    await waitFor(() => expect(getUsage).toHaveBeenCalled());
    expect(screen.queryByTestId('voice-usage')).toBeNull();
  });

  it('nothing stops on it: a large day still starts a call', async () => {
    usageToday = { minutes: 600, dollars: 30 };
    render(<VoiceControls />);
    expect(await screen.findByTestId('voice-usage')).toHaveTextContent('Today: 600 min, about $30.00');
    await talk();
  });
});

describe('VoiceControls disclosure', () => {
  const disclosure = () => screen.queryByTestId('voice-disclosure');

  it('shows the disclosure before the first call, with no microphone until Start voice', async () => {
    disclosureAccepted = false;
    render(<VoiceControls />);
    fireEvent.click(await screen.findByTestId('voice-start'));
    const dialog = await screen.findByTestId('voice-disclosure');
    expect(dialog).toHaveTextContent('Before you talk to the Dispatcher');
    expect(dialog).toHaveTextContent('Your voice goes to OpenAI');
    expect(dialog).toHaveTextContent('OPENAI_API_KEY from your environment');
    expect(dialog).toHaveTextContent('A call costs about $0.05 a minute while it is active, dropping to $0.02 a minute after a minute of quiet.');
    expect(dialog).toHaveTextContent('A call ends after 5 quiet minutes.');
    expect(dialog.textContent).not.toMatch(/limit|per day|for the day|\$1\.00|\$3\.00/);
    expect(dialog).toHaveTextContent('Voice never answers approvals or permission requests.');
    expect(getUserMedia).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(acceptDisclosure).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('voice-stop')).toHaveTextContent('Stop talking'));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(disclosure()).toBeNull();
  });

  it('Cancel asks for nothing: no microphone, no session, nothing recorded', async () => {
    disclosureAccepted = false;
    render(<VoiceControls />);
    fireEvent.click(await screen.findByTestId('voice-start'));
    fireEvent.click(await screen.findByTestId('voice-disclosure-cancel'));
    await waitFor(() => expect(disclosure()).toBeNull());
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(startSession).not.toHaveBeenCalled();
    expect(acceptDisclosure).not.toHaveBeenCalled();
    expect(screen.getByTestId('voice-start')).toBeInTheDocument();
  });

  it('once accepted it is not shown again', async () => {
    render(<VoiceControls />);
    await talk();
    expect(isDisclosureAccepted).toHaveBeenCalled();
    expect(disclosure()).toBeNull();
    expect(acceptDisclosure).not.toHaveBeenCalled();
  });

  it('a failed read of the answer shows the disclosure instead of starting', async () => {
    isDisclosureAccepted.mockRejectedValueOnce(new Error('no preload'));
    render(<VoiceControls />);
    fireEvent.click(await screen.findByTestId('voice-start'));
    expect(await screen.findByTestId('voice-disclosure')).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('a failed save of the answer says so and asks for no microphone', async () => {
    disclosureAccepted = false;
    acceptDisclosure.mockRejectedValueOnce(new Error('disk'));
    render(<VoiceControls />);
    fireEvent.click(await screen.findByTestId('voice-start'));
    fireEvent.click(await screen.findByTestId('voice-disclosure-accept'));
    expect(await screen.findByTestId('voice-error')).toHaveTextContent("Voice couldn't save your answer. Try again.");
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
