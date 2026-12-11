/**
 * Adding an agent to the call that is on (#5189), on the call screen: who can
 * join, then where the audio goes, and a confirm. Nothing connects, and no
 * microphone is opened for the new one, until "Add to call" is pressed.
 *
 * Presentational: who can join and the confirmation come from main.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Button } from '../../../../components/Button';
import type { GroupCallCandidate, GroupCallUnavailableReason } from '../../../../../shared/voice-group';
import type { GroupAddState } from './groupCallStore';
import { NOBODY_TO_ADD, UNAVAILABLE_WORDS } from './group-words';

interface Props {
  add: Exclude<GroupAddState, { step: 'closed' }>;
  onPick: (hostId: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

function price(c: GroupCallCandidate): string {
  return c.activePerMin === null ? 'Price not known' : `About $${c.activePerMin.toFixed(2)} a minute`;
}

/** The Dispatcher's name, and which computer's it is when it isn't this one's. */
const nameOf = (c: GroupCallCandidate) => (c.computerLabel ? `${c.label} · ${c.computerLabel}` : c.label);

export function GroupCallConfirm({ add, onPick, onConfirm, onCancel }: Props) {
  const busy = add.step === 'confirm' && add.busy;
  const cancelling = add.step === 'confirm' && !!add.cancelling;
  // The panel takes focus as it opens and as it moves to the confirmation.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, [add.step]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || cancelling) return;
    e.preventDefault();
    e.stopPropagation();
    onCancel();
  };
  const common = {
    ref: panel, tabIndex: -1, onKeyDown, className: 'flex flex-col gap-3 w-full max-w-md px-7 focus:outline-none',
  };
  const error = add.step === 'list' && add.error ? <p className="text-xs text-ctp-error" role="alert">{add.error}</p> : null;

  if (add.step === 'confirm') {
    const joining = add.consent.participants.find((p) => p.hostId === add.hostId);
    const name = joining ? nameOf(joining) : 'this Dispatcher';
    return (
      <section {...common} aria-label="Confirm adding to the call" data-testid="group-call-confirm">
        <h2 className="text-sm text-ctp-text font-medium">Add {name} to this call?</h2>
        <p className="text-xs text-ctp-subtext1">
          Your microphone is sent to the Dispatchers below, each through its own computer&apos;s voice provider. {joining?.label ?? 'The new one'} gets
          a short summary of the call so far. One speaks at a time. Approvals are still tapped on screen; nothing said on the call approves anything.
        </p>
        <ul className="flex flex-col gap-2">
          {add.consent.participants.map((p) => (
            <li key={p.hostId} className="flex flex-col gap-0.5 border border-surface-1 rounded-md px-3 py-2" data-testid="group-call-destination">
              <span className="text-sm text-ctp-text">{nameOf(p)}</span>
              <span className="text-xs text-ctp-subtext0">
                {p.providerLabel}, voice {p.voiceLabel}. Your audio goes to {p.audioRecipient}. {price(p)}.
              </span>
            </li>
          ))}
        </ul>
        {/* Phase 3 (#5640): the host's own line, word for word, as plain text. Confirming it echoes the relay token. */}
        {add.consent.relay && <p className="text-xs text-ctp-text" data-testid="group-call-relay-line">{add.consent.relay.line}</p>}
        <div className="flex gap-2 justify-end">
          <Button kind="quiet" onClick={onCancel} disabled={cancelling}>Cancel</Button>
          <Button kind="primary" disabled={busy} onClick={onConfirm} data-testid="group-call-start">{cancelling ? 'Cancelling' : busy ? 'Adding' : 'Add to call'}</Button>
        </div>
      </section>
    );
  }

  const { hosts } = add;
  return (
    <section {...common} aria-label="Add to call" data-testid="group-call-pick">
      <h2 className="text-sm text-ctp-text font-medium">Add to call</h2>
      {error}
      {!hosts && <p className="text-xs text-ctp-subtext0" role="status">Checking who can join</p>}
      {hosts && hosts.eligible.length === 0 && !add.error && <p className="text-xs text-ctp-subtext0" data-testid="group-call-nobody">{NOBODY_TO_ADD}</p>}
      {hosts && hosts.eligible.length > 0 && (
        <ul className="flex flex-col gap-2">
          {hosts.eligible.map((c) => (
            <li key={c.hostId}>
              <button
                type="button"
                onClick={() => onPick(c.hostId)}
                className="w-full flex flex-col gap-0.5 text-left border border-surface-1 rounded-md px-3 py-2 hover:bg-surface-0"
                data-testid="group-call-candidate"
              >
                <span className="text-sm text-ctp-text">{nameOf(c)}</span>
                <span className="text-xs text-ctp-subtext0">{c.providerLabel}, voice {c.voiceLabel}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {hosts && hosts.unavailable.length > 0 && (
        <ul className="flex flex-col gap-1" aria-label="Can't be added now">
          {hosts.unavailable.map((h) => (
            <li key={h.hostId} className="flex justify-between gap-3 text-xs px-3" data-testid="group-call-unavailable">
              <span className="text-ctp-subtext1 truncate">{h.label}</span>
              <span className="text-ctp-subtext0 text-right">{UNAVAILABLE_WORDS[h.reason as Exclude<GroupCallUnavailableReason, 'already_in_call'>] ?? "Can't be added"}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <Button kind="quiet" onClick={onCancel}>Cancel</Button>
      </div>
    </section>
  );
}
