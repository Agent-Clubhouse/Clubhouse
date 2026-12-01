import { useState } from 'react';
import { Button } from '../../components/Button';
import { AnnexPeerStatusSummary, StatusObservationText, StatusVersionText } from './AnnexStatusSection';
import { statusName, type AnnexStatusReadPort } from './annexStatusPresentation';
import { useAnnexStatusRead } from './useAnnexStatusRead';

/** Opening a report only reads the existing authenticated peer endpoint. */
export function AnnexPeerStatusReport({ peerId, name, debug, generation, port }: {
  peerId: string; name: string; debug: boolean; generation: string; port?: AnnexStatusReadPort;
}) {
  const [open, setOpen] = useState(false);
  return <div className="pb-2">
    <Button kind="quiet" onClick={() => setOpen(value => !value)}>{open ? 'Close peer report' : 'Read peer status'}</Button>
    {open && <PeerReport peerId={peerId} name={name} debug={debug} generation={generation} port={port} />}
  </div>;
}

function PeerReport({ peerId, name, debug, generation, port }: {
  peerId: string; name: string; debug: boolean; generation: string; port?: AnnexStatusReadPort;
}) {
  const read = useAnnexStatusRead(port, debug, generation, peerId);
  const snapshot = read.observation?.snapshot;
  return <div className="text-xs text-ctp-subtext0 space-y-1" data-testid="annex-peer-report">
    <p>Reported by {statusName(name)}. This is that computer&apos;s observation, separate from this computer&apos;s device status.</p>
    <Button kind="quiet" disabled={read.pending} onClick={read.refresh}>Refresh peer report</Button>
    <StatusObservationText {...read} remote />
    {read.error && <p>Could not read this peer&apos;s status. It may be offline, unavailable or not support status reports.</p>}
    {snapshot && <>
      <p>Reporting computer: {snapshot.machine.name} · <StatusVersionText version={snapshot.machine.version} /></p>
      {!snapshot.peerStoreLoaded && <p>Its saved peer list is unavailable; an empty list does not mean no devices are paired.</p>}
      <p>Devices observed by {statusName(name)}</p>
      <ul>{snapshot.peers.map(peer => <li key={peer.id}>{peer.name}
        <AnnexPeerStatusSummary peerId={peer.id} observation={read.observation} debug={debug} />
      </li>)}</ul>
      {debug && !snapshot.debugAllowed && <p>This peer has not shared addresses through its debug preference.</p>}
    </>}
  </div>;
}
