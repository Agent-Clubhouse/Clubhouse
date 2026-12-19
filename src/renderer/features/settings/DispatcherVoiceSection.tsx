/**
 * Dispatcher settings > Voice: the Voice switch and "Allow calls from paired
 * devices" (graduated from Experimental for v1.0), whether voice can run and,
 * if not, the one thing to fix first; the voice provider; its voice; and Test
 * this voice. Main owns every value: the flag, the disclosure, whether each
 * provider's auth was found (never the key or token), the voices and the saved
 * choices. A new voice applies from the next call, since a call's voice is
 * fixed when it starts.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AZURE_VOICE_LIVE_PROVIDER_ID,
  VOICE_DISPATCHER_FLAG,
  VOICE_REMOTE_CALLS_FLAG,
  VOICE_SPOKEN_APPROVALS_FLAG,
  VOICE_SAMPLE_MAX_MS,
  formatVoiceProviderPricing,
  formatVoiceUsage,
  isVoiceUsageToday,
  normalizeAzureTenantId,
  normalizeAzureVoiceEndpoint,
  type VoiceDisclosureBinding,
  type VoiceDisclosurePrompt,
  type VoiceMicStatus,
  type VoiceProviderStatus,
  type VoiceSettingsState,
  type VoiceUsageToday,
} from '../../../shared/voice';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { VoiceDisclosure } from '../dispatcher/voice/VoiceDisclosure';
import { SETTING_NOT_SAVED_TEXT, SettingsField, SettingsSection, settingsError, settingsHelp, settingsInput } from './SettingsLayout';
import { SetupSteps } from './VoiceKeySection';
import { browserSampleDeps, startVoiceSample, type PlayingSample, type VoiceSampleDeps } from './voice-sample';

/** Why voice can't run, most basic first. Only the first that applies is shown. */
export type VoiceUnavailable = 'off' | 'no_config' | 'cli_missing' | 'no_key' | 'mic' | 'disclosure';

export function voiceUnavailable(state: VoiceSettingsState, provider: VoiceProviderStatus | undefined, mic: VoiceMicStatus | null): VoiceUnavailable | null {
  if (!state.enabled) return 'off';
  if (provider?.needsConfig) return 'no_config';
  if (provider?.azureAuthStatus === 'cli_missing') return 'cli_missing';
  if (!provider || provider.key !== 'found') return 'no_key';
  if (mic && (mic.clubhouse === 'refused' || mic.system === 'denied' || mic.system === 'restricted')) return 'mic';
  if (!state.disclosureAccepted) return 'disclosure';
  return null;
}

function statusLabelFor(reason: VoiceUnavailable, provider: VoiceProviderStatus | undefined): string {
  switch (reason) {
    case 'off': return 'Turned off';
    case 'no_config': return 'Needs endpoint';
    case 'cli_missing': return 'Azure CLI not found';
    case 'no_key': return provider?.keySource.source === 'entra' ? 'Needs sign-in' : 'Needs a key';
    case 'mic': return 'Microphone';
    case 'disclosure': return 'Disclosure';
  }
}

export const VOICE_SWITCH_LABEL = 'Voice';
export const VOICE_SWITCH_HELP = 'The microphone is used only during a call.';
export const REMOTE_CALLS_LABEL = 'Allow calls from paired devices';
export const REMOTE_CALLS_HELP = 'A paired phone or computer can call this Dispatcher. Calls use this computer\'s key. Off by default.';
export const SPOKEN_APPROVALS_LABEL = 'Spoken approvals';
export const SPOKEN_APPROVALS_HELP = "Off by default. When on, a clear yes on a one-to-one call from this computer picks the waiting permission request's allow-once option, after the operation and its target are read back to you. It adds no new authority beyond the option it picks; an option that covers the rest of a turn says so. A misheard word, another voice in the room or echo from your speakers can count as a yes. Not for group calls, paired devices or Azure Voice Live.";

function micPath(platform: VoiceMicStatus['platform'] | undefined): string {
  return platform === 'win32' ? 'Settings > Privacy & security > Microphone' : 'System Settings > Privacy & Security > Microphone';
}

export interface DispatcherVoiceSectionProps {
  name: string;
  /** For tests: how a sample is played. */
  sampleDeps?: (audio: HTMLAudioElement) => VoiceSampleDeps;
}

export function DispatcherVoiceSection({ name, sampleDeps = browserSampleDeps }: DispatcherVoiceSectionProps) {
  const [state, setState] = useState<VoiceSettingsState | null>(null);
  const [mic, setMic] = useState<VoiceMicStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [reviewPrompt, setReviewPrompt] = useState<VoiceDisclosurePrompt | null>(null);
  const [azureEndpointDraft, setAzureEndpointDraft] = useState('');
  const [azureTenantDraft, setAzureTenantDraft] = useState('');
  const [azureConfigError, setAzureConfigError] = useState<string | null>(null);
  const [sample, setSample] = useState<PlayingSample | null>(null);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [usage, setUsage] = useState<VoiceUsageToday | null>(null);
  const [startingShown, setStartingShown] = useState(false);
  const [remoteCalls, setRemoteCalls] = useState(false);
  const [spokenApprovals, setSpokenApprovals] = useState(false);
  const [flagSaving, setFlagSaving] = useState(false);
  const [flagSaveFailed, setFlagSaveFailed] = useState(false);
  const flagSavePending = useRef(false);
  const starting = useRef(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const live = useRef(true);
  const listId = useId();
  const endpointId = useId();
  const tenantInputId = useId();
  const platform = window.clubhouse.platform;

  const syncAzureDraft = (next: VoiceSettingsState) => {
    const azure = next.providers.find((p) => p.id === AZURE_VOICE_LIVE_PROVIDER_ID);
    if (!azure) return;
    setAzureEndpointDraft(azure.azureEndpoint ?? '');
    setAzureTenantDraft(azure.azureTenantId ?? '');
  };

  const reload = async () => {
    try {
      const [next, micStatus, flags] = await Promise.all([
        window.clubhouse.voice.getSettings(),
        window.clubhouse.voice.micStatus(),
        window.clubhouse.app.getExperimentalSettings(),
      ]);
      if (!live.current) return;
      setState(next);
      // A permission: only a saved true counts.
      setRemoteCalls(flags?.[VOICE_REMOTE_CALLS_FLAG] === true);
      // Its own opt-in: only a saved true counts.
      setSpokenApprovals(flags?.[VOICE_SPOKEN_APPROVALS_FLAG] === true);
      syncAzureDraft(next);
      setMic(micStatus);
    } catch {
      // telemetry-exempt: the section says it couldn't load; reopening settings tries again.
      if (live.current) setError('Couldn’t load the voice settings.');
    }
  };

  /** Today's minutes and estimate, from the same usage IPC the call controls read. Display only: hidden if unreadable. */
  const readUsage = () => {
    Promise.resolve()
      .then(() => window.clubhouse.voice.getUsage())
      .then((u) => { if (live.current) setUsage(isVoiceUsageToday(u) ? u : null); })
      // telemetry-exempt: the estimate is display only; without it the line is hidden.
      .catch(() => { if (live.current) setUsage(null); });
  };

  useEffect(() => {
    live.current = true;
    void reload();
    readUsage();
    const off = window.clubhouse.voice.onFlagChanged(() => { void reload(); });
    // A call that ends adds to today's use.
    const offEnded = window.clubhouse.voice.onSessionEnded(() => readUsage());
    return () => { live.current = false; off(); offEnded(); };
  }, []);

  // A sample still playing when the section goes away is stopped.
  useEffect(() => () => { sample?.stop(); }, [sample]);

  const provider = state?.providers.find((p) => p.id === state.provider) ?? state?.providers[0];
  const reason = state ? voiceUnavailable(state, provider, mic) : null;

  const voices = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = [...(provider?.voices ?? [])].sort((a, b) => Number(!!a.detail && !a.detail.includes('English')) - Number(!!b.detail && !b.detail.includes('English')));
    return q ? all.filter((v) => `${v.id} ${v.label ?? ''} ${v.detail ?? ''}`.toLowerCase().includes(q)) : all;
  }, [provider, query]);

  if (error && !state) return <SettingsSection title="Voice"><p className={settingsError} role="alert">{error}</p></SettingsSection>;
  if (!state || !provider) return null;

  const controlsLocked = busy || !state.enabled;

  /** Save one switch over the flags as saved now, as Settings does elsewhere; main ends or shows calls and tells every window. */
  const saveFlag = async (key: string, on: boolean) => {
    if (flagSavePending.current) return;
    flagSavePending.current = true;
    setFlagSaving(true);
    setFlagSaveFailed(false);
    try {
      const current = await window.clubhouse.app.getExperimentalSettings();
      await window.clubhouse.app.saveExperimentalSettings({ ...current, [key]: on });
    } catch {
      // telemetry-exempt: shown to the person; the switch reads back what's saved.
      if (live.current) setFlagSaveFailed(true);
    } finally {
      flagSavePending.current = false;
      await reload();
      if (live.current) setFlagSaving(false);
    }
  };

  const voiceSwitch = (
    <SettingsField label={VOICE_SWITCH_LABEL} help={VOICE_SWITCH_HELP}>
      <Toggle
        aria-label={VOICE_SWITCH_LABEL}
        checked={state.enabled}
        disabled={flagSaving}
        onChange={(on) => void saveFlag(VOICE_DISPATCHER_FLAG, on)}
      />
    </SettingsField>
  );
  const flagError = flagSaveFailed && <p className={`${settingsError} mt-1.5`} role="alert" data-testid="voice-switch-error">{SETTING_NOT_SAVED_TEXT}</p>;

  if (!state.enabled) {
    return (
      <SettingsSection title="Voice">
        <p className={`${settingsHelp} mb-2`}>Talk with {name} by voice.</p>
        {voiceSwitch}
        {flagError}
      </SettingsSection>
    );
  }

  const save = async (update: { provider: string; voice?: string }) => {
    if (!state.enabled) return;
    setBusy(true);
    setError(null);
    try {
      const next = await window.clubhouse.voice.saveChoice(update);
      if (live.current) {
        setState(next);
        syncAzureDraft(next);
      }
    } catch {
      // telemetry-exempt: shown to the person; the saved choice stays as it was.
      if (live.current) setError('Couldn’t save that choice.');
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const saveAzureEndpoint = async () => {
    if (!state.enabled) return;
    const trimmed = azureEndpointDraft.trim();
    if (trimmed !== '' && !normalizeAzureVoiceEndpoint(trimmed)) {
      setAzureConfigError('Enter a valid https Azure Foundry resource endpoint (e.g. https://<your-resource>.cognitiveservices.azure.com).');
      return;
    }
    const tenantId = normalizeAzureTenantId(azureTenantDraft);
    if (tenantId === null) {
      setAzureConfigError('Enter the tenant ID as a GUID (00000000-0000-0000-0000-000000000000), or leave it empty.');
      return;
    }
    setBusy(true);
    setAzureConfigError(null);
    setError(null);
    try {
      const next = await window.clubhouse.voice.saveAzureConfig({ endpoint: trimmed, tenantId });
      if (live.current) {
        setState(next);
        syncAzureDraft(next);
      }
    } catch (err) {
      // telemetry-exempt: fixed validation message from main, shown to the person.
      if (live.current) setAzureConfigError(err instanceof Error ? err.message : 'Couldn’t save the Azure endpoint.');
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const checkAgain = async () => {
    setBusy(true);
    try {
      await window.clubhouse.voice.checkKeyAgain();
    } catch {
      // telemetry-exempt: the status shown stays as it was; the person can check again.
    } finally {
      await reload();
      if (live.current) setBusy(false);
    }
  };

  const openDisclosureReview = async () => {
    setError(null);
    if (typeof window.clubhouse.voice.getDisclosurePrompt === 'function') {
      try {
        const prompt = await window.clubhouse.voice.getDisclosurePrompt();
        if (!live.current) return;
        if (prompt.needsConfig || !prompt.intendedHost) {
          setReviewPrompt(null);
          setReviewing(false);
          setError('Set your Azure resource endpoint above before reviewing the disclosure.');
          return;
        }
        setReviewPrompt(prompt);
        setReviewing(true);
      } catch {
        // telemetry-exempt: never fall back to showing a default notice when the provider's prompt failed to load.
        if (live.current) {
          setReviewPrompt(null);
          setReviewing(false);
          setError('Couldn’t load the voice disclosure for this provider.');
        }
      }
      return;
    }
    setReviewPrompt(null);
    setReviewing(true);
  };

  /**
   * Only ever called from the Test this voice button's click: a test is a billed session. A denied
   * microphone doesn't block it (it only receives audio); a save in flight does, so it plays the voice just picked.
   */
  const playSample = async () => {
    // One at a time, counted from the click: a second click while the first is still starting is ignored.
    if (sample || starting.current || !audio.current || !sampleSupported) return;
    starting.current = true;
    setStartingShown(true);
    setSampleError(null);
    try {
      const playing = await startVoiceSample(sampleDeps(audio.current));
      if (!live.current) { playing.stop(); return; }
      setSample(playing);
      // A test is billed and counted, so Usage today is read again once it ends.
      void playing.done.catch((err: unknown) => {
        if (live.current) setSampleError(err instanceof Error ? err.message : 'The voice test couldn’t play.');
      }).finally(() => { if (live.current) { setSample(null); readUsage(); } });
    } catch (err) {
      // telemetry-exempt: main's refusal or a connection failure, shown to the person; main logs billed tests.
      if (live.current) setSampleError(err instanceof Error ? err.message : 'The voice test couldn’t play.');
    } finally {
      starting.current = false;
      if (live.current) setStartingShown(false);
    }
  };

  const isAzure = provider.id === AZURE_VOICE_LIVE_PROVIDER_ID;
  const keyName = provider.keySource.source === 'env' ? provider.keySource.name : provider.keySource.command;
  const sampleSupported = provider.supportsPreview !== false && provider.supportsSample !== false;
  return (
    <SettingsSection title="Voice">
      <p className={`${settingsHelp} mb-2`}>Talk with {name} by voice. Calls start from the mic button.</p>
      {voiceSwitch}
      {flagError}
      <SettingsField label="Voice provider">
        <div role="radiogroup" aria-label="Voice provider" className="flex flex-col gap-2" data-testid="voice-providers">
          {state.providers.map((p) => {
            const chosen = p.id === provider.id;
            const status = chosen
              ? (reason ? statusLabelFor(reason, p) : 'Ready')
              : (p.needsConfig ? 'Needs endpoint' : p.azureAuthStatus === 'cli_missing' ? 'Azure CLI not found' : p.key === 'found' ? 'Ready' : statusLabelFor('no_key', p));
            return (
              <label key={p.id} className="flex items-start gap-2 text-xs text-ctp-text">
                <input
                  type="radio"
                  name="voice-provider"
                  checked={chosen}
                  disabled={controlsLocked}
                  onChange={() => void save({ provider: p.id })}
                />
                <span className="flex flex-col gap-0.5">
                  <span>{p.label} · {p.provider} <span className="text-ctp-subtext1" data-testid={`voice-provider-status-${p.id}`}>{status}</span></span>
                  <span className={settingsHelp}>Your audio goes to {p.provider}. {formatVoiceProviderPricing(p)}</span>
                </span>
              </label>
            );
          })}
        </div>
      </SettingsField>

      {isAzure && (
        <SettingsField label="Foundry resource endpoint" htmlFor={endpointId}>
          <div className="flex flex-col gap-2 w-72 min-w-0" data-testid="voice-azure-config">
            <input
              id={endpointId}
              type="url"
              className={settingsInput}
              placeholder="https://<your-resource>.cognitiveservices.azure.com"
              aria-label="Foundry resource endpoint"
              disabled={controlsLocked}
              value={azureEndpointDraft}
              onChange={(e) => { setAzureEndpointDraft(e.target.value); setAzureConfigError(null); }}
            />
            <label htmlFor={tenantInputId} className={settingsHelp}>Tenant ID (optional)</label>
            <div className="flex items-center gap-2">
              <input
                id={tenantInputId}
                type="text"
                className={`${settingsInput} flex-1 min-w-0`}
                placeholder="Your az default tenant"
                spellCheck={false}
                disabled={controlsLocked}
                value={azureTenantDraft}
                onChange={(e) => { setAzureTenantDraft(e.target.value); setAzureConfigError(null); }}
              />
              <Button kind="ghost" disabled={controlsLocked} onClick={() => void saveAzureEndpoint()} data-testid="voice-azure-save-endpoint">
                Save
              </Button>
            </div>
            <p className={settingsHelp}>
              Custom-subdomain https endpoint only. Auth uses your existing Azure CLI sign-in ({keyName}) with no API keys stored in Clubhouse.
            </p>
            <p className={settingsHelp} data-testid="voice-azure-phone-note">
              Paired-device (phone) calls are not available for Azure Voice Live.
            </p>
            {azureConfigError && <p className={settingsError} role="alert" data-testid="voice-azure-config-error">{azureConfigError}</p>}
          </div>
        </SettingsField>
      )}

      {reason && (
        <div className="mt-2 flex flex-col gap-2" data-testid="voice-unavailable" data-reason={reason} aria-live="polite">
          {reason === 'no_config' && (
            <p className={settingsHelp}>Set your https Azure resource endpoint above before using Azure Voice Live.</p>
          )}
          {reason === 'cli_missing' && (
            <div className="flex items-center gap-3">
              <p className={settingsHelp}>Azure CLI (az) was not found on this computer. Install the Azure CLI, sign in with {keyName}, then check again.</p>
              <Button kind="ghost" disabled={busy} onClick={() => void checkAgain()}>{busy ? 'Checking…' : 'Check again'}</Button>
            </div>
          )}
          {reason === 'no_key' && provider.keySource.source === 'entra' && (
            <div className="flex items-center gap-3">
              <p className={settingsHelp}>Sign in to Azure with {provider.azureTenantId ? `${keyName} --tenant ${provider.azureTenantId}` : keyName} in your terminal, then check again. Clubhouse never uses Azure API keys.</p>
              <Button kind="ghost" disabled={busy} onClick={() => void checkAgain()}>{busy ? 'Checking…' : 'Check again'}</Button>
            </div>
          )}
          {reason === 'no_key' && provider.keySource.source === 'env' && (
            <>
              <div className="flex items-center gap-3">
                <p className={settingsHelp}>{keyName} wasn’t found in your login shell.</p>
                {platform !== 'win32' && (
                  <Button kind="ghost" disabled={busy} onClick={() => void checkAgain()}>{busy ? 'Checking…' : 'Check again'}</Button>
                )}
              </div>
              <SetupSteps platform={platform} name={keyName} />
            </>
          )}
          {reason === 'mic' && (
            <p className={settingsHelp}>Clubhouse can’t use the microphone. Allow it in {micPath(mic?.platform)}.</p>
          )}
          {reason === 'disclosure' && (
            <div className="flex items-center gap-3">
              <p className={settingsHelp}>You haven’t accepted the voice disclosure yet.</p>
              <Button kind="ghost" onClick={() => void openDisclosureReview()}>Review</Button>
            </div>
          )}
        </div>
      )}

      <SettingsField label="Voice" htmlFor={`${listId}-search`}>
        <div className="flex flex-col gap-2 w-72 min-w-0" data-testid="voice-picker">
          <input
            id={`${listId}-search`}
            type="search"
            className={settingsInput}
            placeholder="Search voices…"
            aria-label="Search voices"
            aria-controls={listId}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <ul id={listId} role="listbox" aria-label="Voices" className="max-h-48 overflow-y-auto flex flex-col" data-testid="voice-list">
            {voices.map((v) => {
              const selected = v.id === provider.voice;
              return (
                <li
                  key={v.id}
                  role="option"
                  aria-selected={selected}
                  aria-disabled={reason === 'off' || undefined}
                  tabIndex={0}
                  className={`flex items-center gap-2 px-2 py-1 rounded-md text-xs ${controlsLocked ? 'opacity-60 cursor-default' : 'cursor-pointer'} ${selected ? 'bg-surface-1 text-ctp-text font-semibold ring-1 ring-inset ring-ctp-overlay1' : 'text-ctp-subtext1'}`}
                  onClick={() => { if (!controlsLocked && !selected) void save({ provider: provider.id, voice: v.id }); }}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !controlsLocked && !selected) { e.preventDefault(); void save({ provider: provider.id, voice: v.id }); }
                  }}
                >
                  <span>{v.label ?? v.id}{v.id === provider.defaultVoice ? ' (default)' : ''}</span>
                  {v.detail && <span className="text-ctp-overlay1">{v.detail}</span>}
                </li>
              );
            })}
            {voices.length === 0 && <li className={settingsHelp}>No voice matches.</li>}
          </ul>
          <p className={settingsHelp}>Applies from your next call.</p>
          <div className="flex flex-col items-start gap-2">
            <Button
              kind="ghost"
              disabled={!sampleSupported || (reason !== null && reason !== 'mic') || busy || sample !== null || startingShown}
              onClick={() => void playSample()}
              data-testid="voice-play-sample"
            >
              {sample ? 'Playing…' : startingShown ? 'Starting…' : 'Test this voice'}
            </Button>
            <p className={settingsHelp}>
              {!sampleSupported
                ? `${provider.label} can't play a sample yet. You'll hear this voice when you start a call.`
                : <>{name} introduces itself in this voice for up to {VOICE_SAMPLE_MAX_MS / 1000} seconds. It uses the {provider.label} API and is billed to your {provider.provider} key. Nothing is kept.</>}
            </p>
          </div>
          {sampleError && <p className={settingsError} role="alert">{sampleError}</p>}
          <audio ref={audio} hidden />
        </div>
      </SettingsField>
      <SettingsField label={REMOTE_CALLS_LABEL} help={REMOTE_CALLS_HELP}>
        <Toggle
          aria-label={REMOTE_CALLS_LABEL}
          checked={remoteCalls}
          disabled={flagSaving}
          onChange={(on) => void saveFlag(VOICE_REMOTE_CALLS_FLAG, on)}
        />
      </SettingsField>
      <SettingsField label={SPOKEN_APPROVALS_LABEL} help={SPOKEN_APPROVALS_HELP}>
        <Toggle
          aria-label={SPOKEN_APPROVALS_LABEL}
          checked={spokenApprovals}
          disabled={flagSaving}
          onChange={(on) => void saveFlag(VOICE_SPOKEN_APPROVALS_FLAG, on)}
        />
      </SettingsField>
      {usage && (
        <SettingsField label="Usage today" help="Voice calls on this computer, at the provider's list prices. An estimate.">
          <p className="text-xs text-ctp-subtext1 tabular-nums" data-testid="voice-usage-today">{formatVoiceUsage(usage)}</p>
        </SettingsField>
      )}
      {error && <p className={`${settingsError} mt-1.5`} role="alert">{error}</p>}
      <VoiceDisclosure
        open={reviewing}
        prompt={reviewPrompt}
        onCancel={() => { setReviewing(false); setReviewPrompt(null); }}
        onAccept={() => {
          const shown = reviewPrompt;
          setReviewing(false);
          setReviewPrompt(null);
          const binding: VoiceDisclosureBinding | undefined = shown
            ? {
              provider: shown.provider,
              version: shown.version,
              noticeHash: shown.noticeHash,
              intendedHost: shown.intendedHost,
              session: shown.session,
            }
            : undefined;
          const acceptCall = binding
            ? window.clubhouse.voice.acceptDisclosure(binding)
            : window.clubhouse.voice.acceptDisclosure();
          void acceptCall.then(reload, reload);
        }}
      />
    </SettingsSection>
  );
}
