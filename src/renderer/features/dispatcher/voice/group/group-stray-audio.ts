/**
 * Stray audio in a group call (#5640): a participant's voice arriving while
 * the floor has not given it the turn. The renderer already never plays it
 * (group-media-route.ts plays only `audibleId`); this counts each time it
 * happens, for diagnostics, as the phone does.
 *
 * Read from each leg's remote stream with a WebAudio AnalyserNode connected
 * to nothing: each poll's samples are reduced to one level and dropped. No
 * audio is played, stored or sent from here. Only the total is kept: no
 * participant, words or timing.
 *
 * One drop is one burst: the level rising past SPEAKING_LEVEL on a leg that
 * isn't played, counted again only after it has fallen back to quiet.
 */
import { SPEAKING_LEVEL, browserPlaybackDrainDeps, levelOf, type LevelContext, type PlaybackDrainDeps } from '../useAudioLevel';

/** How often the legs that aren't played are checked. */
export const STRAY_POLL_MS = 100;
/** Below this the burst is over, so the next rise counts again. */
const QUIET_LEVEL = SPEAKING_LEVEL / 2;

export type StrayAudioDeps = Pick<PlaybackDrainDeps, 'createContext' | 'setInterval' | 'clearInterval'>;

export interface StrayAudioCounter {
  /** A leg's current stream and whether it is played now. */
  update(legId: string, stream: MediaStream | null, played: boolean): void;
  /** The leg is no longer on the call. */
  remove(legId: string): void;
  /** Bursts of audio heard from a leg that wasn't played, so far. */
  drops(): number;
  /** Stop listening to every leg. The count stays readable. */
  stop(): void;
}

interface Watched {
  stream: MediaStream;
  played: boolean;
  loud: boolean;
  source: ReturnType<LevelContext['createMediaStreamSource']>;
  analyser: ReturnType<LevelContext['createAnalyser']>;
  samples: Float32Array;
}

export function createStrayAudioCounter(deps: StrayAudioDeps = browserPlaybackDrainDeps()): StrayAudioCounter {
  const legs = new Map<string, Watched>();
  let ctx: LevelContext | null = null;
  let noContext = false;
  let timer: unknown = null;
  let count = 0;
  let stopped = false;

  const detach = (legId: string): void => {
    const leg = legs.get(legId);
    if (!leg) return;
    legs.delete(legId);
    try { leg.source.disconnect(); } catch { /* telemetry-exempt: already disconnected. */ }
    if (legs.size === 0 && timer !== null) { deps.clearInterval(timer); timer = null; }
  };

  const poll = (): void => {
    for (const leg of legs.values()) {
      if (leg.played) { leg.loud = false; continue; }
      leg.analyser.getFloatTimeDomainData(leg.samples);
      const level = levelOf(leg.samples);
      if (!leg.loud && level > SPEAKING_LEVEL) { leg.loud = true; count += 1; }
      else if (leg.loud && level < QUIET_LEVEL) leg.loud = false;
    }
  };

  const attach = (legId: string, stream: MediaStream, played: boolean): void => {
    if (!ctx && !noContext) {
      try { ctx = deps.createContext(); } catch { /* telemetry-exempt: without WebAudio nothing is counted; the call is unaffected. */ ctx = null; }
      if (!ctx) noContext = true;
    }
    if (!ctx) return;
    let source: Watched['source'] | null = null;
    try {
      source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      // Into the analyser only, never to a destination: nothing is played or kept from here.
      source.connect(analyser);
      legs.set(legId, { stream, played, loud: false, source, analyser, samples: new Float32Array(analyser.fftSize) });
    } catch {
      // telemetry-exempt: this leg isn't counted; the call itself is unaffected.
      try { source?.disconnect(); } catch { /* telemetry-exempt: never connected. */ }
      return;
    }
    if (timer === null) timer = deps.setInterval(poll, STRAY_POLL_MS);
  };

  return {
    update(legId, stream, played) {
      if (stopped) return;
      const leg = legs.get(legId);
      if (leg && leg.stream === stream) { leg.played = played; return; }
      detach(legId);
      if (stream) attach(legId, stream, played);
    },
    remove(legId) { detach(legId); },
    drops: () => count,
    stop() {
      if (stopped) return;
      stopped = true;
      for (const legId of [...legs.keys()]) detach(legId);
      if (timer !== null) { deps.clearInterval(timer); timer = null; }
      const context = ctx;
      ctx = null;
      if (context) void Promise.resolve(context.close()).catch((): void => undefined);
    },
  };
}
