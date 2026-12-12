/**
 * How long the window's voice call has been connected, as a phone shows it:
 * mm:ss, then h:mm:ss after an hour. It starts when the call connects (not
 * while connecting), and stops where the call ended. Its own small component,
 * so the call screen and the pill can each drop it in; it reads the window's
 * call (voiceCallStore) and needs no props.
 */
import { useEffect, useState } from 'react';
import { useVoiceCallStore, type VoiceCallShellState } from './voiceCallStore';

const pad = (n: number) => String(n).padStart(2, '0');

/** 0:05 → "00:05", 12 min → "12:00", over an hour → "1:02:03". */
export function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** The same length in words, for a screen reader. */
function spokenDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return [h > 0 && part(h, 'hour'), (h > 0 || m > 0) && part(m, 'minute'), part(s, 'second')].filter(Boolean).join(' ');
}

export type VoiceCallStatusWord = 'connecting' | 'active' | 'standby' | 'ended';

/** What a call says about itself, as a phone does: standby is "On hold". */
export const CALL_STATUS_TEXT: Record<VoiceCallStatusWord, string> = {
  connecting: 'Connecting…',
  active: 'On call',
  standby: 'On hold',
  ended: 'Call ended',
};

/** The window's call status, for the call screen and the pill. */
export function callStatus(s: VoiceCallShellState): VoiceCallStatusWord {
  if (s.grouped) return 'active';
  if (s.screen === 'ended' && s.call.phase === 'idle') return 'ended';
  if (s.call.phase === 'starting') return 'connecting';
  if (s.call.phase === 'live') return s.call.mode === 'standby' ? 'standby' : 'active';
  return 'ended';
}

export function useVoiceCallStatus(): VoiceCallStatusWord {
  return useVoiceCallStore(callStatus);
}

export function VoiceCallTimer({ className = '' }: { className?: string }) {
  const connectedAt = useVoiceCallStore((s) => s.connectedAt);
  const endedAt = useVoiceCallStore((s) => s.endedAt);
  const [now, setNow] = useState(() => Date.now());
  const running = connectedAt !== null && endedAt === null;
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (connectedAt === null) return null;
  const ms = (endedAt ?? now) - connectedAt;
  return (
    <span
      role="timer"
      aria-label={`Call time ${spokenDuration(ms)}`}
      className={`tabular-nums text-xs text-ctp-subtext0 ${className}`}
      data-testid="voice-call-timer"
    >
      {formatCallDuration(ms)}
    </span>
  );
}
