import { AnnexUpdateRecovery } from './AnnexUpdateRecovery';
import { useState } from 'react';
import type { AnnexDevice, AnnexDirection } from '../../../shared/types';
import { hasForbiddenAnnexDeviceNameChars } from '../../../shared/annex-device-name';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAnnexStore } from '../../stores/annexStore';
import { getAgentColorHex } from '../../../shared/name-generator';
import { formatAgo } from '../agents/states/format';
import { glyphText, textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { settingsInput } from './SettingsLayout';
import { AnnexPeerStatusSummary } from './AnnexStatusSection';
import { AnnexPeerStatusReport } from './AnnexPeerStatusReport';
import type { StatusObservation } from './annexStatusPresentation';

/**
 * Every paired device, whichever way it's paired (#3067): the one list the
 * Annex Network page shows, with what can be done to each.
 */

/** This machine connects to it: a satellite, or a computer in its network. */
function connectsTo(device: AnnexDevice): boolean {
  return device.role === 'satellite' || (device.role === 'member' && device.kind !== 'phone');
}

/** Pairs again from here: a computer this machine connects to, or an older entry with no role. */
function pairsAgainFromHere(device: AnnexDevice): boolean {
  return connectsTo(device) || (!device.role && device.kind !== 'phone');
}

/** How the device relates to this machine, in a few words. */
function relation(device: AnnexDevice): string {
  if (device.role === 'member') return device.kind === 'phone' ? 'Phone in this network' : 'In this network';
  if (device.role === 'satellite') return 'Paired one-to-one, and this computer controls it';
  if (device.role === 'controller') return 'Paired one-to-one, and it controls this computer';
  return 'Paired with an older version';
}

function stateLabel(device: AnnexDevice, now: number): string {
  if (device.problem?.code === 'incompatible') return 'Incompatible';
  switch (device.state) {
    case 'connected': return 'Connected';
    case 'connecting': {
      const seen = device.lastSeen ? Date.parse(device.lastSeen) : NaN;
      return Number.isNaN(seen) ? 'Connecting…' : `Connecting…, last seen ${formatAgo(seen, now)}`;
    }
    case 'needs-pairing': return 'Needs pairing again';
    case 'removing': return device.confirmation?.stillOn && device.confirmation.waitingOn.length === 0 ? 'Removed here' : 'Removing';
    case 'offline': {
      const seen = device.lastSeen ? Date.parse(device.lastSeen) : NaN;
      return Number.isNaN(seen) ? 'Offline' : `Offline, last seen ${formatAgo(seen, now)}`;
    }
  }
}

/** What to do about a device that isn't connected, when nothing more specific is known. */
function nextStep(device: AnnexDevice, canConnect: boolean): string | null {
  switch (device.state) {
    case 'connecting': return 'Waiting for it to answer.';
    case 'offline': return canConnect && connectsTo(device) ? 'Check that it’s awake with Clubhouse open, then Reconnect.' : 'It reconnects when it’s back.';
    case 'needs-pairing': return 'Pair it again to reconnect.';
    default: return null;
  }
}

function StatusDot({ device }: { device: AnnexDevice }) {
  if (device.problem?.code === 'incompatible') return <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-ctp-error" />;
  const colors: Record<AnnexDevice['state'], string> = {
    connected: 'bg-ctp-success',
    connecting: 'bg-ctp-warning animate-pulse',
    offline: 'bg-surface-2',
    'needs-pairing': 'bg-surface-2',
    removing: 'bg-ctp-warning',
  };
  return <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${colors[device.state]}`} />;
}

/** Where a network join or removal has reached, as one sentence each way (#3061). */
function confirmationText(confirmation: NonNullable<AnnexDevice['confirmation']>): string {
  const list = (names: string[]) => names.join(', ');
  const { confirmedBy, waitingOn, stillOn = [] } = confirmation;
  return [
    confirmedBy.length > 0 ? `Confirmed on ${list(confirmedBy)}.` : stillOn.length === 0 && 'Not confirmed on any other device yet.',
    // A computer takes a removal only from one it paired with itself, so it may keep the device.
    stillOn.length > 0 && `Still on ${list(stillOn)}. Remove it there too.`,
    waitingOn.length > 0 && `Waiting for ${list(waitingOn)}, which ${waitingOn.length === 1 ? 'hears' : 'hear'} when next connected.`,
  ].filter(Boolean).join(' ');
}

/** Each direction with a computer as a sentence (#3608). Only connections that proved who they are count. */
function outboundText(direction: AnnexDirection, now: number): string | null {
  switch (direction.state) {
    case 'up': return direction.via === 'reverse'
      ? 'This computer can reach it through its connection to this computer.'
      : 'This computer can reach it.';
    case 'down': return `This computer can't reach it.${lastReached(direction, now)}`;
    case 'unknown': return 'Checking whether this computer can reach it.';
    case 'off': return "This computer isn't connecting to other computers.";
    default: return null;
  }
}

function inboundText(direction: AnnexDirection, now: number): string | null {
  switch (direction.state) {
    case 'up': return direction.via === 'reverse'
      ? "It can reach this computer through this computer's connection to it."
      : 'It can reach this computer.';
    case 'down': return `It can't reach this computer.${lastReached(direction, now)}`;
    case 'unknown': return 'Checking whether it can reach this computer.';
    case 'off': return "This computer isn't accepting connections.";
    default: return null;
  }
}

function lastReached(direction: AnnexDirection, now: number): string {
  const at = direction.lastUp ? Date.parse(direction.lastUp) : NaN;
  return Number.isNaN(at) ? '' : ` It last connected ${formatAgo(at, now)}.`;
}

/** Sets the host name or address a device is reached at, such as its tailnet name (#3058) or a local forward (#3608). */
function AddressEditor({ device, onDone }: { device: AnnexDevice; onDone: () => void }) {
  const [value, setValue] = useState(device.typedHost ?? device.heldTypedHost ?? '');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const save = async (): Promise<void> => {
    setChecking(true);
    try {
      const result = await window.clubhouse.annexClient.setSatelliteHost(device.fingerprint, value);
      if ('error' in result) setError(result.error);
      else onDone();
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="flex flex-col gap-1 pb-2" data-testid="annex-address-editor">
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          aria-label={`Address for ${device.alias || 'this device'}`}
          value={value}
          onChange={(e) => { setValue(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
          className={`${settingsInput} w-[260px] max-w-full`}
          placeholder="studio.tailnet.ts.net"
        />
        <Button onClick={() => void save()} kind="primary" disabled={checking}>{checking ? 'Checking' : 'Save'}</Button>
        <Button onClick={onDone} kind="ghost">Cancel</Button>
      </div>
      <div className={error ? textRole.error : textRole.help}>
        {error ?? 'Its name or address, such as a tailnet name or a forward like 127.0.0.1:7443. Checked before saving; stays on this computer.'}
      </div>
    </div>
  );
}

/** Renames a network member, everywhere. */
function RenameEditor({ device, onDone }: { device: AnnexDevice; onDone: () => void }) {
  const [value, setValue] = useState(device.alias);
  const [error, setError] = useState<string | null>(null);
  const rename = useAnnexStore((s) => s.renameDevice);
  const save = async (): Promise<void> => {
    const name = value.trim();
    if (!name || name === device.alias) { onDone(); return; }
    if (hasForbiddenAnnexDeviceNameChars(name)) {
      setError("That name has characters that can't be used.");
      return;
    }
    if (await rename(device.fingerprint, name)) onDone();
    else setError("Couldn't rename it. It may have left the network.");
  };
  return (
    <div className="flex flex-col gap-1 pb-2" data-testid="annex-rename-editor">
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="text"
          aria-label={`Name for ${device.alias || 'this device'}`}
          value={value}
          maxLength={200}
          onChange={(e) => { setValue(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
          className={`${settingsInput} w-[260px] max-w-full`}
        />
        <Button onClick={() => void save()} kind="primary">Save</Button>
        <Button onClick={onDone} kind="ghost">Cancel</Button>
      </div>
      {error && <div className={textRole.error}>{error}</div>}
    </div>
  );
}

interface Props {
  devices: AnnexDevice[];
  debug?: boolean;
  statusObservation?: StatusObservation;
  statusGeneration?: string;
  /** Whether this machine connects to other computers now; Reconnect is offered only then. */
  canConnect?: boolean;
  /** Opens the pairing wizard for a device whose pairing can't be used any more. */
  onPairAgain?: (device: AnnexDevice) => void;
}

export function AnnexDeviceList({ devices, canConnect = true, onPairAgain, debug = false, statusObservation, statusGeneration = '' }: Props) {
  const disconnect = useAnnexClientStore((s) => s.disconnect);
  const retry = useAnnexClientStore((s) => s.retry);
  const removeDevice = useAnnexStore((s) => s.removeDevice);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ fingerprint: string; what: 'address' | 'name' } | null>(null);
  const now = Date.now();

  // Connected first, then by name.
  const sorted = [...devices].sort((a, b) => {
    if (a.state === 'connected' && b.state !== 'connected') return -1;
    if (a.state !== 'connected' && b.state === 'connected') return 1;
    return a.alias.localeCompare(b.alias);
  });

  return (
    <div data-testid="annex-device-list">
      {sorted.map((device) => {
        const removing = device.state === 'removing';
        const isEditing = (what: 'address' | 'name') => editing?.fingerprint === device.fingerprint && editing.what === what;
        return (
          <div key={device.fingerprint} className="border-t border-surface-0">
            <div data-testid="annex-device-row" data-state={device.state} data-role={device.role ?? 'none'} className="flex flex-wrap items-center gap-x-3 gap-y-2 min-h-[46px] py-2">
              <div className="flex items-start gap-2.5 flex-1 min-w-[min(100%,300px)]">
                <div
                  className={`w-[18px] h-[18px] rounded flex items-center justify-center ${glyphText.initials.md} leading-none shrink-0`}
                  style={{ backgroundColor: `${getAgentColorHex(device.color)}33`, color: getAgentColorHex(device.color) }}
                  aria-hidden="true"
                >
                  {(device.alias || '?').slice(0, 1).toUpperCase()}
                </div>
                <div className="min-w-0">
                  <div className={`${textRole.label} truncate`}>{device.alias || 'Unnamed device'}</div>
                  <div className={`flex items-center gap-1.5 ${textRole.help} min-w-0`}>
                    <StatusDot device={device} />
                    <span>{stateLabel(device, now)}</span>
                    {debug && (device.address || device.typedHost) && <span className="truncate" data-testid="annex-device-address">at {device.address || device.typedHost}</span>}
                  </div>
                  <div className={textRole.help}>{relation(device)}{device.sessionOnly ? ', this session only' : ''}</div>
                  {device.role === 'member' && device.reach && (
                    <div className={textRole.help} data-testid="annex-device-reach">
                      {[outboundText(device.reach.outbound, now), inboundText(device.reach.inbound, now)].filter(Boolean).join(' ')}
                    </div>
                  )}
                  {device.reach?.notice && (
                    <div className={textRole.control} data-testid="annex-device-reach-notice">
                      {device.reach.notice.message} {device.reach.notice.action}
                    </div>
                  )}
                  {device.heldTypedHost && !device.typedHost && (
                    <div className={textRole.help} data-testid="annex-device-held-address">
                      {debug ? `The address ${device.heldTypedHost} was saved` : 'An address was saved'} before it paired again with a new certificate, so it isn&apos;t used. Save it under Address to check it again.
                    </div>
                  )}
                  {!device.problem && nextStep(device, canConnect) && (
                    <div className={textRole.help} data-testid="annex-device-next-step">{nextStep(device, canConnect)}</div>
                  )}
                  {device.problem && device.state !== 'connected' && (
                    <div className={textRole.help} data-testid="annex-device-problem">
                      {device.problem.message} {device.problem.action}
                    </div>
                  )}
                  {canConnect && connectsTo(device) && device.problem?.code.startsWith('incompatible') && <AnnexUpdateRecovery fingerprint={device.fingerprint} name={device.alias || 'host'} />}
                  {device.confirmation && (
                    <div className={textRole.help} data-testid="annex-device-confirmation">{confirmationText(device.confirmation)}</div>
                  )}
                  <AnnexPeerStatusSummary peerId={device.fingerprint} observation={statusObservation} debug={debug} />
                </div>
              </div>

              {!removing && (
                <div className="flex flex-wrap gap-1.5 max-w-full" data-testid="annex-device-actions">
                  {device.state === 'needs-pairing' && pairsAgainFromHere(device) && onPairAgain && (
                    <Button onClick={() => onPairAgain(device)} kind="ghost">Pair again</Button>
                  )}
                  {device.state === 'offline' && connectsTo(device) && canConnect && (
                    <Button onClick={() => retry(device.fingerprint)} kind="ghost">Reconnect</Button>
                  )}
                  {/* A member may be connected from its side too, so only a satellite's connection is this machine's to end. */}
                  {device.state === 'connected' && device.role === 'satellite' && (
                    <Button onClick={() => disconnect(device.fingerprint)} kind="ghost">Disconnect</Button>
                  )}
                  {device.role === 'member' && !isEditing('name') && (
                    <Button onClick={() => setEditing({ fingerprint: device.fingerprint, what: 'name' })} kind="ghost">Rename</Button>
                  )}
                  {connectsTo(device) && !isEditing('address') && (
                    <Button onClick={() => setEditing({ fingerprint: device.fingerprint, what: 'address' })} kind="ghost">Address</Button>
                  )}
                  {confirmRemove === device.fingerprint ? (
                    <>
                      <Button onClick={() => setConfirmRemove(null)} kind="ghost">Cancel</Button>
                      <Button onClick={() => { void removeDevice(device.fingerprint); setConfirmRemove(null); }} kind="danger">Confirm</Button>
                    </>
                  ) : (
                    <Button onClick={() => setConfirmRemove(device.fingerprint)} kind="danger">Remove</Button>
                  )}
                </div>
              )}
            </div>
            {confirmRemove === device.fingerprint && (
              <div className={`${textRole.help} pb-2`}>
                {device.role === 'member'
                  ? 'It will be removed here and on the computers that paired with this one directly. Remove it on any other computer that still lists it. The removed computer asks before it leaves.'
                  : 'Its pairing with this computer ends, and it will need to pair again.'}
              </div>
            )}
            {isEditing('address') && <AddressEditor device={device} onDone={() => setEditing(null)} />}
            {isEditing('name') && <RenameEditor device={device} onDone={() => setEditing(null)} />}
            {device.kind === 'desktop' && <AnnexPeerStatusReport key={`${device.fingerprint}:${device.pairedAt}:${device.sessionOnly ?? false}`}
              peerId={device.fingerprint} name={device.alias} debug={debug}
              generation={JSON.stringify([statusGeneration, device.pairedAt, device.sessionOnly, device.state])} />}
            {device.kind === 'phone' && <p className={`${textRole.help} pb-2`}>Phone status is observed by this computer. Phones do not serve peer status reports.</p>}
          </div>
        );
      })}
    </div>
  );
}
