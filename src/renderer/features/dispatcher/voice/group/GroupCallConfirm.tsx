/**
 * Before a group call (#5189): pick up to two Dispatchers, then read where
 * the audio goes and confirm. Nothing connects, and the microphone is not
 * opened, until Start call is pressed on the confirmation step.
 *
 * Presentational: candidates and the confirmation come from main.
 */
import { useState } from 'react';
import { Button } from '../../../../components/Button';
import {
  GROUP_CALL_MAX_PARTICIPANTS, type GroupCallCandidate, type GroupCallConsentRequest,
} from '../../../../../shared/voice-group';

interface Props {
  candidates: readonly GroupCallCandidate[];
  /** Set once main has listed the destinations for the picked hosts. */
  consent: GroupCallConsentRequest | null;
  onReview: (hostIds: string[]) => void;
  onConfirm: (consentId: string) => void;
  onCancel: () => void;
  busy?: boolean;
  error?: string | null;
}

function price(c: GroupCallCandidate): string {
  return c.activePerMin === null ? 'Price not known' : `About $${c.activePerMin.toFixed(2)} a minute`;
}

function minutes(s: number): string {
  const m = Math.round(s / 60);
  return `${m} minute${m === 1 ? '' : 's'}`;
}

export function GroupCallConfirm({ candidates, consent, onReview, onConfirm, onCancel, busy, error }: Props) {
  const [picked, setPicked] = useState<string[]>([]);

  const toggle = (hostId: string) => {
    setPicked((p) => (p.includes(hostId)
      ? p.filter((h) => h !== hostId)
      : p.length < GROUP_CALL_MAX_PARTICIPANTS ? [...p, hostId] : p));
  };

  if (consent) {
    return (
      <section className="flex flex-col gap-4 p-6 max-w-lg" aria-label="Confirm group call" data-testid="group-call-confirm">
        <h2 className="text-base text-ctp-text font-medium">Start a group call?</h2>
        <p className="text-sm text-ctp-subtext1">
          Your microphone is sent to each Dispatcher below, through its own computer&apos;s voice provider. One speaks at a time.
          Approvals are still tapped on screen; nothing said on the call approves anything.
        </p>
        <ul className="flex flex-col gap-3">
          {consent.participants.map((p) => (
            <li key={p.hostId} className="flex flex-col gap-0.5 border border-surface-1 rounded-md px-3 py-2" data-testid="group-call-destination">
              <span className="text-sm text-ctp-text">{p.label}</span>
              <span className="text-xs text-ctp-subtext0">
                {p.providerLabel}, voice {p.voiceLabel}. Your audio goes to {p.audioRecipient}. {price(p)}.
              </span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-ctp-subtext0">The call ends after {minutes(consent.capS)}. What is said is shown during the call only and is not kept.</p>
        {error && <p className="text-xs text-ctp-error" role="alert">{error}</p>}
        <div className="flex gap-2 justify-end">
          <Button kind="quiet" onClick={onCancel}>Cancel</Button>
          <Button kind="primary" disabled={busy} onClick={() => onConfirm(consent.id)} data-testid="group-call-start">Start call</Button>
        </div>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-4 p-6 max-w-lg" aria-label="Pick Dispatchers" data-testid="group-call-pick">
      <h2 className="text-base text-ctp-text font-medium">Group call</h2>
      <p className="text-sm text-ctp-subtext1">Pick up to {GROUP_CALL_MAX_PARTICIPANTS} Dispatchers to talk with.</p>
      {candidates.length === 0
        ? <p className="text-sm text-ctp-subtext0">No Dispatcher is available for a group call.</p>
        : (
          <ul className="flex flex-col gap-2">
            {candidates.map((c) => {
              const on = picked.includes(c.hostId);
              const full = !on && picked.length >= GROUP_CALL_MAX_PARTICIPANTS;
              return (
                <li key={c.hostId}>
                  <label className={`flex items-center gap-3 text-sm ${full ? 'text-ctp-overlay1' : 'text-ctp-text'}`}>
                    <input type="checkbox" checked={on} disabled={full} onChange={() => toggle(c.hostId)} />
                    <span className="flex flex-col">
                      <span>{c.label}</span>
                      <span className="text-xs text-ctp-subtext0">{c.providerLabel}, voice {c.voiceLabel}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      {error && <p className="text-xs text-ctp-error" role="alert">{error}</p>}
      <div className="flex gap-2 justify-end">
        <Button kind="quiet" onClick={onCancel}>Cancel</Button>
        <Button kind="primary" disabled={busy || picked.length === 0} onClick={() => onReview(picked)} data-testid="group-call-review">Next</Button>
      </div>
    </section>
  );
}
