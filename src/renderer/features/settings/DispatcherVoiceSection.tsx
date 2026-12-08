/**
 * Dispatcher settings > Voice (experimental): whether voice can run and, if
 * not, the one thing to fix first; the voice provider; its voice; and Test
 * this voice. Main owns every value: the flag, the disclosure, whether each
 * provider's key was found (never the key), the voices and the saved
 * choices. A new voice applies from the next call, since a call's voice is
 * fixed when it starts.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  VOICE_SAMPLE_MAX_MS, formatVoiceUsage, isVoiceUsageToday,
  type VoiceMicStatus, type VoiceProviderStatus, type VoiceSettingsState, type VoiceUsageToday,
} from '../../../shared/voice';
import { Button } from '../../components/Button';
import { useUIStore } from '../../stores/uiStore';
import { VoiceDisclosure } from '../dispatcher/voice/VoiceDisclosure';
import { SettingsField, SettingsSection, settingsError, settingsHelp, settingsInput } from './SettingsLayout';
import { SetupSteps } from './VoiceKeySection';
import { browserSampleDeps, startVoiceSample, type PlayingSample, type VoiceSampleDeps } from './voice-sample';

/** Why voice can't run, most basic first. Only the first that applies is shown. */
export type VoiceUnavailable = 'off' | 'no_key' | 'mic' | 'disclosure';

export function voiceUnavailable(state: VoiceSettingsState, provider: VoiceProviderStatus | undefined, mic: VoiceMicStatus | null): VoiceUnavailable | null {
  if (!state.enabled) return 'off';
  if (!provider || provider.key !== 'found') return 'no_key';
  if (mic && (mic.clubhouse === 'refused' || mic.system === 'denied' || mic.system === 'restricted')) return 'mic';
  if (!state.disclosureAccepted) return 'disclosure';
  return null;
}

const STATUS_LABEL: Record<VoiceUnavailable, string> = {
  off: 'Turned off',
  no_key: 'Needs a key',
  mic: 'Microphone',
  disclosure: 'Disclosure',
};

const dollars = (n: number) => `$${n.toFixed(2)}`;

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
  const [sample, setSample] = useState<PlayingSample | null>(null);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [usage, setUsage] = useState<VoiceUsageToday | null>(null);
  const [startingShown, setStartingShown] = useState(false);
  const starting = useRef(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const live = useRef(true);
  const listId = useId();
  const platform = window.clubhouse.platform;

  const reload = async () => {
    try {
      const [next, micStatus] = await Promise.all([window.clubhouse.voice.getSettings(), window.clubhouse.voice.micStatus()]);
      if (!live.current) return;
      setState(next);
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

  const save = async (update: { provider: string; voice?: string }) => {
    setBusy(true);
    setError(null);
    try {
      const next = await window.clubhouse.voice.saveChoice(update);
      if (live.current) setState(next);
    } catch {
      // telemetry-exempt: shown to the person; the saved choice stays as it was.
      if (live.current) setError('Couldn’t save that choice.');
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

  /**
   * Only ever called from the Test this voice button's click: a test is a billed session. A denied
   * microphone doesn't block it (it only receives audio); a save in flight does, so it plays the voice just picked.
   */
  const playSample = async () => {
    // One at a time, counted from the click: a second click while the first is still starting is ignored.
    if (sample || starting.current || !audio.current) return;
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

  // With Voice off the choices show but can't be changed; main refuses the save too.
  const locked = busy || reason === 'off';
  const keyName = provider.keySource.name;
  return (
    <SettingsSection title="Voice">
      <p className={`${settingsHelp} mb-2`}>Talk with {name} by voice. Calls start from the mic button in the Dispatcher.</p>
      <SettingsField label="Voice provider">
        <div role="radiogroup" aria-label="Voice provider" className="flex flex-col gap-2" data-testid="voice-providers">
          {state.providers.map((p) => {
            const chosen = p.id === provider.id;
            const status = chosen ? (reason ? STATUS_LABEL[reason] : 'Ready') : (p.key === 'found' ? 'Ready' : STATUS_LABEL.no_key);
            return (
              <label key={p.id} className="flex items-start gap-2 text-xs text-ctp-text">
                <input
                  type="radio"
                  name="voice-provider"
                  checked={chosen}
                  disabled={locked}
                  onChange={() => void save({ provider: p.id })}
                />
                <span className="flex flex-col gap-0.5">
                  <span>{p.label} · {p.provider} <span className="text-ctp-subtext1" data-testid={`voice-provider-status-${p.id}`}>{status}</span></span>
                  <span className={settingsHelp}>Your audio goes to {p.provider}. About {dollars(p.activePerMin)}/min while active.</span>
                </span>
              </label>
            );
          })}
        </div>
      </SettingsField>

      {reason && (
        <div className="mt-2 flex flex-col gap-2" data-testid="voice-unavailable" data-reason={reason} aria-live="polite">
          {reason === 'off' && (
            <div className="flex items-center gap-3">
              <p className={settingsHelp}>Turn on Voice with the Dispatcher in Settings &gt; Experimental.</p>
              <Button kind="ghost" onClick={() => useUIStore.getState().setSettingsSubPage('experimental')}>Open</Button>
            </div>
          )}
          {reason === 'no_key' && (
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
              <Button kind="ghost" onClick={() => setReviewing(true)}>Review</Button>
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
                  className={`flex items-center gap-2 px-2 py-1 rounded-md text-xs cursor-pointer ${selected ? 'bg-surface-1 text-ctp-text font-semibold ring-1 ring-inset ring-ctp-overlay1' : 'text-ctp-subtext1'}`}
                  onClick={() => { if (!locked && !selected) void save({ provider: provider.id, voice: v.id }); }}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !locked && !selected) { e.preventDefault(); void save({ provider: provider.id, voice: v.id }); }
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
            <Button kind="ghost" disabled={!provider.supportsPreview || (reason !== null && reason !== 'mic') || busy || sample !== null || startingShown} onClick={() => void playSample()} data-testid="voice-play-sample">
              {sample ? 'Playing…' : startingShown ? 'Starting…' : 'Test this voice'}
            </Button>
            <p className={settingsHelp}>
              {!provider.supportsPreview ? `${provider.label} can't play a sample yet. You'll hear this voice when you start a call.` : <>{name} introduces itself in this voice for up to {VOICE_SAMPLE_MAX_MS / 1000} seconds. It uses the {provider.label} API and is billed to your {provider.provider} key. Nothing is kept.</>}
            </p>
          </div>
          {sampleError && <p className={settingsError} role="alert">{sampleError}</p>}
          <audio ref={audio} hidden />
        </div>
      </SettingsField>
      {usage && (
        <SettingsField label="Usage today" help="Voice calls on this computer, at the provider's list prices. An estimate.">
          <p className="text-xs text-ctp-subtext1 tabular-nums" data-testid="voice-usage-today">{formatVoiceUsage(usage)}</p>
        </SettingsField>
      )}
      {error && <p className={`${settingsError} mt-1.5`} role="alert">{error}</p>}
      <VoiceDisclosure
        open={reviewing}
        onCancel={() => setReviewing(false)}
        onAccept={() => {
          setReviewing(false);
          void window.clubhouse.voice.acceptDisclosure().then(reload, reload);
        }}
      />
    </SettingsSection>
  );
}
