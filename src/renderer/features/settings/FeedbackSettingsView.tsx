import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useBusy } from '../../hooks/useSaving';
import { errorText } from '../../../shared/error-text';
import type { FeedbackStatus } from '../../../shared/feedback-types';
import { FEEDBACK_NOTICE_TEXT, savedReportsNeedSend, useFeedbackStore } from '../../stores/feedbackStore';
import { FeedbackHeldReports } from './FeedbackHeldReports';
import { FeedbackTelemetryPrompt, type TelemetryShareAsk } from './FeedbackTelemetryPrompt';
import { DeveloperTelemetrySection, shareAskFrom, shareTelemetry } from './DeveloperTelemetrySection';
import { SettingsPage, SettingsSection, SettingsField, settingsInput, settingsHelp } from './SettingsLayout';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';

/**
 * After connecting, offer the developer telemetry destination: it asks the main
 * process, which requires confirming its host (and consent, when none was
 * given yet). It doesn't need any other destination on (#2097).
 * Returns what to confirm, or null when there's nothing to ask.
 */
async function developerTelemetryAsk(): Promise<TelemetryShareAsk | null> {
  const api = window.clubhouse.telemetrySettings;
  const status = await api.getStatus();
  const fb = status?.destinations.find((d) => d.id === 'framebriar');
  // Already on, or the user said "Not now" before: don't ask again.
  if (!fb || fb.enabled || fb.userOff) return null;
  return shareAskFrom(await api.setEnabled('framebriar', true, {}));
}

/** What the platform calls the keyring that safeStorage needs. */
function keyringName(): string {
  const p = window.clubhouse.platform;
  if (p === 'darwin') return 'macOS Keychain';
  if (p === 'win32') return 'Windows credential store';
  return 'system keyring (GNOME Keyring or KWallet)';
}

export function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : null;
}

/** Why the invitation we just sent didn't connect, as far as the notice tells. */
export function connectFailedMessage(notice: FeedbackStatus['notice']): string {
  if (notice === 'connection-uncertain') {
    return 'Couldn\'t confirm the connection. The feedback server can be slow to wake up and may still have accepted the invitation, so try the same one again. If it\'s refused, ask for a new one.';
  }
  if (notice === 'access-required') return 'That invitation wasn\'t accepted. It may have expired, been revoked or been used up. Ask for a new one.';
  if (notice === 'enrollment-response-rejected') return FEEDBACK_NOTICE_TEXT[notice];
  return 'Couldn\'t connect with that invitation.';
}

const STATE_TEXT: Record<string, string> = {
  checking: 'Checking…',
  connecting: 'Connecting…',
  disconnecting: 'Disconnecting…',
  offline: 'Offline. Feedback is saved and sent when Clubhouse is back online.',
  stopped: 'Paused.',
};

/** What both Feedback pages work out from a status. */
export function feedbackFacts(status: FeedbackStatus) {
  return {
    noticeText: status.notice ? FEEDBACK_NOTICE_TEXT[status.notice] : null,
    // Held reports are in pending too, but don't wait for the network.
    waiting: status.outbox.pending - status.outbox.heldForEnrollment,
    needsSend: savedReportsNeedSend(status.notice),
  };
}

/** The Connection section of this computer's Feedback page, or of a paired computer's: each brings its own words. */
export function FeedbackConnection({ idPrefix, status, locked, words, onConnect, onDisconnect }: {
  idPrefix: 'feedback' | 'remote-feedback';
  status: FeedbackStatus;
  locked: boolean;
  words: { connected: ReactNode; connectedHelp?: string; previous: string; paste: string; rejected: string; saved: string };
  onConnect: (invitation: string) => void;
  onDisconnect: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const cannotConnect = locked || !status.storage.available;
  const rejected = status.notice === 'enrollment-response-rejected';
  const disconnectButton = <Button onClick={onDisconnect} disabled={locked} kind="ghost">Disconnect</Button>;

  const connect = (e: React.FormEvent) => {
    e.preventDefault();
    const input = inputRef.current;
    const invitation = input?.value.trim() ?? '';
    // Clear the field at once: the invitation is single-use and never kept in the UI.
    if (input) input.value = '';
    if (invitation) onConnect(invitation);
  };

  return (
    <SettingsSection title="Connection">
      {status.connected ? (
        <SettingsField testId={`${idPrefix}-connected`} label={words.connected} help={words.connectedHelp}>
          {disconnectButton}
        </SettingsField>
      ) : (
        <form onSubmit={connect} data-testid={`${idPrefix}-connect-form`}>
          <SettingsField
            testId={`${idPrefix}-disconnected`}
            label="Invitation"
            htmlFor={`${idPrefix}-invitation`}
            help={status.enrolled && formatDate(status.expiresAt) ? words.previous : words.paste}
          >
            <input
              id={`${idPrefix}-invitation`}
              ref={inputRef}
              type="password"
              autoComplete="off"
              spellCheck={false}
              disabled={cannotConnect}
              placeholder="Paste the invitation you were sent"
              className={`${settingsInput} w-[240px]`}
            />
            <Button type="submit" disabled={cannotConnect} kind="primary">
              Connect
            </Button>
          </SettingsField>
        </form>
      )}

      {/* Offline, expired or revoked access is still an enrollment: Disconnect clears it and its notice. */}
      {!status.connected && (status.enrolled || status.notice) && (
        <SettingsField
          testId={`${idPrefix}-enrolled`}
          label={rejected ? 'Failed connection' : 'Saved access'}
          help={rejected ? words.rejected : words.saved}
        >
          {disconnectButton}
        </SettingsField>
      )}
    </SettingsSection>
  );
}

/**
 * Settings › Feedback: connect with an invitation (the only thing needed: no URL or key),
 * see the connection and its expiry, disconnect.
 */
export function FeedbackSettingsView() {
  const status = useFeedbackStore((s) => s.status);
  const loaded = useFeedbackStore((s) => s.loaded);
  const init = useFeedbackStore((s) => s.init);
  const setStatus = useFeedbackStore((s) => s.setStatus);
  const { busy, error: message, setError: setMessage, run } = useBusy(); // One line says how it went, well or not.
  const [shareAsk, setShareAsk] = useState<TelemetryShareAsk | null>(null);
  const [telemetryRevision, setTelemetryRevision] = useState(0);

  useEffect(() => { void init(); }, [init]);

  if (!status) {
    return (
      <SettingsPage
        title="Feedback"
        description={loaded ? 'Feedback isn\'t available right now.' : 'Loading…'}
        testId="feedback-settings"
      >
        {null}
      </SettingsPage>
    );
  }

  const connect = (invitation: string) => run(async () => {
    const result = await window.clubhouse.feedback.connect(invitation);
    setStatus(result.status);
    setMessage(result.connected ? 'Connected.' : connectFailedMessage(result.status.notice));
    if (result.connected) {
      // telemetry-exempt: optional offer; without it Feedback still works and the panel stays off.
      setShareAsk(await developerTelemetryAsk().catch((): null => null));
    }
  }, (err) => `Couldn't connect. ${errorText(err)}`);

  const disconnect = () => run(async () => {
    const result = await window.clubhouse.feedback.disconnect();
    setStatus(result.status);
    if (!result.forgotten) setMessage('Couldn\'t disconnect. The saved access couldn\'t be removed from secure storage.');
    else if (result.revoked === false) setMessage('Disconnected here. The server couldn\'t be told; the access will lapse on its own.');
    else setMessage('Disconnected.');
  }, (err) => `Couldn't disconnect. ${errorText(err)}`);

  const share = async () => {
    const ask = shareAsk;
    setShareAsk(null);
    if (!ask) return;
    const result = await shareTelemetry(ask);
    setMessage(result.ok ? 'Connected. Telemetry is shared with the developer too.' : 'Connected. Telemetry sharing didn\'t start; see Telemetry for the developer below.');
    setTelemetryRevision((n) => n + 1);
  };
  const declineShare = () => {
    setShareAsk(null);
    // Record the choice, so telemetry never turns it on behind the user's back.
    void window.clubhouse.telemetrySettings.setEnabled('framebriar', false).catch((): undefined => undefined)
      .then(() => setTelemetryRevision((n) => n + 1));
  };

  const expires = formatDate(status.expiresAt);
  const storageUnavailable = !status.storage.available;
  const stateText = STATE_TEXT[status.state];
  const { noticeText, waiting, needsSend } = feedbackFacts(status);

  return (
    <SettingsPage
      title="Feedback"
      description="Connecting lets you send feedback and screenshots to the developer."
      testId="feedback-settings"
    >
      <p className={`${settingsHelp} mt-3`}>
        After you connect, Clubhouse asks whether to share user activity and errors with the developer too. Nothing is shared unless you agree.
      </p>

      {storageUnavailable && (
        <p className={`${textRole.compact} text-ctp-warning mt-3`} data-testid="feedback-storage-unavailable">
          Feedback needs your {keyringName()} to keep its credential safe, and it isn&apos;t available. Clubhouse never stores the credential in plain text.
        </p>
      )}

      {status.notice && (
        <p className={`${textRole.compact} text-ctp-warning mt-3`} role="status" data-testid="feedback-notice">{noticeText}</p>
      )}

      <FeedbackConnection
        idPrefix="feedback"
        status={status}
        locked={busy}
        words={{
          connected: <>Connected{expires ? <span className="text-ctp-overlay1"> · access expires {expires}</span> : null}</>,
          previous: `Previous access expires ${expires}.`,
          paste: 'Paste the invitation you were sent. No URL or key needed.',
          rejected: 'Feedback isn\'t connected. Disconnect clears this message, and saved reports stay on this computer.',
          saved: 'Feedback access is saved on this computer.',
        }}
        onConnect={(invitation) => void connect(invitation)}
        onDisconnect={() => void disconnect()}
      />

      {stateText && <p className={`${settingsHelp} mt-2`} data-testid="feedback-state">{stateText}</p>}
      {/* The notice above already says it, in the same words. */}
      {message && message !== noticeText && <p className={`${textRole.caption} mt-2`} role="status" data-testid="feedback-message">{message}</p>}

      {shareAsk && <FeedbackTelemetryPrompt ask={shareAsk} onShare={() => void share()} onDecline={declineShare} />}

      <DeveloperTelemetrySection refreshKey={`${status.connected}:${telemetryRevision}`} />

      <FeedbackHeldReports status={status} onStatus={setStatus} />

      {(waiting > 0 || status.outbox.blocked > 0) && (
        <p className={`${settingsHelp} mt-2`} data-testid="feedback-outbox">
          {waiting > 0 && !needsSend && `${waiting} ${waiting === 1 ? 'report is' : 'reports are'} saved and waiting to send.`}
          {waiting > 0 && needsSend && `${waiting} ${waiting === 1 ? 'report is' : 'reports are'} saved on this computer and can't be sent yet. To send, ${status.notice === 'connection-uncertain' ? 'connect again' : 'connect with a new invitation'}, then choose Send under Held reports. To delete, choose Disconnect, then Clear under Held reports.`}
          {status.outbox.blocked > 0 && ` ${status.outbox.blocked} couldn't be delivered and are kept on this computer.`}
          {!needsSend && (status.outbox.correlationWaiting ?? 0) > 0 && ` ${status.outbox.correlationWaiting} are waiting for the feedback service to support their tracing references. Their reviewed contents are kept unchanged.`}
        </p>
      )}
    </SettingsPage>
  );
}
