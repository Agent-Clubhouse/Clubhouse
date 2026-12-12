// Not wired into the app yet: kept for #5160 (the voice settings usage card).
import { useEffect, useState } from 'react';
import { isVoiceUsageToday, type VoiceUsageToday } from '../../../../shared/voice';
import type { VoicePhase } from './voice-call';

/** Minutes for the usage line: none at all is "0 min", any use under a minute is "<1 min". */
export function usageMinutes(minutes: number): string {
  if (minutes > 0 && minutes < 0.5) return '<1 min';
  return `${Math.round(minutes)} min`;
}

/** Read today's use again this often while a call is live. */
const USAGE_REFRESH_MS = 30_000;

/**
 * Today's voice minutes and estimated cost, from main
 * (window.clubhouse.voice.getUsage, checked with isVoiceUsageToday): read on
 * mount, when a call starts or ends, and every 30 s while one is live. For
 * display only; null until read, or if it can't be. Pass the window's call
 * phase (useVoiceCallStore((s) => s.call.phase)), or 'idle' to read once.
 */
export function useVoiceUsage(phase: VoicePhase): VoiceUsageToday | null {
  const [usage, setUsage] = useState<VoiceUsageToday | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      Promise.resolve()
        .then(() => window.clubhouse.voice.getUsage())
        .then((u) => { if (live) setUsage(isVoiceUsageToday(u) ? u : null); })
        // telemetry-exempt: the estimate is display only; without it the line is hidden.
        .catch(() => { if (live) setUsage(null); });
    };
    if (phase === 'starting') return () => { live = false; };
    read();
    const timer = phase === 'live' ? setInterval(read, USAGE_REFRESH_MS) : null;
    return () => { live = false; if (timer) clearInterval(timer); };
  }, [phase]);
  return usage;
}
