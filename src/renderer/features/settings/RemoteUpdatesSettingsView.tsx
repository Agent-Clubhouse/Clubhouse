import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_UPDATE_OWNER_ID, APP_UPDATE_OWNER_PATH, type AppUpdateRequest, type AppUpdateStatus } from '../../../shared/app-update';
import { type SatelliteConnection, useAnnexClientStore } from '../../stores/annexClientStore';
import { sameSnapshotValue } from '../../stores/snapshot-delta';
import { remoteCommand, remoteCommandOrPending } from '../../services/remote-commands';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { Button } from '../../components/Button';
import { RemoteApproval } from '../dispatcher/RemoteApprovals';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';
import { remoteControlReason } from './remoteCapabilityReasons';

/** A check the host answered 'pending' for, with no status change since, stops saying Checking after this. */
export const REMOTE_UPDATE_CHECK_PENDING_MS = 90_000;

function liveUpdate(satellite: SatelliteConnection | undefined): AppUpdateStatus | null {
  if (!satellite?.snapshotReceipt) return null;
  return (satellite.snapshot as { appUpdate?: AppUpdateStatus } | null)?.appUpdate ?? null;
}

const olderHost = (name: string) => `Update ${name} from that computer. It’s on an older version of Clubhouse.`;
const unconfirmed = (name: string) => `${name} didn’t confirm an update approval. Check its update status before trying again.`;

function requestFailure(error: unknown, host: string): { message: string } | { unsupported: true } {
  const detail = ipcErrorMessage(error);
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  if (status === 'rejected' && ['unknown_command', 'unsupported_command', 'unsupported_version'].includes(code)) {
    return { unsupported: true };
  }
  if (code === 'invalid_command' && detail === code) return { message: `${host} couldn’t read the update request. Please try again.` };
  if (['authorization_changed', 'authorization_revoked', 'client_certificate_required', 'command_scope_changed', 'forbidden', 'unauthorized'].includes(code)) {
    return { message: `Access to ${host} changed. Reconnect or pair again before requesting the update.` };
  }
  if (code === 'command_capacity') return { message: `${host} is busy. Try requesting the update again in a moment.` };
  if (code === 'epoch_mismatch') return { message: `${host} restarted. Check for updates again.` };
  if (status === 'pending' || status === 'unconfirmed' || code === 'command_outcome_unknown' || code === 'command_conflict') return { message: unconfirmed(host) };
  if (code === 'command_failed') return { message: `${host} couldn’t prepare the update approval. Check its update status.` };
  if (status === 'rejected') return { message: `${host} refused the update request. ${detail}` };
  if (status === 'failed') return { message: `The update request failed on ${host}. ${detail}` };
  return { message: `Couldn’t send the update request to ${host}. ${detail}` };
}

function formatUpdateState(state: string): string {
  if (state === 'pending_approval') return 'Waiting for approval';
  if (state === 'waiting_for_idle') return 'Waiting for idle agents';
  if (state === 'restarting') return 'Restarting';
  if (state === 'cancelled') return 'Cancelled';
  if (state === 'failed') return 'Failed';
  return state;
}

function useApprovalExpired(requestExpiry?: string | null, grantExpiry?: string | null): boolean {
  // Neither part of a review can extend the other one's lifetime.
  const deadline = Math.min(...[requestExpiry, grantExpiry].map((value) => Date.parse(value ?? '')).filter(Number.isFinite));
  const [tick, setTick] = useState(0);
  const expired = Date.now() >= deadline;
  useEffect(() => {
    if (!Number.isFinite(deadline) || expired) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(deadline - Date.now(), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [deadline, expired, tick]);
  return expired;
}

/**
 * What the host's update check came to (#5642), in the local page's terms. A
 * remote status has no "checking" state, so while a check runs here it is
 * said by the caller, not from the status.
 */
export function remoteUpdateResult(update: AppUpdateStatus, hostName: string): string {
  const next = update.availableVersion ? `v${update.availableVersion}` : 'An update';
  if (update.state === 'unsupported') return update.reason ?? `${hostName} can't update itself.`;
  if (update.state === 'ready') return `${next} is ready to install on ${hostName}.`;
  if (update.state === 'downloading') return `Downloading ${next} on ${hostName}, ${Math.floor(update.downloadProgress)}%.`;
  if (update.state === 'available') return `${next} is available for ${hostName}.${update.reason ? ` ${update.reason}` : ''}`;
  return update.reason ? `Couldn't finish the check: ${update.reason}` : `${hostName} is up to date (v${update.currentVersion}).`;
}

interface RemoteUpdatesProps {
  satelliteId: string;
  fingerprint: string;
  hostName: string;
}

export function RemoteUpdatesSettingsView(props: RemoteUpdatesProps) {
  const satellite = useAnnexClientStore((state) => state.satellites.find((item) => item.id === props.satelliteId));
  // Even the same paired computer gets a new connection. Late replies can only update their original view.
  return <ConnectedUpdates key={satellite?.connectionGeneration} {...props} satellite={satellite} />;
}

function ConnectedUpdates({ satelliteId, fingerprint, hostName, satellite }: RemoteUpdatesProps & { satellite: SatelliteConnection | undefined }) {
  const connected = satellite?.state === 'connected' && !satellite?.needsPairing;
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, satellite?.connectionGeneration ?? 0);

  const [update, setUpdate] = useState<AppUpdateStatus | null>(() => liveUpdate(satellite));
  const statusRevision = useRef(0);
  const latest = useRef(update);
  const lastConfirmedRequest = useRef(update?.request);
  const requestRevision = useRef(0);
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [commandUnsupported, setCommandUnsupported] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * The check (#5642): 'running' while it is asked or still going on the host
   * (a download can outlast the host's wait, which answers 'pending'); 'done'
   * once it has a result to say. The result is said next to the button.
   */
  const [check, setCheck] = useState<'idle' | 'running' | 'done'>('idle');
  /** The host answered 'pending': the check goes on there. */
  const [pending, setPending] = useState(false);

  const acceptStatus = useCallback((value: AppUpdateStatus | null) => {
    latest.current = value;
    setUpdate(value);
    // A pause drops the receipt on the same connection. Hide the review, but keep the
    // last confirmed request for comparison until the host sends another status.
    if (!value) return;
    const before = lastConfirmedRequest.current;
    const after = value.request;
    lastConfirmedRequest.current = after;
    // The host retains the previous failed or cancelled request across unrelated status changes.
    // Only a new request or a transition of the existing one supersedes a send failure.
    const changed = after && (!before || after.requestId !== before.requestId || after.state !== before.state || after.version !== before.version);
    const cleared = !after && (before?.state === 'pending_approval' || before?.state === 'waiting_for_idle');
    if (!changed && !cleared) return;
    requestRevision.current++;
    setError(null);
    setNotice(null);
    setRequestError(cleared ? `The update request was cleared. ${value.reason || 'Check for updates again before retrying.'}` : null);
  }, []);

  useEffect(() => {
    if (check !== 'running' || !pending) return undefined;
    const timer = setTimeout(() => {
      setCheck('idle');
      setNotice(`${hostName} is still checking. Its update status above changes when the check ends.`);
    }, REMOTE_UPDATE_CHECK_PENDING_MS);
    return () => clearTimeout(timer);
  }, [check, pending, hostName]);

  useEffect(() => {
    // Observe host pushes in arrival order, even when React batches a snapshot and a later event.
    acceptStatus(liveUpdate(useAnnexClientStore.getState().satellites.find((item) => item.id === satelliteId)));
    const observe = (value: AppUpdateStatus | null) => {
      statusRevision.current++;
      acceptStatus(value);
      setCheck((now) => !value ? 'idle' : now === 'running' ? 'done' : now);
    };
    const offSnapshot = useAnnexClientStore.subscribe((state, previous) => {
      if (state.satellites === previous.satellites) return;
      const current = state.satellites.find((item) => item.id === satelliteId);
      const prior = previous.satellites.find((item) => item.id === satelliteId);
      if (current?.connectionGeneration === prior?.connectionGeneration) {
        // Icon and canvas refreshes can republish a cached snapshot with a new object identity.
        if (current?.snapshotReceipt === prior?.snapshotReceipt) return;
        // An unrelated host change must not finish a check or discard its result.
        if (sameSnapshotValue(liveUpdate(current), latest.current)) return;
      }
      observe(liveUpdate(current));
    });
    const offEvent = window.clubhouse.annexClient.onSatelliteEvent((event) => {
      if (event.satelliteId !== satelliteId || event.type !== 'app_update:changed') return;
      const value = event.payload as AppUpdateStatus;
      if (value && typeof value.currentVersion === 'string' && typeof value.state === 'string') observe(value);
    });
    return () => { offSnapshot(); offEvent(); };
  }, [satelliteId, acceptStatus]);

  const changeRequest = async (command: { type: 'app.update.request' } | { type: 'app.update.cancel'; requestId: string }) => {
    if (!update) return;
    const revision = statusRevision.current;
    const sentAt = requestRevision.current;
    const superseded = () => command.type === 'app.update.cancel' ? revision !== statusRevision.current : sentAt !== requestRevision.current;
    setBusy(true);
    setError(null);
    setRequestError(null);
    setNotice(null);
    try {
      const result = await remoteCommand<AppUpdateRequest>(satelliteId, command);
      if (superseded()) return;
      if (command.type === 'app.update.request') {
        // A completed command is not evidence of an approval. The review arrives separately in the grant snapshot.
        if (revision !== statusRevision.current || typeof result?.requestId !== 'string' || !result.requestId.trim() || result.state !== 'pending_approval'
            || typeof result.version !== 'string' || !result.version.trim() || result.error) {
          setRequestError(typeof result?.error === 'string' && result.error.trim() ? result.error : unconfirmed(hostName));
          return;
        }
      }
      acceptStatus({ ...update, request: result });
      if (command.type === 'app.update.cancel') setNotice('Host confirmed the update request was cancelled.');
    } catch (e) {
      // telemetry-exempt: show the refusal separately from the host's live status, which can change during the request.
      if (superseded()) return;
      if (command.type === 'app.update.request') {
        const problem = requestFailure(e, hostName);
        if ('unsupported' in problem) setCommandUnsupported(true);
        else setRequestError(problem.message);
      } else setError(ipcErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || !connected;
  // appUpdate and app.update.request shipped together. A retained or missing snapshot proves nothing.
  const unsupported = connected && (commandUnsupported
    || (!update && !!satellite.snapshotReceipt && !!satellite.snapshot && !('appUpdate' in satellite.snapshot)
      && !satellite.snapshot.snapshotTruncated?.omitted?.includes('appUpdate')));
  const request = update?.request;
  const awaitingApproval = request?.state === 'pending_approval';
  const active = awaitingApproval || request?.state === 'waiting_for_idle' || request?.state === 'restarting';
  const answered = awaitingApproval && answeredId === request.requestId;
  // A reopened connection retains the previous snapshot until the host sends a fresh one.
  const matchingGrant = connected && satellite.snapshotReceipt && satellite.fingerprint.toLowerCase() === fingerprint.toLowerCase()
    && awaitingApproval && !answered && update?.state === 'ready' && update.availableVersion === request.version
    ? satellite.snapshot?.grantRequests?.find((row) =>
      !row.origin && row.projectId === APP_UPDATE_OWNER_PATH && row.agent?.agentId === APP_UPDATE_OWNER_ID
      && row.requestId === request.requestId && row.update?.version === request.version
      && row.kind === 'call' && row.answers?.includes('allow_once') && !row.reviewUnavailable)
    : undefined;
  const expired = useApprovalExpired(awaitingApproval && !answered ? request.expiresAt : null, matchingGrant?.expiresAt);
  const approval = expired ? undefined : matchingGrant;
  const missingApproval = awaitingApproval && !answered && !approval;
  let issue = expired ? 'The update approval expired. Check for updates again before retrying.' : error;
  if (!issue && missingApproval) {
    issue = update?.availableVersion !== request.version
      ? `The update on ${hostName} changed. Check its update status before requesting another approval.`
      : `No matching approval for v${request.version} has arrived from ${hostName}. Check Needs you on ${hostName} or check for updates again.`;
  }
  if (!issue && !active) issue = unsupported ? olderHost(hostName) : requestError;

  return (
    <SettingsPage
      title="Updates"
      description="Automatic update checks and downloads."
      actions={<Button kind="ghost" disabled={!connected || controller.busy} onClick={controller.reload}>Refresh</Button>}
      testId="remote-updates-settings"
    >
      <RemoteAppSettingsStatus hostName={hostName} connected={connected} controller={controller} />

      <div className="mt-[22px]">
        <RemoteCatalogField
          settingKey="update.autoUpdate"
          labelOverride="Automatic updates"
          helpOverride="Check for updates every 4 hours and download in the background."
          hostName={hostName}
          controller={controller}
          connected={connected}
        />
        <RemoteCatalogField
          settingKey="update.previewChannel"
          labelOverride="Preview versions"
          helpOverride="Get upcoming features early, before they are officially released."
          hostName={hostName}
          controller={controller}
          connected={connected}
        />
      </div>

      <SettingsSection title="Status">
        <SettingsField
          label="Clubhouse update"
          help={update
            ? `Running v${update.currentVersion}${update.availableVersion ? `, v${update.availableVersion} available` : ''}${update.reason ? `. ${update.reason}` : '.'}`
            : `Check ${hostName} for an available Clubhouse update.`}
        >
          <Button
            kind="ghost"
            disabled={locked || check === 'running' || (unsupported && !update)}
            onClick={() => {
              const revision = statusRevision.current;
              setBusy(true);
              setError(null);
              setRequestError(null);
              setNotice(null);
              setCheck('running');
              setPending(false);
              void remoteCommandOrPending<AppUpdateStatus>(satelliteId, { type: 'app.update.check' })
                .then((answer) => {
                  if (revision !== statusRevision.current) return;
                  if (!('value' in answer)) { setPending(true); return; } // Still running there: its status events say how it ends.
                  acceptStatus(answer.value);
                  setCheck('done');
                })
                .catch((e: unknown) => {
                  if (revision !== statusRevision.current) return;
                  setCheck('idle');
                  setError(ipcErrorMessage(e));
                })
                .finally(() => setBusy(false));
            }}
          >
            {check === 'running' ? 'Checking…' : 'Check for update'}
          </Button>
          {(update?.state === 'ready' || unsupported) && !active && (
            <Button
              disabled={locked || unsupported}
              onClick={() => void changeRequest({ type: 'app.update.request' })}
            >
              Request update
            </Button>
          )}
        </SettingsField>
        {check === 'running' && (
          <p role="status" className={settingsHelp} data-testid="remote-update-result">Checking {hostName} for updates…</p>
        )}
        {check === 'done' && update && !active && !issue && (
          <p role="status" className={settingsHelp} data-testid="remote-update-result">{remoteUpdateResult(update, hostName)}</p>
        )}
        {/* Said next to what was clicked, not only at the top of the page. */}
        {issue && <p role="alert" className={settingsError} data-testid="remote-update-error">{issue}</p>}
        {notice && <p role="status" className={settingsHelp}>{notice}</p>}

        {request && (
          <SettingsField
            label="Update request"
            help={
              <span role={request.state === 'failed' ? 'alert' : 'status'} className={request.state === 'failed' ? settingsError : undefined}>
                {answered ? `Waiting for ${hostName} to report the update status.` : missingApproval ? 'Approval unavailable here' : formatUpdateState(request.state)}
                {request.error ? `. ${request.error}` : ''}
              </span>
            }
          >
            {!approval && !answered && !expired && ['pending_approval', 'waiting_for_idle', 'failed'].includes(request.state) && (
              <Button
                kind="ghost"
                disabled={locked}
                onClick={() => void changeRequest({ type: 'app.update.cancel', requestId: request.requestId })}
              >
                Cancel update request
              </Button>
            )}
          </SettingsField>
        )}
        {approval && (
          <RemoteApproval
            key={approval.requestId}
            item={{ machine: fingerprint.toLowerCase(), machineName: hostName, request: approval }}
            onAnswered={() => setAnsweredId(approval.requestId)}
          />
        )}

        <SettingsField
          label="Last checked"
          help={remoteControlReason('app.updates.last-checked', hostName)}
          disabled
        />
        <SettingsField
          label="Download manually"
          help={remoteControlReason('app.updates.download-manually', hostName)}
          disabled
        />
      </SettingsSection>
    </SettingsPage>
  );
}
