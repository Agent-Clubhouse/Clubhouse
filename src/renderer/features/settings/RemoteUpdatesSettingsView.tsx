import { useEffect, useState } from 'react';
import type { AppUpdateRequest, AppUpdateStatus } from '../../../shared/app-update';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { remoteCommand } from '../../services/remote-commands';
import { Button } from '../../components/Button';
import { SettingsField, SettingsPage, SettingsSection, settingsError, settingsHelp } from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';
import { remoteControlReason } from './remoteCapabilityReasons';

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

  useEffect(() => {
    setUpdate((satellite?.snapshot as unknown as { appUpdate?: AppUpdateStatus })?.appUpdate ?? null);
  }, [satelliteId, satellite?.connectionGeneration]);

  useEffect(() => window.clubhouse.annexClient.onSatelliteEvent((event) => {
    if (event.satelliteId !== satelliteId || event.type !== 'app_update:changed') return;
    const value = event.payload as AppUpdateStatus;
    if (value && typeof value.currentVersion === 'string' && typeof value.state === 'string') {
      setUpdate(value);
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
      {error && <p role="alert" className={`${settingsError} mt-3`}>{error}</p>}
      {notice && <p role="status" className={`${settingsHelp} mt-3`}>{notice}</p>}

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
            disabled={locked}
            onClick={() => void act('Host completed the update check.', async () => {
              setUpdate(await remoteCommand<AppUpdateStatus>(satelliteId, { type: 'app.update.check' }));
            })}
          >
            Check for update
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
