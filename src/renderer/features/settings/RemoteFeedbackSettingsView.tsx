/** A paired computer's feedback page. */
import { useState } from 'react';
import type { FeedbackStatus } from '../../../shared/feedback-types';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { useRemoteRead } from '../../hooks/useRemoteRead';
import { FeedbackHeldReports } from './FeedbackHeldReports';
import { connectFailedMessage, FeedbackConnection, feedbackFacts, formatDate } from './FeedbackSettingsView';
import { settingsError, settingsHelp, SettingsPage } from './SettingsLayout';
import type { RemotePageProps } from './remotePageParts';

/** Its message belongs to the connection it came over, so it starts anew with the next one. */
export function RemoteFeedbackSettingsView(page: RemotePageProps) {
  return <RemoteFeedbackSettings key={`${page.fingerprint}:${page.generation}:${page.connected}`} {...page} />;
}

function RemoteFeedbackSettings(page: RemotePageProps) {
  const { fingerprint, hostName, connected } = page;
  const feedback = useRemoteRead<FeedbackStatus>(page,
    () => window.clubhouse.annexClient.appGetFeedbackStatus(fingerprint), `Could not read feedback status from ${hostName}.`);
  const { value: status, error, loading, saving } = feedback;
  const [message, setMessage] = useState<string | null>(null);

  const change = (run: () => Promise<{ status: FeedbackStatus; message: string }>, failed: string) => {
    if (!connected || saving) return;
    setMessage(null);
    void feedback.save(async () => {
      try {
        const result = await run();
        setMessage(result.message);
        return () => result.status;
      } catch {
        // telemetry-exempt: shown to the user, without echoing the invitation.
        setMessage(failed);
      }
    }, failed);
  };

  const connect = (invitation: string) => change(async () => {
    const result = await window.clubhouse.annexClient.appConnectFeedback(fingerprint, invitation);
    return { status: result.status, message: result.connected ? `Connected on ${hostName}.` : connectFailedMessage(result.status.notice) };
  }, `Couldn't connect on ${hostName}.`);

  const disconnect = () => change(async () => {
    const result = await window.clubhouse.annexClient.appDisconnectFeedback(fingerprint);
    return {
      status: result.status,
      message: !result.forgotten ? `Couldn't disconnect on ${hostName}. The saved access couldn't be removed from secure storage.`
        : result.revoked === false ? `Disconnected on ${hostName}. The server couldn't be told; the access will lapse on its own.`
          : `Disconnected on ${hostName}.`,
    };
  }, `Couldn't disconnect on ${hostName}.`);

  const locked = !connected || saving;
  const facts = status && feedbackFacts(status);
  const expires = formatDate(status?.expiresAt ?? null);

  return (
    <SettingsPage
      title="Feedback"
      description={`Connect feedback, view status and manage held reports on ${hostName}. Screenshot capture stays on the computer where the window is shown.`}
      testId="remote-feedback-settings"
      actions={
        <Button kind="ghost" disabled={locked || loading} onClick={() => void feedback.reload()}>
          Refresh
        </Button>
      }
    >
      {!connected && <p role="status" className={`${settingsHelp} mt-3`}>Reconnect to {hostName} to view its feedback status.</p>}
      {loading && !status && <p role="status" className={`${settingsHelp} mt-3`}>Reading feedback status from {hostName}…</p>}
      {error && <p role="alert" className={`${settingsError} mt-3`}>{error}</p>}

      {status && facts && (
        <>
          {!status.storage.available && (
            <p className={`${textRole.compact} text-ctp-warning mt-3`} data-testid="remote-feedback-storage-unavailable">
              Feedback on {hostName} needs its system keyring to keep credentials safe, and secure storage is not available right now.
            </p>
          )}
          {facts.noticeText && (
            <p className={`${textRole.compact} text-ctp-warning mt-3`} role="status" data-testid="remote-feedback-notice">{facts.noticeText}</p>
          )}

          <FeedbackConnection
            idPrefix="remote-feedback"
            status={status}
            locked={locked}
            words={{
              connected: `Connected on ${hostName}`,
              connectedHelp: expires ? `Access expires ${expires}.` : undefined,
              previous: `Previous access on ${hostName} expires ${expires}.`,
              paste: `Paste the invitation you were sent to connect feedback on ${hostName}.`,
              rejected: `Feedback is not connected on ${hostName}. Disconnect clears this message, and saved reports stay on ${hostName}.`,
              saved: `Feedback access is saved on ${hostName}.`,
            }}
            onConnect={connect}
            onDisconnect={disconnect}
          />

          {message && message !== facts.noticeText && (
            <p className={`${textRole.caption} mt-2`} role="status" data-testid="remote-feedback-message">{message}</p>
          )}

          <FeedbackHeldReports
            status={status}
            onStatus={feedback.set}
            releaseHeld={(token) => window.clubhouse.annexClient.appReleaseHeldFeedback(fingerprint, token)}
            clearHeld={(token) => window.clubhouse.annexClient.appClearHeldFeedback(fingerprint, token)}
          />

          {(facts.waiting > 0 || status.outbox.blocked > 0) && (
            <p className={`${settingsHelp} mt-2`} data-testid="remote-feedback-outbox">
              {facts.waiting > 0 && !facts.needsSend && `${facts.waiting} ${facts.waiting === 1 ? 'report is' : 'reports are'} saved and waiting to send on ${hostName}.`}
              {facts.waiting > 0 && facts.needsSend && `${facts.waiting} ${facts.waiting === 1 ? 'report is' : 'reports are'} saved on ${hostName} and cannot be sent yet.`}
              {status.outbox.blocked > 0 && ` ${status.outbox.blocked} could not be delivered and stay on ${hostName}.`}
            </p>
          )}
        </>
      )}
    </SettingsPage>
  );
}
