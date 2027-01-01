import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { Toggle } from '../../components/Toggle';
import { SettingsField, SettingsSection } from './SettingsLayout';
import { discoveryRoleText, duplexStatus, statusOnOff, statusYesNo, type StatusObservation, type StatusSnapshot, type StatusVersion } from './annexStatusPresentation';

export function StatusVersionText({ version }: { version?: StatusVersion }) {
  return <span>App {version?.app ?? 'unknown'} · Version {version?.version ?? 'unknown'} · Build {version?.build ?? 'unknown'} · Platform {version?.platform ?? 'unknown'} · Protocol {version?.protocol ?? 'unknown'}</span>;
}
export function StatusObservationText({ observation, pending, error, remote }: { observation?: StatusObservation; pending?: boolean; error?: boolean; remote?: boolean }) {
  return <p className={textRole.help} role="status">
    {observation ? `Last read ${new Date(observation.checkedAt).toLocaleTimeString()}. ` : 'No status observation yet. '}
    {pending ? 'Reading status…' : error || observation?.stale ? 'Current status is unconfirmed. Existing values are the last observation.' : remote ? 'Reported by the peer at this read.' : 'Observed by this computer.'}
  </p>;
}
export function AnnexStatusSection({ observation, pending, error, debug, onDebug, onRefresh }: {
  observation?: StatusObservation; pending: boolean; error: boolean; debug: boolean; onDebug(value: boolean): void; onRefresh(): void;
}) {
  const snapshot = observation?.snapshot, settings = snapshot?.settings;
  return <SettingsSection title="Status" actions={<Button kind="quiet" disabled={pending} onClick={onRefresh}>Refresh status</Button>}>
    <div className="border-t border-surface-0 py-3 space-y-2" data-testid="annex-status-section">
      <p className={textRole.label} data-testid="annex-status-summary">
        Server {statusOnOff(settings?.server)} · {discoveryRoleText(snapshot?.discovery?.advertise, 'Advertising')} · {snapshot?.peerStoreLoaded ? snapshot.peers.length : 'Unknown'} paired devices
      </p>
      <StatusObservationText observation={observation} pending={pending} error={error} />
      {snapshot && !snapshot.peerStoreLoaded && (
        <p className={`${textRole.compact} text-ctp-warning`}>Saved peer status has not been loaded. An empty list does not mean no devices are paired.</p>
      )}
      {snapshot?.discovery?.possibleOsBlock && (
        <p className={`${textRole.compact} text-ctp-warning`} data-testid="annex-status-os-block">
          Discovery reported an error that macOS and firewalls report when they block local network traffic. Check System Settings › Privacy & Security › Local Network and your firewall.
        </p>
      )}
      <details className="pt-1" data-testid="annex-status-details">
        <summary className={`${textRole.caption} cursor-pointer hover:text-ctp-text`}>Status details</summary>
        <div className="mt-2 space-y-2">
          <p className={textRole.label}>This computer: {snapshot?.machine.name ?? 'Unknown'}{snapshot?.machine.fingerprint ? ` (${snapshot.machine.fingerprint})` : ''}</p>
          <p className={textRole.caption}><StatusVersionText version={snapshot?.machine.version} /></p>
          <p className={textRole.caption}>Server {statusOnOff(settings?.server)} · Client {statusOnOff(settings?.client)} · Network {statusOnOff(settings?.network)}</p>
          <p className={textRole.caption}>Scope {settings?.scope === 'loopback' ? 'This computer only' : settings?.scope === 'network' ? 'Network' : settings?.scope === 'selected_interface' ? 'Selected interface' : 'Unknown'} · Discovery {statusOnOff(settings?.discovery)} · Process restriction {statusYesNo(settings?.restricted)}</p>
          <p className={textRole.caption} data-testid="annex-status-discovery">{discoveryRoleText(snapshot?.discovery?.advertise, 'Advertising')} · {discoveryRoleText(snapshot?.discovery?.discover, 'Browsing')}</p>
          <p className={textRole.help}>The operating system's Local Network and firewall permissions are not visible to Clubhouse.</p>
          {snapshot && <p className={textRole.caption}>{snapshot.peerStoreLoaded ? snapshot.peers.length : 'Unknown'} paired devices · {snapshot.links.length} observed live links · {snapshot.links.filter(link => link.channel === 'control' && link.duplex).length} links negotiated for duplex</p>}
          <SettingsField label="Show Annex link debug details" help="Link health, negotiated features and allowed addresses. This view does not change network settings or peer debug permissions.">
            <Toggle aria-label="Show Annex link debug details" checked={debug} onChange={onDebug} />
          </SettingsField>
          {debug && <div className={textRole.caption} data-testid="annex-status-debug">
            <p>Offered features: {snapshot?.machine.offeredFeatures.join(', ') || 'Unknown'}</p>
            <p>{snapshot?.debugAllowed ? 'Addresses included in this explicitly shared debug observation.' : 'Addresses unavailable: this computer has not shared them through its debug preference.'}</p>
          </div>}
          <p className={textRole.help}>Unpaired discovered services</p>
          {!snapshot ? <p className={textRole.help}>Unknown — status unavailable.</p> : snapshot.discovered.length
            ? <ul className={textRole.caption}>{snapshot.discovered.map(peer => <li key={peer.id}>{peer.name}</li>)}</ul>
            : <p className={textRole.help}>None observed in this status read.</p>}
        </div>
      </details>
    </div>
  </SettingsSection>;
}

export function AnnexPeerStatusSummary({ peerId, observation, debug }: { peerId: string; observation?: StatusObservation; debug: boolean }) {
  const snapshot = observation?.snapshot, peer = snapshot?.peers.find(value => value.id === peerId);
  const links = snapshot?.links.filter(link => link.peerId === peerId) ?? [];
  const health = snapshot?.health.filter(item => item.peerId === peerId) ?? [];
  return <div className={`${textRole.help} space-y-1`} data-testid="annex-peer-status">
    {peer?.mismatch?.protocol && <p>Protocol mismatch</p>}
    {peer?.mismatch?.version && <p>Different app version</p>}
    {!!peer?.mismatch?.missingFeatures.length && <p>Feature missing: {peer.mismatch.missingFeatures.join(', ')}</p>}
    {health.some(item => (item.reconnectCount ?? 0) > 0 || (item.handshakeTimeouts ?? 0) > 0) && <p>Recent connection instability observed. Open debug details for the retained counts.</p>}
    {debug && snapshot && <AnnexLinkDebug snapshot={snapshot} peerId={peerId} />}
    <details>
      <summary className="cursor-pointer">Diagnostics</summary>
      <p>Last status read: {peer?.online === true ? 'Online' : peer?.online === false ? 'Offline' : 'Unknown'}{observation?.stale ? ' (stale; current state unconfirmed)' : ''}</p>
      <p><StatusVersionText version={peer?.version} /></p>
      <p>Duplex: {snapshot ? duplexStatus(snapshot, peerId) : 'Unknown — status unavailable'}.</p>
      <p>Route type: {[...new Set(links.map(link => link.transport))].join(', ') || 'Unknown'}.</p>
    </details>
  </div>;
}
export function AnnexLinkDebug({ snapshot, peerId }: { snapshot: StatusSnapshot; peerId: string }) {
  const links = snapshot.links.filter(link => link.peerId === peerId), health = snapshot.health.filter(item => item.peerId === peerId);
  return <div className="space-y-1" data-testid="annex-peer-link-debug">
    {links.length === 0 && <p>No live link detail observed.</p>}
    {links.map(link => <div key={link.id}>
      <p>{link.channel === 'control' ? 'Control' : 'Events'} {link.direction === 'in' ? 'inbound' : 'outbound'} · {link.transport} · Connected {link.connectedAt ? new Date(link.connectedAt).toLocaleString() : 'unknown'}</p>
      <p>Control ready: {statusYesNo(link.controlReady)} · Reverse subscription: {statusYesNo(link.reverseSubscriptionActive)}</p>
      <p>Negotiated features: {link.negotiatedFeatures.join(', ') || 'None reported'}</p>
      {snapshot.debugAllowed && link.endpoint && <p data-testid="annex-status-endpoint">Address: {link.endpoint.host}{link.endpoint.port ? `:${link.endpoint.port}` : ''}</p>}
    </div>)}
    {health.length === 0 && <p>Link health unknown — no retained sample.</p>}
    {health.map((item, index) => <p key={index}>{item.channel} {item.direction}: {item.reconnectCount ?? 'unknown'} reconnects · {item.handshakeTimeouts ?? 'unknown'} handshake timeouts · Last error {item.lastError?.code ?? 'unknown'}{item.lastError?.at ? ` (${new Date(item.lastError.at).toLocaleString()})` : ''}{item.windowMs ? ` · ${Math.round(item.windowMs / 60000)}-minute retained window` : ''}{item.sampleLimited ? ' · Limited sample; not all events' : ''}</p>)}
  </div>;
}
