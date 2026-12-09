/**
 * Test this voice: a short session with the chosen provider and voice in
 * which the Dispatcher introduces itself by its name, in its personality, so
 * the person can hear a voice before a call. Its maker has no cheaper preview
 * for these voices, so it is a real session, billed to the same key, and it
 * runs only when the person clicks Test this voice.
 *
 * - One at a time, and never during a call.
 * - Main ends it VOICE_SAMPLE_MAX_MS after it is created, whatever the
 *   renderer does; the renderer may end it sooner.
 * - Nothing is kept: no listener reads its events, so no transcript is
 *   stored, there is no bridge to the Dispatcher or its memory, and audio
 *   only plays in the renderer.
 * - The name and personality are read, never written.
 *
 * The session is told to say the intro, then asked to with the same trigger the
 * call greeting uses (announce() where a backend has it). Neither guarantees
 * speech; a model that waits stays silent until the session ends.
 */
import { VOICE_SAMPLE_MAX_MS, type VoiceMediaOffer } from '../../../shared/voice';
import { appLog } from '../log-service';
import type { VoiceBackend, VoiceBackendSession } from './backend';
import { selectedVoice, selectedVoiceBackend, disclosureContextForBackend } from './voice-backends';
import { isVoiceEnabled } from './voice-credentials';
import { isVoiceDisclosureAccepted } from './disclosure';
import { VoiceUsageMeter, type VoiceUsageDeps } from './usage';
import { isVoiceCallReserved, reserveVoiceSample } from './voice-reservation';

const NS = 'voice:bridge';

/** Who the sample speaks as: the Dispatcher's configured name and personality, read through dispatcher-port.ts. */
export interface VoiceSampleSpeaker {
  name: string;
  personality: { preset: string; text: string };
}

/** Said when the name is blank; the port already gives the Dispatcher's default name, so this is a last resort. */
const FALLBACK_NAME = 'your Dispatcher';
const NAME_MAX = 40;

/** The longest personality text the sample passes on: enough for its tone, short enough for a 5 s line. */
const SAMPLE_TONE_MAX = 600;

/**
 * The intro the sample says: the same for the same name and preset, so two
 * voices can be compared on one line. Short enough to finish within
 * VOICE_SAMPLE_MAX_MS. A custom personality gets the plain line, said in the
 * tone its text describes.
 */
export function sampleIntro({ name, personality }: VoiceSampleSpeaker): string {
  // One line, no control characters, capped: it goes into the instructions inside quotes.
  // eslint-disable-next-line no-control-regex -- the name must lose ASCII control characters.
  const who = name.replace(/[\u0000-\u001f\u007f"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) || FALLBACK_NAME;
  switch (personality.preset) {
    case 'friendly': return `Hey, I'm ${who}! Happy to help with your agents and projects.`;
    case 'concise': return `Hi, I'm ${who}. I track your agents and get work going.`;
    case 'detailed': return `Hi, I'm ${who}. I keep track of your agents, start work across projects, and remember what you decide.`;
    default: return `Hey, I'm ${who}. I'm here to help with your agents and projects.`;
  }
}

/** What the voice model is told for a sample: say the intro once, in the personality's tone, and nothing else. */
export function sampleInstructions(speaker: VoiceSampleSpeaker): string {
  const tone = speaker.personality.text.replace(/\s+/g, ' ').trim().slice(0, SAMPLE_TONE_MAX);
  return [
    'This is a short voice sample, not a conversation.',
    ...(tone ? [`Speak in the tone the user described, in their own words: ${tone}`] : []),
    `As soon as the session starts, say exactly this once, then stop: "${sampleIntro(speaker)}"`,
    'Say nothing else and do not answer anything.',
  ].join(' ');
}

/** One-shot startup trigger sent after attach when the backend uses promptStart for voice previews. */
export function sampleStartPrompt(speaker: VoiceSampleSpeaker): string {
  return `Speak right now and say exactly this once, then stop: "${sampleIntro(speaker)}" Say nothing else and do not answer anything.`;
}

/** The Dispatcher's name and personality, read only through the port. Loaded on first use (it pulls in the agent system). */
async function readSpeaker(): Promise<VoiceSampleSpeaker> {
  const port = (await import('./dispatcher-port')).createDispatcherPort();
  return { name: port.displayName(), personality: port.personality() };
}

export type VoiceSampleRefusal = 'off' | 'disclosure' | 'busy' | 'call_active' | 'failed';

export class VoiceSampleError extends Error {
  constructor(readonly code: VoiceSampleRefusal, message: string) {
    super(message);
    this.name = 'VoiceSampleError';
  }
}

export interface VoiceSampleDeps {
  backend?: () => VoiceBackend;
  callActive?: () => boolean;
  enabled?: () => boolean;
  disclosureAccepted?: () => boolean;
  speaker?: () => VoiceSampleSpeaker | Promise<VoiceSampleSpeaker>;
  now?: () => number;
  /** For the usage meter: tests give clocks and an in-memory store. */
  usage?: VoiceUsageDeps;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

let deps: VoiceSampleDeps = {};
/** For tests. */
export function _setVoiceSampleDepsForTesting(next: VoiceSampleDeps = {}): void {
  deps = next;
  lastEndedAt = null;
}

interface Playing {
  id: string;
  session: VoiceBackendSession | null;
  timer: unknown;
  ended: boolean;
  onEnded?: () => void;
  /** When its session was created (billing starts), or null before. */
  startedAt: number | null;
  /** Counts it into today's voice usage from its creation. */
  meter?: VoiceUsageMeter;
  setupDone: Promise<void>;
  release: () => void;
  draining?: Promise<void>;
}

/** The least time between one test ending and the next starting, so clicks can't run up the bill. */
export const VOICE_SAMPLE_MIN_GAP_MS = 3_000;

let playing: Playing | null = null;
let lastEndedAt: number | null = null;
let seq = 0;

export function isVoiceSamplePlaying(): boolean {
  return playing !== null && !playing.ended;
}

async function callIsActive(): Promise<boolean> {
  return isVoiceCallReserved() || (deps.callActive?.() ?? false);
}

/**
 * Start a sample from the renderer's media offer. Answers its id and media
 * answer; main ends it within VOICE_SAMPLE_MAX_MS.
 */
export async function playVoiceSample(media: VoiceMediaOffer, onEnded?: () => void): Promise<{ sampleId: string; answerSdp: string; maxMs: number }> {
  if (!(deps.enabled ?? isVoiceEnabled)()) throw new VoiceSampleError('off', 'Voice is turned off in Experimental settings.');
  const chosenBackend = (deps.backend ?? selectedVoiceBackend)();
  const disclosureOk = deps.disclosureAccepted
    ? deps.disclosureAccepted()
    : isVoiceDisclosureAccepted(typeof disclosureContextForBackend === 'function' ? disclosureContextForBackend(chosenBackend.info) : undefined);
  if (!disclosureOk) {
    throw new VoiceSampleError('disclosure', 'Read and accept how voice works before testing a voice.');
  }
  if (chosenBackend.info.requiresDataChannel) {
    throw new VoiceSampleError('failed', `${chosenBackend.info.label} does not support voice samples yet.`);
  }
  if (isVoiceCallReserved()) throw new VoiceSampleError('call_active', 'Voice is in a call. Test a voice after it ends.');
  if (playing) throw new VoiceSampleError('busy', 'A voice test is already playing.');
  const now = deps.now ?? Date.now;
  if (lastEndedAt !== null && now() - lastEndedAt < VOICE_SAMPLE_MIN_GAP_MS) {
    throw new VoiceSampleError('busy', 'Wait a moment before testing another voice.');
  }
  const release = reserveVoiceSample();
  if (!release) throw new VoiceSampleError('busy', 'A voice test is already playing.');
  let finishSetup!: () => void;
  const setupDone = new Promise<void>((resolve) => { finishSetup = resolve; });
  const mine: Playing = { id: `sample_${++seq}`, session: null, timer: null, ended: false, onEnded, startedAt: null, setupDone, release };
  // Claimed before anything is awaited, so a second click can't start another.
  playing = mine;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const refuseDuringCall = async () => {
    if (await callIsActive()) throw new VoiceSampleError('call_active', 'Voice is in a call. Test a voice after it ends.');
  };
  try {
    try {
      await refuseDuringCall();
      const backend = chosenBackend;
      if (!backend.info.supportsAnnounce && backend.info.supportsOpeningPrompt !== true) {
        throw new VoiceSampleError('failed', `${backend.info.label} can't play a sample yet. You'll hear this voice when you start a call.`);
      }
      const speaker = await (deps.speaker ?? readSpeaker)();
      // A call may have reserved voice while the speaker was being read.
      await refuseDuringCall();
      if (mine.ended) throw new VoiceSampleError('busy', 'The voice test was stopped.');
      const voice = selectedVoice(backend.info);
      const session = await backend.create(media, { instructions: sampleInstructions(speaker), idleTimeoutS: 5, voice });
      mine.session = session;
      const useAnnounce = backend.info.supportsAnnounce && typeof session.announce === 'function';
      const useOpeningPrompt = !useAnnounce && backend.info.supportsOpeningPrompt === true && typeof session.promptStart === 'function';
      if (!useAnnounce && !useOpeningPrompt) {
        throw new VoiceSampleError('failed', "This provider can't play a voice sample yet.");
      }
      mine.startedAt = now();
      // Billed, so it counts in today's voice usage like a call (at the active rate), and is in the log.
      mine.meter = new VoiceUsageMeter(() => { void stopVoiceSample(mine.id); }, deps.backend ? deps.usage : { ...deps.usage, providerId: backend.info.id });
      mine.meter.start();
      appLog(NS, 'info', 'Voice test started', { meta: { provider: backend.info.id, voice } });
      if (mine.ended) {
        // Stopped while create was pending: cleanup still owns this billed session.
        throw new VoiceSampleError('busy', 'The voice test was stopped.');
      }
      // The time runs from the session's creation, when billing starts.
      mine.timer = setTimer(() => { void stopVoiceSample(mine.id); }, VOICE_SAMPLE_MAX_MS);
      session.onClosed(() => { if (playing === mine) void stopVoiceSample(mine.id); });
      // Attached only so main can end it at the provider; its events are never read.
      await session.attach();
      if (mine.ended) throw new VoiceSampleError('busy', 'The voice test was stopped.');
      if (useAnnounce) session.announce!(sampleIntro(speaker));
      else session.promptStart!(sampleStartPrompt(speaker));
      return { sampleId: mine.id, answerSdp: session.answerSdp, maxMs: VOICE_SAMPLE_MAX_MS };
    } finally {
      // A stopper may now close the session, including one returned by a cancelled create.
      finishSetup();
    }
  } catch (err) {
    await stopVoiceSample(mine.id);
    throw err;
  }
}

/** End the sample (by its id, when given). Safe to call more than once. */
export async function stopVoiceSample(sampleId?: string): Promise<void> {
  const current = playing;
  if (!current || (sampleId !== undefined && current.id !== sampleId)) return;
  if (current.draining) return current.draining;
  current.ended = true;
  // Saved before anything is awaited, so a read of today's usage after this sees the test.
  current.meter?.stop();
  (deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(current.timer);
  current.draining = (async () => {
    try {
      await current.setupDone;
      // A pending create can have made a billed session after Stop was requested.
      current.meter?.stop();
      if (current.session && !current.session.isClosed) await current.session.close();
    } catch (err) {
      // telemetry-exempt: logged by kind; the provider ends an unattached or dropped session on its own.
      appLog(NS, 'warn', 'Voice sample could not be closed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    } finally {
      if (current.startedAt !== null) {
        lastEndedAt = (deps.now ?? Date.now)();
        appLog(NS, 'info', 'Voice test ended', { meta: { seconds: Math.round((lastEndedAt - current.startedAt) / 100) / 10 } });
      }
      if (playing === current) playing = null;
      current.release();
    }
  })();
  try {
    current.onEnded?.();
  } catch (err) {
    // telemetry-exempt: logged by kind; the sample still ends.
    appLog(NS, 'warn', 'Voice sample end listener failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
  }
  return current.draining;
}
