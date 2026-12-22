import { useEffect, useState } from 'react';
import { useAnnexStore, subscribeAnnexDevices } from '../../stores/annexStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { Toggle } from '../../components/Toggle';
import { Button } from '../../components/Button';
import { certificateCode } from '../../../shared/annex-certificate-code';
import { AnnexDeviceList } from './AnnexDeviceList';
import { AnnexIdentitySection } from './AnnexIdentitySection';
import { AnnexPairingQr } from './AnnexPairingQr';
import { PairingWizard, type RepairTarget } from './PairingWizard';
import { SettingsPage, SettingsSection, SettingsField, settingsInput, settingsError } from './SettingsLayout';
import type { AnnexSettings } from '../../../shared/types';
import { AnnexStatusSection } from './AnnexStatusSection';
import { useAnnexStatusRead } from './useAnnexStatusRead';
import type { AnnexStatusReadPort } from './annexStatusPresentation';

const diagnosticPort: AnnexStatusReadPort = {
  local: debug => window.clubhouse.annex.readDiagnosticStatus(debug),
  peer: (fingerprint, debug) => window.clubhouse.annex.readPeerDiagnosticStatus(fingerprint, debug),
};
import { RemotePairingRecoveryPanel } from './RemotePairingRecoveryPanel';
import { HandoffArtifactsPanel } from './HandoffArtifactsPanel';

/**
 * Settings > Annex Network (#3067): one page for the whole network, in place
 * of Annex and Annex control. Every device both controls and is controlled.
 */
export function AnnexNetworkSettingsView({ statusPort = diagnosticPort }: { statusPort?: AnnexStatusReadPort } = {}) {
  const settings = useAnnexStore((s) => s.settings);
  const status = useAnnexStore((s) => s.status);
  const devices = useAnnexStore((s) => s.devices);
  const saveSettings = useAnnexStore((s) => s.saveSettings);
  const loadSettings = useAnnexStore((s) => s.loadSettings);
  const loadStatus = useAnnexStore((s) => s.loadStatus);
  const loadDevices = useAnnexStore((s) => s.loadDevices);
  const regeneratePin = useAnnexStore((s) => s.regeneratePin);
  const allowPairingAgain = useAnnexStore((s) => s.allowPairingAgain);
  const purgeServerConfig = useAnnexStore((s) => s.purgeServerConfig);
  const loadSatellites = useAnnexClientStore((s) => s.loadSatellites);
  const scan = useAnnexClientStore((s) => s.scan);
  const [adding, setAdding] = useState(false);
  const [repairTarget, setRepairTarget] = useState<RepairTarget | undefined>(undefined);
  const [linkCopied, setLinkCopied] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetFailed, setResetFailed] = useState(false);
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [debugStatus, setDebugStatus] = useState(false);
  const statusGeneration = JSON.stringify([settings.enableServer, settings.enableClient, settings.networkEnabled,
    devices.map(device => [device.fingerprint, device.pairedAt, device.sessionOnly, device.state])]);
  const diagnosticRead = useAnnexStatusRead(statusPort, debugStatus, statusGeneration);
  // On while either half runs, so an older server-only or client-only setup still shows its tools.
  const on = settings.enableServer || settings.enableClient;
  const reverseInbound = settings.enableServer && settings.enableClient && devices.some((device) =>
    device.role === 'member' && device.kind === 'desktop' && device.state === 'connected'
    && device.reach?.inbound.state === 'up' && device.reach.inbound.via === 'reverse');
  const code = certificateCode(status.tlsCertificateFingerprint);

  useEffect(() => {
    loadSettings();
    loadSatellites();
  }, [loadSettings, loadSatellites]);

  useEffect(() => {
    loadDevices();
    return subscribeAnnexDevices();
  }, [loadDevices]);

  // Status changes reach the store as they happen. Read them on a timer only where that event isn't there.
  useEffect(() => {
    const told = !!window.clubhouse.annex?.onStatusChanged;
    if (told || !settings.enableServer || status.advertising) return;
    const interval = setInterval(loadStatus, 2000);
    return () => clearInterval(interval);
  }, [settings.enableServer, status.advertising, loadStatus]);

  useEffect(() => {
    if (!linkCopied) return;
    const timer = setTimeout(() => setLinkCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [linkCopied]);

  async function copyPairingLink() {
    if (!status.pairingUrl) return;
    try {
      await navigator.clipboard.writeText(status.pairingUrl);
      setLinkCopied(true);
    } catch {
      // telemetry-exempt: the link stays on screen to select and copy by hand.
    }
  }

  // The confirmation stays up until the reset finishes, so a failure never looks like success.
  const confirmAnnexReset = async (): Promise<void> => {
    setResetting(true);
    setResetFailed(false);
    try {
      await purgeServerConfig();
      setConfirmReset(false);
    } catch {
      // telemetry-exempt: shown on the page.
      setResetFailed(true);
    } finally {
      setResetting(false);
    }
  };

  // Built on what main has saved, so a click before the settings load (or after a reset) keeps the names.
  const saveCurrentSettings = async (changes: Partial<AnnexSettings>): Promise<void> => {
    let current: AnnexSettings;
    try {
      current = await window.clubhouse.annex.getSettings();
      if (!current) throw new Error('Annex settings unavailable');
    } catch {
      // telemetry-exempt: shown on the page; never save potentially unloaded defaults.
      setSettingsLoadFailed(true);
      return;
    }
    setSettingsLoadFailed(false);
    await saveSettings({ ...current, ...changes });
  };
  /** On: this machine answers and connects, and new pairings join the network. Off: nothing connects. */
  const setOn = (value: boolean): Promise<void> =>
    saveCurrentSettings({ enableServer: value, enableClient: value, ...(value && { networkEnabled: true }) });
  const pairAgainHere = adding && !!repairTarget;

  return (
    <SettingsPage
      title="Annex Network"
      description="Your computers and phone, joined into one network. Every device in it can control every other."
    >
      <div className="mt-[22px]">
        <SettingsField
          label="Annex Network on this computer"
          help={on
            ? 'Pair a new device with any device in the network and it joins all of them.'
            : 'When it is off, this computer neither answers nor connects to other devices.'}
        >
          <div data-testid="annex-network-toggle" className="flex">
            <Toggle aria-label="Annex Network on this computer" checked={on} onChange={(value) => { void setOn(value); }} />
          </div>
        </SettingsField>
        <SettingsField
          label="Only accept connections from this computer"
          help={reverseInbound
            ? "Listen only on this computer and turn off local discovery. Computers shown as reachable through this computer's connection don't need a forward here. Other computers and your phone still need a forward you set up."
            : 'Listen only on this computer and turn off local discovery. Other computers on your network and your phone can reach this computer only through a forward you set up.'}
        >
          <Toggle aria-label="Only accept connections from this computer" checked={settings.loopbackOnly === true}
            onChange={(value) => { void saveCurrentSettings({ loopbackOnly: value }); }} />
        </SettingsField>
        <SettingsField label="Accept handoffs from other computers"
          help="Allow agents on this Annex Network to offer work here. Handoff permissions and receiver agreement are still required.">
          <Toggle aria-label="Accept handoffs from other computers" checked={settings.acceptHandoffs !== false}
            onChange={(value) => { void saveCurrentSettings({ acceptHandoffs: value }); }} />
        </SettingsField>
        {status.peerStoreProblem && <p className={settingsError} role="alert" data-testid="annex-peer-store-notice">
          {status.peerStoreProblem.message} {status.peerStoreProblem.action}
        </p>}
        {settingsLoadFailed && <p className={settingsError} role="alert">Couldn&apos;t load Annex settings, so nothing was changed. Try again.</p>}
      </div>

      <AnnexStatusSection {...diagnosticRead} debug={debugStatus} onDebug={setDebugStatus} onRefresh={diagnosticRead.refresh} />
      <HandoffArtifactsPanel devices={devices} enabled={on} />

      <SettingsSection
        title="Devices"
        meta={devices.length > 0 ? String(devices.length) : undefined}
        actions={on ? <Button onClick={scan} kind="quiet">Scan</Button> : undefined}
      >
        {devices.length === 0 ? (
          <p className="text-xs text-ctp-overlay1 py-3 border-t border-surface-0">No devices yet. Add one below.</p>
        ) : (
          <AnnexDeviceList
            devices={devices}
            debug={debugStatus}
            statusObservation={diagnosticRead.observation}
            statusPort={statusPort}
            statusGeneration={statusGeneration}
            canConnect={settings.enableClient}
            onPairAgain={settings.enableClient ? (device) => {
              setRepairTarget({ fingerprint: device.fingerprint, alias: device.alias });
              setAdding(true);
            } : undefined}
          />
        )}
        {pairAgainHere && (
          <PairingWizard
            key={repairTarget.fingerprint}
            repairTarget={repairTarget}
            onClose={() => { setAdding(false); setRepairTarget(undefined); }}
          />
        )}
      </SettingsSection>

      {on && (
        <SettingsSection
          title="Add a device"
          actions={(
            <Button onClick={() => { const opening = !adding || !!repairTarget; setRepairTarget(undefined); setAdding(opening); }} kind={adding && !repairTarget ? 'ghost' : 'primary'}>
              {adding && !repairTarget ? 'Cancel' : 'Pair with another computer'}
            </Button>
          )}
        >
          {status.pairingPaused && (
            <SettingsField
              label="Pairing paused"
              testId="annex-pairing-paused"
              help="Too many wrong codes were tried, so no device can pair until you allow it again."
            >
              <Button onClick={allowPairingAgain} kind="primary">Allow pairing again</Button>
            </SettingsField>
          )}
          {adding && !repairTarget && (
            <PairingWizard key="add" onClose={() => setAdding(false)} />
          )}
          <SettingsField
            label="One-time code"
            testId="annex-pairing-code"
            help={(
              <>
                <span className="block text-[13px] font-mono text-ctp-text tracking-widest">{status.pin || '------'}</span>
                Enter it on the new device. It works once and changes every 10 minutes.
              </>
            )}
          >
            <Button onClick={regeneratePin} kind="ghost">New code</Button>
          </SettingsField>
          {status.pairingUrl && (
            <SettingsField
              label="Pairing link"
              testId="annex-pairing-link"
              help={(
                <>
                  <span className="block font-mono text-ctp-text truncate select-all">{status.pairingUrl}</span>
                  Paste it on another computer, or scan the code below with the phone.
                </>
              )}
            >
              <Button onClick={copyPairingLink} kind="ghost">{linkCopied ? 'Copied' : 'Copy'}</Button>
            </SettingsField>
          )}
          {status.tlsCertificateFingerprint && (
            <SettingsField label="Certificate fingerprint" htmlFor="annex-full-certificate-fingerprint"
              help="For pairing without a link, copy this full fingerprint to the other computer along with the one-time code.">
              <input id="annex-full-certificate-fingerprint" readOnly value={status.tlsCertificateFingerprint}
                onFocus={(e) => e.currentTarget.select()}
                className={`${settingsInput} w-full min-w-0 font-mono select-all`} />
            </SettingsField>
          )}
          {status.pairingUrl && <AnnexPairingQr url={status.pairingUrl} hosts={status.pairingHosts ?? []} port={status.port} />}
          <p className="text-xs text-ctp-overlay1 py-2">Finishing a pairing always needs a person at the new device.</p>
        </SettingsSection>
      )}

      {on && (
        <SettingsSection title="This computer">
          <SettingsField label="Device name" help="How this computer appears to other computers and the phone." htmlFor="annex-device-name">
            <input
              id="annex-device-name"
              type="text"
              value={nameDraft ?? (settings.alias || settings.deviceName)}
              onChange={(e) => {
                // One name (#2783): it saves to both stored fields. A cleared field keeps the old network name.
                const name = e.target.value;
                setNameDraft(name);
                saveSettings({ ...settings, alias: name, deviceName: name.trim() ? name : settings.deviceName });
              }}
              className={`${settingsInput} w-[220px]`}
              placeholder="My Mac"
            />
          </SettingsField>
          <SettingsField
            label="Reachable at"
            testId="annex-reachable-hosts"
            help={status.pairingHosts && status.pairingHosts.length > 0
              ? <span className="block font-mono text-ctp-text">{status.pairingHosts.join(', ')}</span>
              : 'Found once Annex Network is listening.'}
          />
          <SettingsField
            label="Annex port"
            testId="annex-listener-port"
            help={(
              <>
                <span className="block font-mono text-ctp-text">{status.port || 'Not listening'}</span>
                {status.listenerPortsMoved?.main
                  ? `Port ${status.listenerPortsMoved.main.preferred} was in use by another program when Annex started, so Annex listens on ${status.listenerPortsMoved.main.bound} instead. A forward from another computer to this one needs port ${status.listenerPortsMoved.main.bound}. The other program was left alone.`
                  : reverseInbound
                    ? 'If you use a forward to this computer, it must reach this port.'
                    : 'A forward from another computer to this one must reach this port.'}
                {status.listenerPortsMoved?.pairing && (
                  <span className="block" data-testid="annex-pairing-port-moved">
                    {status.listenerPortsMoved.main
                      ? `The identity-hint port ${status.listenerPortsMoved.pairing.preferred} was also in use, so it listens on ${status.listenerPortsMoved.pairing.bound}. Pairing and control don't use it.`
                      : `The identity-hint port ${status.listenerPortsMoved.pairing.preferred} was in use by another program when Annex started, so it listens on ${status.listenerPortsMoved.pairing.bound}. Pairing and control don't use it.`}
                  </span>
                )}
              </>
            )}
          />
          <SettingsField
            label="Also reachable at"
            htmlFor="annex-reachable-as"
            help="A name other devices can reach this one by, such as its tailnet name. It's added to the pairing link."
          >
            <input
              id="annex-reachable-as"
              type="text"
              value={settings.reachableAs ?? ''}
              onChange={(e) => saveSettings({ ...settings, reachableAs: e.target.value })}
              className={`${settingsInput} w-[220px]`}
              placeholder="studio.tailnet.ts.net"
            />
          </SettingsField>
          {code && (
            <SettingsField
              label="Certificate code"
              testId="annex-certificate-code"
              help={(
                <>
                  <span className="block text-[13px] font-mono text-ctp-text tracking-widest select-all">{code}</span>
                  A device pairing with this one should show this same code.
                </>
              )}
            />
          )}
          <AnnexIdentitySection settings={settings} status={status} onSave={saveSettings} />
        </SettingsSection>
      )}

      <RemotePairingRecoveryPanel />

      <SettingsSection title="Reset">
        <SettingsField
          label="Reset Annex Network"
          help="Stop Annex and delete this computer's identity, certificate and every pairing. Remove this computer on your other devices too, then pair again."
        >
          {confirmReset ? (
            <>
              <Button onClick={() => { setConfirmReset(false); setResetFailed(false); }} disabled={resetting} kind="ghost">Cancel</Button>
              <Button onClick={() => { void confirmAnnexReset(); }} disabled={resetting} kind="danger">Confirm reset</Button>
            </>
          ) : (
            <Button onClick={() => setConfirmReset(true)} kind="danger">Reset</Button>
          )}
        </SettingsField>
        {resetFailed && <p className={settingsError} role="alert">Reset didn&apos;t finish. Try again.</p>}
      </SettingsSection>
    </SettingsPage>
  );
}
