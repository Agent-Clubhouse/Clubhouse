import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { DispatcherVoiceSection, voiceUnavailable } from './DispatcherVoiceSection';
import { GPT_LIVE_DESCRIPTOR, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG, VOICE_SPOKEN_APPROVALS_FLAG, type VoiceDisclosurePrompt, type VoiceMicStatus, type VoiceProviderStatus, type VoiceSettingsState } from '../../../shared/voice';
import { fakeDisclosurePrompt } from '../dispatcher/voice/__tests__/voice-fakes';
import { browserSampleDeps, startVoiceSample, type VoiceSampleDeps } from './voice-sample';

const SOURCE = { source: 'env' as const, name: 'OPENAI_API_KEY' };
const MIC_OK: VoiceMicStatus = { clubhouse: 'none', system: 'granted', platform: 'darwin' };

function gptLive(over: Partial<VoiceProviderStatus> = {}): VoiceProviderStatus {
  const info = GPT_LIVE_DESCRIPTOR;
  return {
    id: info.id, label: info.label, provider: info.provider, activePerMin: info.activePerMin, keySource: SOURCE,
    supportsPreview: true, key: 'found', voices: info.voices, defaultVoice: info.defaultVoice, voice: info.defaultVoice, ...over,
  };
}

function ready(over: Partial<VoiceSettingsState> = {}, provider: Partial<VoiceProviderStatus> = {}): VoiceSettingsState {
  return { enabled: true, disclosureAccepted: true, provider: 'gpt-live', providers: [gptLive(provider)], ...over };
}

const getSettings = vi.fn<() => Promise<VoiceSettingsState>>();
const saveChoice = vi.fn<(u: { provider: string; voice?: string }) => Promise<VoiceSettingsState>>();
const saveAzureConfig = vi.fn<(u: { endpoint: string }) => Promise<VoiceSettingsState>>();
const micStatus = vi.fn<() => Promise<VoiceMicStatus>>();
const checkKeyAgain = vi.fn();
const acceptDisclosure = vi.fn<() => Promise<void>>();
const getDisclosurePrompt = vi.fn<() => Promise<VoiceDisclosurePrompt>>();
const getUsage = vi.fn<() => Promise<unknown>>();
let sessionEnded: (() => void) | null = null;

function setPlatform(platform: 'darwin' | 'win32' | 'linux') {
  const w = window as unknown as { clubhouse?: Record<string, unknown> };
  w.clubhouse = {
    ...w.clubhouse,
    platform,
    voice: {
      ...(w.clubhouse?.voice as object),
      getSettings, saveChoice, saveAzureConfig, micStatus, checkKeyAgain, getDisclosurePrompt, acceptDisclosure, getUsage,
      onFlagChanged: () => () => undefined,
      onSessionEnded: (cb: () => void) => { sessionEnded = cb; return () => { sessionEnded = null; }; },
    },
  };
}

/** A sample player that records what it was asked to do and plays nothing. */
function fakeSampleDeps() {
  const calls = { createPeer: 0, playSample: 0, stopSample: [] as string[], endTimer: null as (() => void) | null };
  let resolvePlay: (v: unknown) => void = () => undefined;
  const deps = (): VoiceSampleDeps => ({
    createPeer: () => {
      calls.createPeer++;
      return {
        addTrack: vi.fn(), close: vi.fn(), set ontrack(_v: unknown) { /* ignored */ },
        createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\noffer' }),
        setLocalDescription: async () => undefined,
        localDescription: { sdp: 'v=0\r\noffer' },
        setRemoteDescription: async () => undefined,
      } as unknown as RTCPeerConnection;
    },
    createSilence: () => ({ track: {} as MediaStreamTrack, stream: {} as MediaStream, close: () => undefined }),
    playSample: () => { calls.playSample++; return new Promise((r) => { resolvePlay = r as never; }) as never; },
    stopSample: async (id) => { calls.stopSample.push(id); },
    playRemote: () => undefined,
    setTimer: (fn) => { calls.endTimer = fn; return 1; },
    clearTimer: () => undefined,
  });
  return { calls, deps, answer: (v: unknown) => resolvePlay(v) };
}

beforeEach(() => {
  vi.clearAllMocks();
  setPlatform('darwin');
  micStatus.mockResolvedValue(MIC_OK);
  getSettings.mockResolvedValue(ready());
  saveChoice.mockImplementation(async (u) => ready({ provider: u.provider }, u.voice ? { voice: u.voice } : {}));
  acceptDisclosure.mockResolvedValue(undefined);
  getDisclosurePrompt.mockResolvedValue(fakeDisclosurePrompt(false));
  getUsage.mockResolvedValue({ minutes: 0, dollars: 0 });
  sessionEnded = null;
});

describe('Usage today', () => {
  it('shows today\'s minutes and estimated cost as plain text', async () => {
    getUsage.mockResolvedValue({ minutes: 12.4, dollars: 0.837 });
    render(<DispatcherVoiceSection name="Navi" />);
    expect(await screen.findByTestId('voice-usage-today')).toHaveTextContent('12 min, about $0.84');
    expect(screen.getByText('Usage today')).toBeInTheDocument();
  });

  it.each([
    [{ minutes: 0, dollars: 0 }, '0 min, about $0.00'],
    [{ minutes: 0.2, dollars: 0.01 }, '<1 min, about $0.01'],
  ])('reads %o as "%s"', async (u, text) => {
    getUsage.mockResolvedValue(u);
    render(<DispatcherVoiceSection name="Navi" />);
    expect(await screen.findByTestId('voice-usage-today')).toHaveTextContent(text);
  });

  it('reads again once a voice test ends, after main has heard the stop', async () => {
    const sample = fakeSampleDeps();
    render(<DispatcherVoiceSection name="Navi" sampleDeps={sample.deps} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test this voice' }));
    await waitFor(() => expect(sample.calls.playSample).toBe(1));
    sample.answer({ ok: true, sampleId: 'sample_1', answerSdp: 'v=0\r\nanswer', maxMs: 5_000 });
    await screen.findByRole('button', { name: 'Playing…' });
    getUsage.mockResolvedValue({ minutes: 0.08, dollars: 0.02 });
    sample.calls.endTimer?.();
    await waitFor(() => expect(screen.getByTestId('voice-usage-today')).toHaveTextContent('<1 min, about $0.02'));
    expect(sample.calls.stopSample).toEqual(['sample_1']);
  });

  it('reads again when a call ends', async () => {
    render(<DispatcherVoiceSection name="Navi" />);
    await screen.findByTestId('voice-usage-today');
    getUsage.mockResolvedValue({ minutes: 3, dollars: 0.2 });
    sessionEnded?.();
    await waitFor(() => expect(screen.getByTestId('voice-usage-today')).toHaveTextContent('3 min, about $0.20'));
  });

  it.each([
    ['fails', () => getUsage.mockRejectedValue(new Error('ipc'))],
    ['answers something else', () => getUsage.mockResolvedValue({ minutes: 1, dollars: 1, key: 'x' })],
  ])('is hidden when the read %s', async (_n, set) => {
    set();
    render(<DispatcherVoiceSection name="Navi" />);
    await screen.findByRole('radiogroup', { name: 'Voice provider' });
    await waitFor(() => expect(getUsage).toHaveBeenCalled());
    expect(screen.queryByTestId('voice-usage-today')).toBeNull();
  });
});

describe('voiceUnavailable', () => {
  const p = gptLive();
  it('names one reason at a time, most basic first', () => {
    const all = ready({ enabled: false, disclosureAccepted: false });
    const deniedMic: VoiceMicStatus = { clubhouse: 'refused', system: 'denied', platform: 'darwin' };
    expect(voiceUnavailable(all, gptLive({ key: 'missing' }), deniedMic)).toBe('off');
    expect(voiceUnavailable({ ...all, enabled: true }, gptLive({ key: 'missing' }), deniedMic)).toBe('no_key');
    expect(voiceUnavailable({ ...all, enabled: true }, p, deniedMic)).toBe('mic');
    expect(voiceUnavailable({ ...all, enabled: true }, p, MIC_OK)).toBe('disclosure');
    expect(voiceUnavailable(ready(), p, MIC_OK)).toBeNull();
  });

  it.each([
    ['Clubhouse refused it', { clubhouse: 'refused', system: 'granted', platform: 'darwin' }],
    ['the system denied it', { clubhouse: 'none', system: 'denied', platform: 'darwin' }],
    ['the system restricts it', { clubhouse: 'none', system: 'restricted', platform: 'darwin' }],
  ] as const)('counts the microphone as unavailable when %s', (_n, mic) => {
    expect(voiceUnavailable(ready(), p, mic)).toBe('mic');
  });

  it('does not block on a microphone that has not been asked for yet', () => {
    expect(voiceUnavailable(ready(), p, { clubhouse: 'none', system: 'not-determined', platform: 'darwin' })).toBeNull();
  });
});

describe('DispatcherVoiceSection', () => {
  it('with one provider, renders it preselected in the provider control and says Ready', async () => {
    render(<DispatcherVoiceSection name="Navi" />);
    const group = await screen.findByRole('radiogroup', { name: 'Voice provider' });
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(1);
    expect(radios[0]).toBeChecked();
    expect(group).toHaveTextContent('GPT-Live · OpenAI');
    expect(screen.getByTestId('voice-provider-status-gpt-live')).toHaveTextContent('Ready');
    expect(group).not.toHaveTextContent(/Copilot/i);
    expect(screen.getByText(/Talk with Navi by voice/)).toBeInTheDocument();
    expect(screen.queryByTestId('voice-unavailable')).toBeNull();
  });

  it('lists the provider\'s voices with the default marked and the saved choice selected, and says when a change applies', async () => {
    getSettings.mockResolvedValue(ready({}, { voice: 'cedar' }));
    render(<DispatcherVoiceSection name="Navi" />);
    const list = await screen.findByRole('listbox', { name: 'Voices' });
    expect(within(list).getAllByRole('option')).toHaveLength(38);
    expect(within(list).getByRole('option', { name: /marin \(default\)/ })).toHaveAttribute('aria-selected', 'false');
    expect(within(list).getByRole('option', { name: /^cedar/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(list).getByRole('option', { name: /pearl/ })).toHaveTextContent('English · Australian · feminine');
    expect(screen.getByText('Applies from your next call.')).toBeInTheDocument();
  });

  it('saves a picked voice for the shown provider, ids only', async () => {
    render(<DispatcherVoiceSection name="Navi" />);
    fireEvent.click(await screen.findByRole('option', { name: /^pearl/ }));
    await waitFor(() => expect(saveChoice).toHaveBeenCalledWith({ provider: 'gpt-live', voice: 'pearl' }));
    await waitFor(() => expect(screen.getByRole('option', { name: /^pearl/ })).toHaveAttribute('aria-selected', 'true'));
  });

  it('filters voices by name or detail', async () => {
    render(<DispatcherVoiceSection name="Navi" />);
    fireEvent.change(await screen.findByLabelText('Search voices'), { target: { value: 'irish' } });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^stone/), expect.stringMatching(/^willow/),
    ]);
  });

  /** The saved flags main returns, and what the switches save over them. */
  function flags(saved: Record<string, boolean>) {
    const w = window as unknown as { clubhouse: { app: Record<string, unknown> } };
    const getExperimentalSettings = vi.fn(async () => ({ ...saved }));
    const saveExperimentalSettings = vi.fn(async (next: Record<string, boolean>) => { Object.assign(saved, next); });
    w.clubhouse.app = { ...w.clubhouse.app, getExperimentalSettings, saveExperimentalSettings };
    return { saveExperimentalSettings };
  }

  it('when voice is off, shows only the Voice switch, and turning it on saves over the saved flags', async () => {
    const { saveExperimentalSettings } = flags({ goobers: true, [VOICE_DISPATCHER_FLAG]: false });
    getSettings.mockResolvedValueOnce(ready({ enabled: false })).mockResolvedValue(ready());
    render(<DispatcherVoiceSection name="Navi" />);
    const voice = await screen.findByRole('switch', { name: 'Enable voice' });
    expect(voice).not.toBeChecked();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByTestId('voice-list')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Test this voice' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Allow calls from paired devices' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Spoken approvals' })).toBeNull();
    fireEvent.click(voice);
    await waitFor(() => expect(saveExperimentalSettings).toHaveBeenCalledWith({ goobers: true, [VOICE_DISPATCHER_FLAG]: true }));
    expect(await screen.findByRole('switch', { name: 'Enable voice' })).toBeChecked();
    expect(screen.getByRole('radio')).toBeInTheDocument();
  });

  it('when voice is on, the Voice switch turns it off and nothing else is saved', async () => {
    const { saveExperimentalSettings } = flags({});
    render(<DispatcherVoiceSection name="Navi" />);
    const voice = await screen.findByRole('switch', { name: 'Enable voice' });
    expect(voice).toBeChecked();
    getSettings.mockResolvedValue(ready({ enabled: false }));
    fireEvent.click(voice);
    await waitFor(() => expect(saveExperimentalSettings).toHaveBeenCalledWith({ [VOICE_DISPATCHER_FLAG]: false }));
    expect(saveChoice).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', {}, false],
    ['saved false', { [VOICE_REMOTE_CALLS_FLAG]: false }, false],
    ['saved true', { [VOICE_REMOTE_CALLS_FLAG]: true }, true],
  ])('Allow calls from paired devices with its flag %s, and saves the change', async (_name, saved, on) => {
    const { saveExperimentalSettings } = flags({ ...saved });
    render(<DispatcherVoiceSection name="Navi" />);
    const remote = await screen.findByRole('switch', { name: 'Allow calls from paired devices' });
    await waitFor(() => expect(remote).toHaveAttribute('aria-checked', String(on)));
    fireEvent.click(remote);
    await waitFor(() => expect(saveExperimentalSettings).toHaveBeenCalledWith({ ...saved, [VOICE_REMOTE_CALLS_FLAG]: !on }));
  });

  it.each([
    ['missing (the default)', {}, false],
    ['saved false', { [VOICE_SPOKEN_APPROVALS_FLAG]: false }, false],
    ['saved true', { [VOICE_SPOKEN_APPROVALS_FLAG]: true }, true],
  ])('Spoken approvals with its flag %s, off unless turned on separately, and saves the change', async (_name, saved, on) => {
    const { saveExperimentalSettings } = flags({ ...saved });
    render(<DispatcherVoiceSection name="Navi" />);
    const spoken = await screen.findByRole('switch', { name: 'Spoken approvals' });
    await waitFor(() => expect(spoken).toHaveAttribute('aria-checked', String(on)));
    fireEvent.click(spoken);
    await waitFor(() => expect(saveExperimentalSettings).toHaveBeenCalledWith({ ...saved, [VOICE_SPOKEN_APPROVALS_FLAG]: !on }));
  });

  it('a switch that fails to save says so and reads back what is saved', async () => {
    const { saveExperimentalSettings } = flags({});
    saveExperimentalSettings.mockRejectedValueOnce(new Error('disk full'));
    render(<DispatcherVoiceSection name="Navi" />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Allow calls from paired devices' }));
    expect(await screen.findByTestId('voice-switch-error')).toHaveTextContent("Couldn't save that setting");
    expect(screen.getByRole('switch', { name: 'Allow calls from paired devices' })).not.toBeChecked();
  });

  it('when the key is missing, gives the setup steps and Check again re-reads', async () => {
    getSettings.mockResolvedValueOnce(ready({}, { key: 'missing' })).mockResolvedValue(ready());
    checkKeyAgain.mockResolvedValue(undefined);
    render(<DispatcherVoiceSection name="Navi" />);
    const why = await screen.findByTestId('voice-unavailable');
    expect(why).toHaveAttribute('data-reason', 'no_key');
    expect(screen.getByTestId('voice-provider-status-gpt-live')).toHaveTextContent('Needs a key');
    expect(why).toHaveTextContent('OPENAI_API_KEY wasn’t found in your login shell.');
    expect(within(why).getByTestId('voice-key-setup')).toHaveTextContent('export OPENAI_API_KEY=your-key');
    fireEvent.click(within(why).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByTestId('voice-unavailable')).toBeNull());
    expect(checkKeyAgain).toHaveBeenCalledTimes(1);
  });

  it('on Windows, the missing key gives setx and no Check again', async () => {
    setPlatform('win32');
    getSettings.mockResolvedValue(ready({}, { key: 'missing' }));
    render(<DispatcherVoiceSection name="Navi" />);
    const why = await screen.findByTestId('voice-unavailable');
    expect(why).toHaveTextContent('setx OPENAI_API_KEY your-key');
    expect(within(why).queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('when the microphone is denied, says where to allow it', async () => {
    micStatus.mockResolvedValue({ clubhouse: 'none', system: 'denied', platform: 'darwin' });
    render(<DispatcherVoiceSection name="Navi" />);
    const why = await screen.findByTestId('voice-unavailable');
    expect(why).toHaveAttribute('data-reason', 'mic');
    expect(why).toHaveTextContent('System Settings > Privacy & Security > Microphone');
  });

  it('when the disclosure is not accepted, Review opens it and accepting clears the reason', async () => {
    getSettings.mockResolvedValueOnce(ready({ disclosureAccepted: false })).mockResolvedValue(ready());
    render(<DispatcherVoiceSection name="Navi" />);
    const why = await screen.findByTestId('voice-unavailable');
    expect(why).toHaveAttribute('data-reason', 'disclosure');
    fireEvent.click(within(why).getByRole('button', { name: 'Review' }));
    fireEvent.click(await screen.findByRole('button', { name: /Start voice|Accept|Continue/ }));
    await waitFor(() => expect(acceptDisclosure).toHaveBeenCalledTimes(1));
    // Main checks that this is the text the person was shown.
    expect(acceptDisclosure).toHaveBeenCalledWith(expect.objectContaining({ noticeHash: '0'.repeat(64), session: 'vdc_test_session' }));
    await waitFor(() => expect(screen.queryByTestId('voice-unavailable')).toBeNull());
  });

  it('says Test this voice uses the API and is billed to the key, and starts nothing until it is clicked', async () => {
    const sample = fakeSampleDeps();
    render(<DispatcherVoiceSection name="Navi" sampleDeps={sample.deps} />);
    const button = await screen.findByRole('button', { name: 'Test this voice' });
    expect(screen.getByText(/Navi introduces itself in this voice for up to 5 seconds\. It uses the GPT-Live API and is billed to your OpenAI key\. Nothing is kept\./)).toBeInTheDocument();
    expect(sample.calls.createPeer).toBe(0);
    expect(sample.calls.playSample).toBe(0);
    fireEvent.click(button);
    await waitFor(() => expect(sample.calls.playSample).toBe(1));
  });

  it('plays one at a time: the button is disabled while a test is starting or playing', async () => {
    const sample = fakeSampleDeps();
    render(<DispatcherVoiceSection name="Navi" sampleDeps={sample.deps} />);
    const button = await screen.findByRole('button', { name: 'Test this voice' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(sample.calls.playSample).toBe(1));
    sample.answer({ ok: true, sampleId: 'sample_1', answerSdp: 'v=0\r\nanswer', maxMs: 5_000 });
    expect(await screen.findByRole('button', { name: 'Playing…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Playing…' }));
    expect(sample.calls.playSample).toBe(1);
  });

  it.each([
    ['no key', ready({}, { key: 'missing' })],
    ['no disclosure', ready({ disclosureAccepted: false })],
  ])('cannot be clicked while voice is unavailable (%s)', async (_n, state) => {
    getSettings.mockResolvedValue(state);
    render(<DispatcherVoiceSection name="Navi" sampleDeps={fakeSampleDeps().deps} />);
    expect(await screen.findByRole('button', { name: 'Test this voice' })).toBeDisabled();
  });

  it('can be clicked with the microphone denied: a test only receives audio', async () => {
    micStatus.mockResolvedValue({ clubhouse: 'refused', system: 'denied', platform: 'darwin' });
    render(<DispatcherVoiceSection name="Navi" sampleDeps={fakeSampleDeps().deps} />);
    await screen.findByTestId('voice-unavailable');
    expect(screen.getByRole('button', { name: 'Test this voice' })).not.toBeDisabled();
  });

  it('cannot be clicked while a voice choice is saving', async () => {
    let finish: (s: VoiceSettingsState) => void = () => undefined;
    saveChoice.mockImplementation(() => new Promise((r) => { finish = r; }));
    render(<DispatcherVoiceSection name="Navi" sampleDeps={fakeSampleDeps().deps} />);
    fireEvent.click(await screen.findByRole('option', { name: /^pearl/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Test this voice' })).toBeDisabled());
    finish(ready({}, { voice: 'pearl' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Test this voice' })).not.toBeDisabled());
  });

  it('shows main\'s refusal and stays clickable', async () => {
    const sample = fakeSampleDeps();
    render(<DispatcherVoiceSection name="Navi" sampleDeps={sample.deps} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Test this voice' }));
    await waitFor(() => expect(sample.calls.playSample).toBe(1));
    sample.answer({ ok: false, code: 'call_active', message: 'Voice is in a call. Test a voice after it ends.' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Voice is in a call. Test a voice after it ends.');
    expect(screen.getByRole('button', { name: 'Test this voice' })).not.toBeDisabled();
  });

  it('offers no provider or voice choice when Voice is off, only the switch, and saves nothing', async () => {
    // Since v1.0 the section shows just the intro and the Voice switch while Voice is off,
    // so there is nothing to choose: provider radios and voice options aren't rendered at all.
    getSettings.mockResolvedValue(ready({ enabled: false }));
    render(<DispatcherVoiceSection name="Navi" />);
    expect(await screen.findByRole('switch', { name: 'Enable voice' })).not.toBeChecked();
    expect(screen.queryByRole('radiogroup', { name: 'Voice provider' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(saveChoice).not.toHaveBeenCalled();
  });

  it('renders Azure Voice Live with endpoint config, token/unknown pricing never $0, and phone-unavailable note', async () => {
    const azureProvider: VoiceProviderStatus = {
      id: 'azure-voice-live',
      label: 'Azure Voice Live',
      provider: 'Microsoft Azure (your subscription)',
      pricingMode: 'token',
      activePerMin: null,
      keySource: { source: 'entra', command: 'az login' },
      key: 'missing',
      voices: [
        { id: 'en-US-AvaNeural', label: 'Ava', detail: 'English · U.S. · Azure neural voice' },
        { id: 'en-US-Harper:MAI-Voice-2-Flash', label: 'Harper (MAI)', detail: 'English · U.S. · MAI-Voice-2-Flash, preview' },
      ],
      defaultVoice: 'en-US-AvaNeural',
      voice: 'en-US-AvaNeural',
      azureEndpoint: '',
      needsConfig: true,
      supportsSample: false,
      pairedDevicesUnavailable: true,
    };
    const azureState: VoiceSettingsState = {
      enabled: true,
      disclosureAccepted: false,
      provider: 'azure-voice-live',
      providers: [gptLive(), azureProvider],
    };
    getSettings.mockResolvedValue(azureState);
    getUsage.mockResolvedValue({ minutes: 5, dollars: null, pricingMode: 'unknown' });
    saveAzureConfig.mockResolvedValue({
      ...azureState,
      providers: [gptLive(), { ...azureProvider, azureEndpoint: 'https://sample-res.cognitiveservices.azure.com', needsConfig: false, key: 'found' }],
    });

    render(<DispatcherVoiceSection name="Navi" />);
    const group = await screen.findByRole('radiogroup', { name: 'Voice provider' });
    expect(group).toHaveTextContent('Billed per token (price unknown).');
    expect(group).not.toHaveTextContent(/\$0\.00|free/i);
    expect(screen.getByTestId('voice-usage-today')).toHaveTextContent('5 min, price unknown');
    expect(screen.getByTestId('voice-usage-today').textContent).not.toMatch(/\$0|free/i);
    expect(screen.getByTestId('voice-azure-phone-note')).toHaveTextContent(/Paired-device \(phone\) calls are not available/);
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Test this voice' })).toBeDisabled();

    // Invalid http endpoint is refused locally before IPC.
    fireEvent.change(screen.getByLabelText('Foundry resource endpoint'), { target: { value: 'http://bad.example.com' } });
    fireEvent.click(screen.getByTestId('voice-azure-save-endpoint'));
    expect(await screen.findByTestId('voice-azure-config-error')).toHaveTextContent(/valid https/i);
    expect(saveAzureConfig).not.toHaveBeenCalled();

    // Valid custom-subdomain https endpoint saves through IPC.
    fireEvent.change(screen.getByLabelText('Foundry resource endpoint'), { target: { value: 'https://sample-res.cognitiveservices.azure.com' } });
    fireEvent.click(screen.getByTestId('voice-azure-save-endpoint'));
    await waitFor(() => expect(saveAzureConfig).toHaveBeenCalledWith({ endpoint: 'https://sample-res.cognitiveservices.azure.com', tenantId: '' }));
  });

  it('saves an optional Azure tenant ID, refuses a non-GUID, and names it in the sign-in command', async () => {
    const tenant = 'aaaaaaaa-0000-4000-8000-000000000001';
    const azure: VoiceProviderStatus = {
      id: 'azure-voice-live', label: 'Azure Voice Live', provider: 'Microsoft Azure', pricingMode: 'token', activePerMin: null,
      keySource: { source: 'entra', command: 'az login' }, key: 'missing', voices: [{ id: 'en-US-AvaNeural' }],
      defaultVoice: 'en-US-AvaNeural', voice: 'en-US-AvaNeural', azureEndpoint: 'https://sample-res.services.ai.azure.com',
      azureAuthStatus: 'sign_in_required', needsConfig: false,
    };
    const state: VoiceSettingsState = { enabled: true, disclosureAccepted: true, provider: 'azure-voice-live', providers: [azure] };
    getSettings.mockResolvedValue(state);
    saveAzureConfig.mockResolvedValue({ ...state, providers: [{ ...azure, azureTenantId: tenant }] });
    render(<DispatcherVoiceSection name="Navi" />);
    const input = await screen.findByLabelText('Tenant ID (optional)');
    expect(screen.getByTestId('voice-unavailable')).toHaveTextContent('Sign in to Azure with az login in your terminal');

    fireEvent.change(input, { target: { value: 'contoso.onmicrosoft.com' } });
    fireEvent.click(screen.getByTestId('voice-azure-save-endpoint'));
    expect(await screen.findByTestId('voice-azure-config-error')).toHaveTextContent(/tenant ID as a GUID/);
    expect(saveAzureConfig).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: ` ${tenant.toUpperCase()} ` } });
    fireEvent.click(screen.getByTestId('voice-azure-save-endpoint'));
    await waitFor(() => expect(saveAzureConfig).toHaveBeenCalledWith({ endpoint: azure.azureEndpoint, tenantId: tenant }));
    await waitFor(() => expect(screen.getByTestId('voice-unavailable')).toHaveTextContent(`az login --tenant ${tenant}`));
    expect(input).toHaveValue(tenant);
  });

  it('shows distinct Azure CLI not found state vs sign in with az login', async () => {
    const baseAzure: VoiceProviderStatus = {
      id: 'azure-voice-live',
      label: 'Azure Voice Live',
      provider: 'Microsoft Azure (your subscription)',
      pricingMode: 'token',
      activePerMin: null,
      keySource: { source: 'entra', command: 'az login' },
      key: 'missing',
      voices: [{ id: 'en-US-AvaNeural', label: 'Ava' }],
      defaultVoice: 'en-US-AvaNeural',
      voice: 'en-US-AvaNeural',
      azureEndpoint: 'https://sample-res.services.ai.azure.com',
      azureAuthStatus: 'cli_missing',
      needsConfig: false,
      supportsSample: false,
      pairedDevicesUnavailable: true,
    };
    getSettings.mockResolvedValueOnce({
      enabled: true,
      disclosureAccepted: false,
      provider: 'azure-voice-live',
      providers: [gptLive(), baseAzure],
    });
    const { unmount } = render(<DispatcherVoiceSection name="Navi" />);
    const whyCli = await screen.findByTestId('voice-unavailable');
    expect(whyCli).toHaveAttribute('data-reason', 'cli_missing');
    expect(screen.getByTestId('voice-provider-status-azure-voice-live')).toHaveTextContent('Azure CLI not found');
    expect(whyCli).toHaveTextContent(/Azure CLI \(az\) was not found/);
    unmount();

    getSettings.mockResolvedValueOnce({
      enabled: true,
      disclosureAccepted: false,
      provider: 'azure-voice-live',
      providers: [gptLive(), { ...baseAzure, azureAuthStatus: 'sign_in_required' }],
    });
    render(<DispatcherVoiceSection name="Navi" />);
    const whySignIn = await screen.findByTestId('voice-unavailable');
    expect(whySignIn).toHaveAttribute('data-reason', 'no_key');
    expect(screen.getByTestId('voice-provider-status-azure-voice-live')).toHaveTextContent('Needs sign-in');
    expect(whySignIn).toHaveTextContent(/Sign in to Azure with az login/);
  });

  it('shows an error and never opens the default OpenAI notice if getDisclosurePrompt rejects', async () => {
    getDisclosurePrompt.mockRejectedValue(new Error('ipc failed'));
    getSettings.mockResolvedValue(ready({ disclosureAccepted: false }));
    render(<DispatcherVoiceSection name="Navi" />);
    const why = await screen.findByTestId('voice-unavailable');
    fireEvent.click(within(why).getByRole('button', { name: 'Review' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn’t load the voice disclosure/);
    expect(screen.queryByTestId('voice-disclosure')).toBeNull();
    expect(acceptDisclosure).not.toHaveBeenCalled();
  });
});

it('bounds the picker inside the field control column and keeps tags adjacent', async () => {
  render(<DispatcherVoiceSection name="Navi" />);
  const picker = await screen.findByTestId('voice-picker');
  expect(picker).toHaveClass('w-72', 'min-w-0');
  expect(picker.parentElement).toHaveClass('flex-shrink-0');
  const rows = screen.getAllByRole('option');
  expect(rows[0]).not.toHaveClass('justify-between');
  expect(rows.find(r => r.getAttribute('aria-selected') === 'true')).toHaveClass('ring-1');
  const english = rows.map(r => !r.querySelector('.text-ctp-overlay1') || !!r.textContent?.includes('English'));
  expect(english.slice(english.indexOf(false))).not.toContain(true);
});

it('explains unsupported previews before clicking and never opens a session', async () => {
  getSettings.mockResolvedValue(ready({}, { supportsPreview: false }));
  const sample = fakeSampleDeps();
  render(<DispatcherVoiceSection name="Navi" sampleDeps={sample.deps} />);
  const button = await screen.findByRole('button', { name: 'Test this voice' });
  expect(button).toBeDisabled();
  expect(screen.getByText(/GPT-Live can't play a sample yet/)).toBeInTheDocument();
  fireEvent.click(button);
  expect(sample.calls.createPeer).toBe(0);
  expect(sample.calls.playSample).toBe(0);
});

it('reports refused audio playback and stops the sample', async () => {
  const peer = {
    addTrack: vi.fn(), close: vi.fn(), ontrack: null as null | ((event: RTCTrackEvent) => void),
    createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
    setLocalDescription: async () => undefined, localDescription: { sdp: 'offer' },
    setRemoteDescription: async () => undefined,
  };
  const audio = document.createElement('audio');
  vi.spyOn(audio, 'play').mockRejectedValue(new Error('autoplay denied'));
  const stopSample = vi.fn(async () => undefined);
  const silence = { track: {} as MediaStreamTrack, stream: {} as MediaStream, close: vi.fn() };
  const playing = await startVoiceSample({
    ...browserSampleDeps(audio), createPeer: () => peer as unknown as RTCPeerConnection, createSilence: () => silence,
    playSample: async () => ({ ok: true, sampleId: 'test', answerSdp: 'answer', maxMs: 5000 }), stopSample,
  });
  peer.ontrack?.({ streams: [{}] } as unknown as RTCTrackEvent);
  await expect(playing.done).rejects.toThrow("couldn't play audio");
  expect(peer.close).toHaveBeenCalled();
  expect(stopSample).toHaveBeenCalledWith('test');
  expect(peer.addTrack).toHaveBeenCalledWith(silence.track, silence.stream);
  expect(silence.close).toHaveBeenCalled();
});
