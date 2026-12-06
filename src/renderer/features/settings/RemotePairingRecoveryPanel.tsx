import { useEffect, useRef, useState } from 'react';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import type { PairingRecoveryAction, PairingRecoveryCode } from '../../../shared/annex-pairing-recovery';
import { PAIRING_RECOVERY_UNDELIVERED } from '../../../shared/annex-pairing-recovery';
import { AnnexPairingQr } from './AnnexPairingQr';
import { SettingsField, SettingsSection, settingsHelp, settingsInput } from './SettingsLayout';

export function RemotePairingRecoveryPanel() {
  const peers = useAnnexClientStore(state => state.satellites);
  const [host, select] = useState('');
  const lifetime = useRemoteHumanLifetime(host), peer = peers.find(value => value.fingerprint === host);
  return <SettingsSection title="Help another device pair">
    <p className={`${settingsHelp} mb-2`}>If your phone lost its pairing, use a computer that is still paired to show a new code from the host. The phone must still verify and complete secure pairing. If no paired device is available, use the host’s screen.</p>
    <SettingsField label="Computer to pair with" htmlFor="pairing-recovery-computer">
      <select id="pairing-recovery-computer" aria-label="Pairing recovery computer" className={settingsInput} value={host} onChange={event => select(event.target.value)}>
        <option value="">Choose a computer</option>
        {peers.map(value => <option key={value.fingerprint} value={value.fingerprint}>{value.alias} ({value.fingerprint.slice(-8)})</option>)}
      </select>
    </SettingsField>
    {peer?.state === 'connected' && !peer.needsPairing
      ? <Recovery key={host + lifetime} host={host} name={peer.alias} />
      : host && <p className={settingsHelp}>Reconnect an already paired device to this host before requesting a code.</p>}
  </SettingsSection>;
}

export function Recovery({ host, name }: { host: string; name: string }) {
  const [code, setCode] = useState<PairingRecoveryCode | null>(null), [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false), [uncertain, setUncertain] = useState(false), [message, setMessage] = useState('');
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => { setCode(null); setMessage('The code expired. Request another only when you are ready to pair.'); }, Math.max(0, code.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [code]);
  const request = async (action: PairingRecoveryAction) => {
    if (busy || uncertain) return;
    setBusy(true); setCode(null); setMessage('');
    try {
      const result = await window.clubhouse.annexClient.recoverPairing(host, { version: 1, action });
      if (!active.current) return;
      if (result.outcome === 'ready' && result.code.expiresAt > Date.now()) { setCode(result.code); setPaused(false); }
      else if (result.outcome === 'refused') {
        setPaused(result.reason === 'paused');
        setMessage(result.reason === 'paused' ? 'Pairing is paused on this host after wrong codes. Allow pairing only when you want to admit a device.' : 'The host could not provide a pairing code. Check its connection and saved pairing state.');
      } else { setUncertain(true); setMessage(PAIRING_RECOVERY_UNDELIVERED); }
    } catch {
      // telemetry-exempt: do not display remote bodies or secret-bearing errors.
      if (active.current) { setUncertain(true); setMessage(PAIRING_RECOVERY_UNDELIVERED); }
    } finally { if (active.current) setBusy(false); }
  };
  return <div>
    <p>New devices will pair with {name}. Only share this short-lived code with the person whose device you want to admit.</p>
    <button type="button" disabled={busy || uncertain || paused} onClick={() => void request('show-code')}>Show a new pairing code</button>
    {paused && <button type="button" disabled={busy || uncertain} onClick={() => void request('allow-pairing')}>Allow pairing and show a new code</button>}
    {message && <p role="status">{message}</p>}
    {code && code.expiresAt > Date.now() && <AnnexPairingQr url={code.pairingUrl} hosts={code.pairingHosts} port={code.port} />}
  </div>;
}
