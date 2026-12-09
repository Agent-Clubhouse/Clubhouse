/**
 * The ready chime: a short two-note sound when a call is ready to talk, so the
 * person doesn't have to watch the screen. It is generated, not a file, quiet,
 * and off with one switch that is remembered on this computer. It never plays
 * while the call is muted, and it is separate from Reduce Motion, which only
 * calms the getting-ready animation.
 */
const STORAGE_KEY = 'clubhouse.voice.readyChime';

export interface ChimeDeps {
  createContext?: () => AudioContext;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

function storageOf(deps?: ChimeDeps): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (deps && 'storage' in deps) return deps.storage ?? null;
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // telemetry-exempt: storage can be unavailable (privacy mode); the chime stays on by default.
    return null;
  }
}

/** On unless the person turned it off. */
export function readyChimeEnabled(deps?: ChimeDeps): boolean {
  try {
    return storageOf(deps)?.getItem(STORAGE_KEY) !== 'off';
  } catch {
    // telemetry-exempt: an unreadable preference reads as the default (on).
    return true;
  }
}

export function setReadyChimeEnabled(enabled: boolean, deps?: ChimeDeps): void {
  try {
    storageOf(deps)?.setItem(STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {
    // telemetry-exempt: the choice lasts only for this window when it can't be saved.
  }
}

/** Play the chime now. Never throws: a sound that can't play is not worth a call. */
export function playReadyChime(deps?: ChimeDeps): void {
  try {
    const context = deps?.createContext ? deps.createContext() : new AudioContext();
    const start = context.currentTime;
    [660, 880].forEach((hz, i) => {
      const osc = context.createOscillator();
      const gain = context.createGain();
      osc.type = 'sine';
      osc.frequency.value = hz;
      const at = start + i * 0.14;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.06, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
      osc.connect(gain).connect(context.destination);
      osc.start(at);
      osc.stop(at + 0.24);
    });
    setTimeout(() => { void context.close().catch((): void => undefined); }, 700);
  } catch {
    // telemetry-exempt: a chime that can't play changes nothing about the call.
  }
}
