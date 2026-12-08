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
 * The session is told only to say the intro. Whether a backend speaks with no
 * one talking first depends on the backend; one that waits stays silent
 * until the session ends.
 */
import { VOICE_SAMPLE_MAX_MS, type VoiceMediaOffer } from '../../../shared/voice';
import { DEFAULT_DISPATCHER_NAME } from '../../../shared/dispatcher-name';
import { cleanDispatcherName, type DispatcherPersonality } from '../../../shared/dispatcher-personality';
import { appLog } from '../log-service';
import type { VoiceBackend, VoiceBackendSession } from './backend';
import { selectedVoice, selectedVoiceBackend } from './voice-backends';
import { isVoiceEnabled } from './voice-credentials';
import { isVoiceDisclosureAccepted } from './disclosure';

const NS = 'voice:bridge';

/** Who the sample speaks as: the Dispatcher's configured name and personality. */
export interface VoiceSampleSpeaker {
  name: string;
  personality: DispatcherPersonality;
}

/** The longest personality text the sample passes on: enough for its tone, short enough for a 5 s line. */
const SAMPLE_TONE_MAX = 600;

/**
 * The intro the sample says: the same for the same name and preset, so two
 * voices can be compared on one line. Short enough to finish within
 * VOICE_SAMPLE_MAX_MS. A custom personality gets the plain line, said in the
 * tone its text describes.
 */
export function sampleIntro({ name, personality }: VoiceSampleSpeaker): string {
  const who = cleanDispatcherName(name) || DEFAULT_DISPATCHER_NAME;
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

/** The Dispatcher's name and personality, read only. Loaded on first use (it pulls in the agent system). */
async function readSpeaker(): Promise<VoiceSampleSpeaker> {
  const [service, setup] = await Promise.all([import('../dispatcher/dispatcher-service'), import('../dispatcher/dispatcher-setup')]);
  return { name: service.dispatcherDisplayName('chat'), personality: setup.getDispatcherPersonality() };
}

export type VoiceSampleRefusal = 'off' | 'disclosure' | 'busy' | 'call_active';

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
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

let deps: VoiceSampleDeps = {};
/** For tests. */
export function _setVoiceSampleDepsForTesting(next: VoiceSampleDeps = {}): void {
  deps = next;
}

interface Playing {
  id: string;
  session: VoiceBackendSession | null;
  timer: unknown;
  ended: boolean;
  onEnded?: () => void;
}

let playing: Playing | null = null;
let seq = 0;

export function isVoiceSamplePlaying(): boolean {
  return playing !== null;
}

/** The session service, loaded on first use (it pulls in the agent system). */
async function callIsActive(): Promise<boolean> {
  if (deps.callActive) return deps.callActive();
  return (await import('./voice-session-service')).isVoiceSessionActive();
}

/**
 * Start a sample from the renderer's media offer. Answers its id and media
 * answer; main ends it within VOICE_SAMPLE_MAX_MS.
 */
export async function playVoiceSample(media: VoiceMediaOffer, onEnded?: () => void): Promise<{ sampleId: string; answerSdp: string; maxMs: number }> {
  if (!(deps.enabled ?? isVoiceEnabled)()) throw new VoiceSampleError('off', 'Voice is turned off in Experimental settings.');
  if (!(deps.disclosureAccepted ?? isVoiceDisclosureAccepted)()) {
    throw new VoiceSampleError('disclosure', 'Read and accept how voice works before testing a voice.');
  }
  if (playing) throw new VoiceSampleError('busy', 'A voice test is already playing.');
  const mine: Playing = { id: `sample_${++seq}`, session: null, timer: null, ended: false, onEnded };
  // Claimed before anything is awaited, so a second click can't start another.
  playing = mine;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  try {
    if (await callIsActive()) throw new VoiceSampleError('call_active', 'Voice is in a call. Test a voice after it ends.');
    const backend = (deps.backend ?? selectedVoiceBackend)();
    const speaker = await (deps.speaker ?? readSpeaker)();
    const session = await backend.create(media, { instructions: sampleInstructions(speaker), idleTimeoutS: 5, voice: selectedVoice(backend.info) });
    mine.session = session;
    // The time runs from the session's creation, when billing starts.
    mine.timer = setTimer(() => { void stopVoiceSample(mine.id); }, VOICE_SAMPLE_MAX_MS);
    if (mine.ended) { await session.close(); throw new VoiceSampleError('busy', 'The sample was stopped.'); }
    session.onClosed(() => { if (playing === mine) void stopVoiceSample(mine.id); });
    // Attached only so main can end it at the provider; its events are never read.
    await session.attach();
    return { sampleId: mine.id, answerSdp: session.answerSdp, maxMs: VOICE_SAMPLE_MAX_MS };
  } catch (err) {
    await stopVoiceSample(mine.id);
    throw err;
  }
}

/** End the sample (by its id, when given). Safe to call more than once. */
export async function stopVoiceSample(sampleId?: string): Promise<void> {
  const current = playing;
  if (!current || (sampleId !== undefined && current.id !== sampleId)) return;
  current.ended = true;
  playing = null;
  (deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(current.timer);
  try {
    current.onEnded?.();
  } catch (err) {
    // telemetry-exempt: logged by kind; the sample still ends.
    appLog(NS, 'warn', 'Voice sample end listener failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
  }
  if (!current.session || current.session.isClosed) return;
  try {
    await current.session.close();
  } catch (err) {
    // telemetry-exempt: logged by kind; the provider ends an unattached or dropped session on its own.
    appLog(NS, 'warn', 'Voice sample could not be closed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
  }
}
