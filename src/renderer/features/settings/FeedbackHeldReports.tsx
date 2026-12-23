import { useState } from 'react';
import type { FeedbackHeldClearResult, FeedbackHeldReleaseResult, FeedbackStatus } from '../../../shared/feedback-types';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { SettingsField, SettingsSection, settingsHelp } from './SettingsLayout';

const reports = (n: number) => `${n} ${n === 1 ? 'report' : 'reports'}`;

function sizeText(bytes: number): string {
  if (bytes <= 0) return '';
  return bytes < 1024 * 1024 ? ` (${Math.ceil(bytes / 1024)} KB)` : ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)`;
}

/** What a release did. Queued, because delivery comes later and may not happen at all. */
export function releaseResultText({ released, remaining, failed, code }: Omit<FeedbackHeldReleaseResult, 'status'>): string {
  if (code === 'not-enrolled') return 'Connect to Feedback to send held reports. Nothing was queued.';
  if (code === 'storage-unavailable') return 'Couldn\'t read saved feedback on this computer. Nothing was queued. Try Send again. If it keeps happening, restart Clubhouse.';
  if (code === 'stale-release') return 'The held reports changed. Nothing was queued.';
  const parts = [`${reports(released)} queued to send.`];
  if (remaining > 0) parts.push(`${remaining} still held.`);
  if (failed > 0) parts.push('Try Send again.');
  return parts.join(' ');
}

export function clearResultText({ cleared, remaining, failed, code }: Omit<FeedbackHeldClearResult, 'status'>): string {
  if (code === 'stale-release') return 'The held reports changed. Nothing was cleared.';
  if (code) return 'Couldn\'t read saved feedback on this computer. Nothing was cleared. Try Clear again. If it keeps happening, restart Clubhouse.';
  const parts = [`${reports(cleared)} cleared.`];
  if (remaining > 0) parts.push(`${remaining} still held.`);
  if (failed > 0) parts.push('Try Clear again.');
  return parts.join(' ');
}

/** How many reports are held and their size, and how much of that has saved state that can't be read. */
function heldCounts(outbox: FeedbackStatus['outbox']) {
  const { heldForEnrollment: held, heldBytes: bytes } = outbox;
  return {
    held,
    bytes,
    unreadable: Math.min(held, Math.max(0, outbox.heldUnreadable ?? 0)),
    unreadableBytes: Math.min(bytes, Math.max(0, outbox.heldUnreadableBytes ?? 0)),
  };
}

/** The confirmation holds what the user is shown, including the token, whatever status does next. */
type Ask = ReturnType<typeof heldCounts> & { kind: 'send' | 'clear'; token: string; changed: boolean };

function heldLabel(held: number, bytes: number, unreadable: number, unreadableBytes: number): string {
  const other = held - unreadable;
  if (unreadable === 0) return `${reports(held)} held${sizeText(bytes)}`;
  if (other === 0) return `${reports(held)} held${sizeText(unreadableBytes)} · saved state unreadable`;
  const otherBytes = Math.max(0, bytes - unreadableBytes);
  return `${reports(held)} held${sizeText(bytes)} · ${other} from an earlier connection${sizeText(otherBytes)}, ${unreadable} unreadable${sizeText(unreadableBytes)}`;
}

function heldHelpText(held: number, unreadable: number, releaseToken: string | null, clearToken: string | null): string {
  if (!clearToken) {
    return 'Couldn\'t read saved feedback on this computer, so these can\'t be sent or cleared right now. They stay on this computer.';
  }
  const other = held - unreadable;
  if (unreadable === 0) {
    return releaseToken
      ? 'These reports are waiting for your choice. They are from an earlier feedback connection and stay on this computer until you send or clear them.'
      : 'These reports are waiting for your choice. They are from an earlier feedback connection. Send isn\'t available without a working connection. You can clear them now, or connect and send them.';
  }
  if (other === 0) {
    return releaseToken
      ? 'Saved state for these reports can\'t be read right now, so they are held instead of sending on their own. Try Send first to queue them, or clear them from this computer.'
      : 'Saved state for these reports can\'t be read right now, so they are held instead of sending on their own. Send isn\'t available without a working connection. You can clear them now, or connect and try Send.';
  }
  const mix = `${other} ${other === 1 ? 'report is' : 'reports are'} from an earlier feedback connection, and ${unreadable} ${unreadable === 1 ? 'has' : 'have'} saved state that can't be read right now.`;
  return releaseToken
    ? `${mix} Try Send first to queue them, or clear them from this computer.`
    : `${mix} Send isn't available without a working connection. You can clear them now, or connect and try Send.`;
}

function clearHintText(held: number, unreadable: number, unreadableBytes: number, hasReleaseToken: boolean): string {
  if (unreadable === 0) {
    return hasReleaseToken
      ? 'To queue them to send instead, choose Cancel, then Send.'
      : 'Send isn\'t available without a working connection, so choose Cancel to keep them.';
  }
  const lead = unreadable === held
    ? 'Their saved state couldn\'t be read right now, so they may still be sendable.'
    : `${reports(unreadable)}${sizeText(unreadableBytes)} had unreadable saved state and may still be sendable.`;
  return hasReleaseToken
    ? `${lead} Try Send first: choose Cancel, then Send.`
    : `${lead} Send isn't available without a working connection, so choose Cancel to keep them.`;
}

/**
 * Reports saved under an earlier feedback connection or with unreadable local metadata never go
 * out with a new connection on their own: the user sends or clears them here. The enrollment
 * behind them is opaque, so nothing here can name an account.
 */
export function FeedbackHeldReports({
  status,
  onStatus,
  releaseHeld = (token) => window.clubhouse.feedback.releaseHeld(token),
  clearHeld = (token) => window.clubhouse.feedback.clearHeld(token),
}: {
  status: FeedbackStatus;
  onStatus: (status: FeedbackStatus) => void;
  releaseHeld?: (releaseToken: string) => Promise<FeedbackHeldReleaseResult>;
  clearHeld?: (clearToken: string) => Promise<FeedbackHeldClearResult>;
}) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { releaseToken, clearToken } = status.outbox;
  const counts = heldCounts(status.outbox);
  const { held, bytes, unreadable, unreadableBytes } = counts;

  const run = async (
    kind: Ask['kind'],
    token: string,
    act: () => Promise<{ status: FeedbackStatus; code?: string; text: string }>,
  ) => {
    setBusy(true);
    try {
      const { status: next, code, text } = await act();
      onStatus(next);
      const fresh = kind === 'send' ? next.outbox.releaseToken : next.outbox.clearToken;
      // The same token means status hasn't caught up yet: the SDK returns without it after 1 s.
      if (code === 'stale-release' && fresh && fresh !== token) {
        // Ask again with what's true now. Nothing changed, and only a new confirmation can change it.
        setAsk({ kind, token: fresh, ...heldCounts(next.outbox), changed: true });
        return;
      }
      setAsk(null);
      setMessage(text);
    } catch (err) {
      // telemetry-exempt: shown to the user
      setAsk(null);
      setMessage(`Couldn't ${kind === 'send' ? 'queue' : 'clear'} the held reports. ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const send = (token: string) => run('send', token, async () => {
    const { status: next, ...result } = await releaseHeld(token);
    return { status: next, code: result.code, text: releaseResultText(result) };
  });

  const clear = (token: string) => run('clear', token, async () => {
    const { status: next, ...result } = await clearHeld(token);
    return { status: next, code: result.code, text: clearResultText(result) };
  });

  if (held === 0 && !message && !ask) return null;

  return (
    <div data-testid="feedback-held">
      {held > 0 && (
        <SettingsSection title="Held reports">
          <SettingsField
            label={heldLabel(held, bytes, unreadable, unreadableBytes)}
            help={heldHelpText(held, unreadable, releaseToken, clearToken)}
          >
            <Button
              onClick={() => { setMessage(null); if (releaseToken) setAsk({ kind: 'send', token: releaseToken, ...counts, changed: false }); }}
              disabled={busy || !releaseToken}
              kind="ghost"
            >
              Send
            </Button>
            <Button
              onClick={() => { setMessage(null); if (clearToken) setAsk({ kind: 'clear', token: clearToken, ...counts, changed: false }); }}
              disabled={busy || !clearToken}
              kind="ghost"
            >
              Clear
            </Button>
          </SettingsField>
        </SettingsSection>
      )}
      {message && <p className={`${settingsHelp} mt-2`} role="status" data-testid="feedback-held-message">{message}</p>}
      {ask?.kind === 'send' && (
        <Modal open onClose={() => { if (!busy) setAsk(null); }} title="Send held reports?" width="w-[440px]" footer={
          <>
            <Button onClick={() => setAsk(null)} disabled={busy} kind="ghost">Cancel</Button>
            <Button onClick={() => void send(ask.token)} disabled={busy} kind="primary">Send</Button>
          </>
        }>
          <div className="space-y-3 text-[13px] text-ctp-subtext1" data-testid="feedback-held-confirm">
            {ask.changed && <p className="text-ctp-text">The held reports changed. Check the count and confirm again.</p>}
            <p>{reports(ask.held)}{sizeText(ask.bytes)} held on this computer will be queued to send with the current feedback connection, exactly as you reviewed them.</p>
            {ask.unreadable > 0 && (
              <p>{ask.unreadable === ask.held
                ? 'This retries reports whose saved state couldn\'t be read right now.'
                : `Includes ${reports(ask.unreadable)}${sizeText(ask.unreadableBytes)} whose saved state couldn't be read right now.`}</p>
            )}
          </div>
        </Modal>
      )}
      {ask?.kind === 'clear' && (
        <Modal open onClose={() => { if (!busy) setAsk(null); }} title="Clear held reports?" width="w-[440px]" footer={
          <>
            <Button onClick={() => setAsk(null)} disabled={busy} kind="ghost">Cancel</Button>
            <Button onClick={() => void clear(ask.token)} disabled={busy} kind="primary">Clear</Button>
          </>
        }>
          <div className="space-y-3 text-[13px] text-ctp-subtext1" data-testid="feedback-held-confirm">
            {ask.changed && <p className="text-ctp-text">The held reports changed. Check the count and confirm again.</p>}
            <p>{reports(ask.held)}{sizeText(ask.bytes)} will be deleted from this computer. They can&apos;t be sent after this.</p>
            <p>{clearHintText(ask.held, ask.unreadable, ask.unreadableBytes, Boolean(releaseToken))}</p>
          </div>
        </Modal>
      )}
    </div>
  );
}
