import { useEffect, useRef, useState } from 'react';
import { APP_UPDATE_OWNER_ID, APP_UPDATE_OWNER_PATH, type AppUpdateRequest, type AppUpdateStatus } from '../../../shared/app-update';
import { type SatelliteConnection, useAnnexClientStore } from '../../stores/annexClientStore';
import { sameSnapshotValue } from '../../stores/snapshot-delta';
import { remoteCommand, remoteCommandOrPending } from '../../services/remote-commands';
import { Button } from '../../components/Button';
import { RemoteApproval } from '../dispatcher/RemoteApprovals';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';
import { remoteControlReason } from './remoteCapabilityReasons';

/** A check the host answered 'pending' for, with no status change since, stops saying Checking after this. */
export const REMOTE_UPDATE_CHECK_PENDING_MS = 90_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function liveUpdate(satellite: SatelliteConnection | undefined): AppUpdateStatus | null {
  if (!satellite?.snapshotReceipt) return null;
  return (satellite.snapshot as { appUpdate?: AppUpdateStatus } | null)?.appUpdate ?? null;
}

function formatUpdateState(state: string): string {
  if (state === 'pending_approval') return 'Waiting for approval';
  if (state === 'waiting_for_idle') return 'Waiting for idle agents';
  if (state === 'restarting') return 'Restarting';
  if (state === 'cancelled') return 'Cancelled';
  if (state === 'failed') return 'Failed';
  return state;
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

export function RemoteUpdatesSettingsView({
  satelliteId,
  fingerprint,
  hostName,
}: {
  satelliteId: string;
  fingerprint: string;
  hostName: string;
}) {
  const satellite = useAnnexClientStore((state) => state.satellites.find((item) => item.id === satelliteId));
  const connected = satellite?.state === 'connected' && !satellite?.needsPairing;
  const controller = useRemoteAppSettings(fingerprint, hostName, connected, satellite?.connectionGeneration ?? 0);

  const [update, setUpdate] = useState<AppUpdateStatus | null>(() => liveUpdate(satellite));
  const statusRevision = useRef(0);
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * The check (#5642): 'running' while it is asked or still going on the host
   * (a download can outlast the host's wait, which answers 'pending'); 'done'
   * once it has a result to say. The result is said next to the button.
   */
  const [check, setCheck] = useState<'idle' | 'running' | 'done'>('idle');
  /** The host answered 'pending': the check goes on there. */
  const [pending, setPending] = useState(false);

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
    let lastPush = liveUpdate(useAnnexClientStore.getState().satellites.find((item) => item.id === satelliteId));
    setUpdate(lastPush);
    const observe = (value: AppUpdateStatus | null) => {
      statusRevision.current++;
      lastPush = value;
      setUpdate(value);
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
        if (sameSnapshotValue(liveUpdate(current), lastPush)) return;
      }
      observe(liveUpdate(current));
    });
    const offEvent = window.clubhouse.annexClient.onSatelliteEvent((event) => {
      if (event.satelliteId !== satelliteId || event.type !== 'app_update:changed') return;
      const value = event.payload as AppUpdateStatus;
      if (value && typeof value.currentVersion === 'string' && typeof value.state === 'string') observe(value);
    });
    return () => { offSnapshot(); offEvent(); };
  }, [satelliteId]);

  const changeRequest = async (command: { type: 'app.update.request' } | { type: 'app.update.cancel'; requestId: string }) => {
    if (!update) return;
    const revision = statusRevision.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await remoteCommand<AppUpdateRequest>(satelliteId, command);
      if (revision !== statusRevision.current) return;
      setUpdate({ ...update, request: result });
      if (command.type === 'app.update.cancel') setNotice('Host confirmed the update request was cancelled.');
    } catch (e) {
      // telemetry-exempt: show the error here unless a newer host status superseded the reply.
      if (revision === statusRevision.current) setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || !connected;
  const request = update?.request;
  const awaitingApproval = request?.state === 'pending_approval';
  const active = awaitingApproval || request?.state === 'waiting_for_idle' || request?.state === 'restarting';
  const answered = awaitingApproval && answeredId === request.requestId;
  // A reopened connection retains the previous snapshot until the host sends a fresh one.
  const approval = connected && satellite.snapshotReceipt && satellite.fingerprint.toLowerCase() === fingerprint.toLowerCase()
    && awaitingApproval && !answered && update?.state === 'ready' && update.availableVersion === request.version
    ? satellite.snapshot?.grantRequests?.find((row) =>
      !row.origin && row.projectId === APP_UPDATE_OWNER_PATH && row.agent.agentId === APP_UPDATE_OWNER_ID
      && row.requestId === request.requestId && row.update?.version === request.version
      && row.kind === 'call' && row.answers.includes('allow_once') && !row.reviewUnavailable)
    : undefined;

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
            disabled={locked || check === 'running'}
            onClick={() => {
              const revision = statusRevision.current;
              setBusy(true);
              setError(null);
              setNotice(null);
              setCheck('running');
              setPending(false);
              void remoteCommandOrPending<AppUpdateStatus>(satelliteId, { type: 'app.update.check' })
                .then((answer) => {
                  if (revision !== statusRevision.current) return;
                  if (!('value' in answer)) { setPending(true); return; } // Still running there: its status events say how it ends.
                  setUpdate(answer.value);
                  setCheck('done');
                })
                .catch((e: unknown) => {
                  if (revision !== statusRevision.current) return;
                  setCheck('idle');
                  setError(messageOf(e));
                })
                .finally(() => setBusy(false));
            }}
          >
            {check === 'running' ? 'Checking…' : 'Check for update'}
          </Button>
          {update?.state === 'ready' && !active && (
            <Button
              disabled={locked}
              onClick={() => void changeRequest({ type: 'app.update.request' })}
            >
              Request update
            </Button>
          )}
        </SettingsField>
        {check === 'running' && (
          <p role="status" className={settingsHelp} data-testid="remote-update-result">Checking {hostName} for updates…</p>
        )}
        {check === 'done' && update && !active && (
          <p role="status" className={settingsHelp} data-testid="remote-update-result">{remoteUpdateResult(update, hostName)}</p>
        )}
        {/* Said next to what was clicked, not only at the top of the page. */}
        {error && <p role="alert" className={settingsError} data-testid="remote-update-error">{error}</p>}
        {notice && <p role="status" className={settingsHelp}>{notice}</p>}

        {request && (
          <SettingsField
            label="Update request"
            help={
              <span role="status">
                {answered ? `Waiting for ${hostName} to report the update status.` : formatUpdateState(request.state)}
                {request.error ? `. ${request.error}` : ''}
              </span>
            }
          >
            {!approval && !answered && ['pending_approval', 'waiting_for_idle', 'failed'].includes(request.state) && (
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
