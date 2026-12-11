import { useEffect, useState } from 'react';
import type { AppUpdateRequest, AppUpdateStatus } from '../../../shared/app-update';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { remoteCommand, remoteCommandOrPending } from '../../services/remote-commands';
import { Button } from '../../components/Button';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';
import { remoteControlReason } from './remoteCapabilityReasons';

/** A check the host answered 'pending' for, with no status change since, stops saying Checking after this. */
export const REMOTE_UPDATE_CHECK_PENDING_MS = 90_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function formatUpdateState(state: string): string {
  if (state === 'pending_approval') return 'Waiting for approval';
  if (state === 'waiting_for_idle') return 'Waiting for idle agents';
  if (state === 'installing') return 'Installing';
  if (state === 'completed') return 'Completed';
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

  const [update, setUpdate] = useState<AppUpdateStatus | null>(
    (satellite?.snapshot as unknown as { appUpdate?: AppUpdateStatus })?.appUpdate ?? null,
  );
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
    setUpdate((satellite?.snapshot as unknown as { appUpdate?: AppUpdateStatus })?.appUpdate ?? null);
  }, [satelliteId, satellite?.connectionGeneration]);

  useEffect(() => window.clubhouse.annexClient.onSatelliteEvent((event) => {
    if (event.satelliteId !== satelliteId || event.type !== 'app_update:changed') return;
    const value = event.payload as AppUpdateStatus;
    if (value && typeof value.currentVersion === 'string' && typeof value.state === 'string') {
      setUpdate(value);
      // A check that outlasted the host's wait settles here: its download started, or is ready.
      if (value.state === 'downloading' || value.state === 'ready' || value.state === 'unsupported') {
        setCheck((now) => (now === 'running' ? 'done' : now));
      }
    }
  }), [satelliteId]);

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(label);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || !connected;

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
              setBusy(true);
              setError(null);
              setNotice(null);
              setCheck('running');
              setPending(false);
              void remoteCommandOrPending<AppUpdateStatus>(satelliteId, { type: 'app.update.check' })
                .then((answer) => {
                  if (!('value' in answer)) { setPending(true); return; } // Still running there: its status events say how it ends.
                  setUpdate(answer.value);
                  setCheck('done');
                })
                .catch((e: unknown) => { setCheck('idle'); setError(messageOf(e)); })
                .finally(() => setBusy(false));
            }}
          >
            {check === 'running' ? 'Checking…' : 'Check for update'}
          </Button>
          {update?.state === 'ready' && (
            <Button
              disabled={locked}
              onClick={() => void act('Host created the update request. Its approval still needs a human answer.', async () => {
                const request = await remoteCommand<AppUpdateRequest>(satelliteId, { type: 'app.update.request' });
                setUpdate({ ...update, request });
              })}
            >
              Request update
            </Button>
          )}
        </SettingsField>
        {check === 'running' && (
          <p role="status" className={settingsHelp} data-testid="remote-update-result">Checking {hostName} for updates…</p>
        )}
        {check === 'done' && update && (
          <p role="status" className={settingsHelp} data-testid="remote-update-result">{remoteUpdateResult(update, hostName)}</p>
        )}
        {/* Said next to what was clicked, not only at the top of the page. */}
        {error && <p role="alert" className={settingsError} data-testid="remote-update-error">{error}</p>}
        {notice && <p role="status" className={settingsHelp}>{notice}</p>}

        {update?.request && (
          <SettingsField
            label="Update request"
            help={
              <span role="status">
                {formatUpdateState(update.request.state)}
                {update.request.error ? `. ${update.request.error}` : ''}
              </span>
            }
          >
            {['pending_approval', 'waiting_for_idle', 'failed'].includes(update.request.state) && (
              <Button
                kind="ghost"
                disabled={locked}
                onClick={() => void act('Host confirmed the update request was cancelled.', async () => {
                  const request = await remoteCommand<AppUpdateRequest>(satelliteId, {
                    type: 'app.update.cancel',
                    requestId: update.request!.requestId,
                  });
                  setUpdate({ ...update, request });
                })}
              >
                Cancel update request
              </Button>
            )}
          </SettingsField>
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
