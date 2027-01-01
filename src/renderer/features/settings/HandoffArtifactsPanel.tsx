import { useEffect, useRef, useState } from 'react';
import type { AnnexDevice } from '../../../shared/types';
import { ARTIFACT_ARCHIVE_DISCLOSURE, ARTIFACT_PATH_ONLY_DISCLOSURE, type ArtifactFileSelection, type ArtifactHumanResult, type ArtifactOfferView, type HandoffArtifactManifest } from '../../../shared/handoff-artifacts';
import { SettingsSection, settingsError, settingsInput } from './SettingsLayout';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { PreviewBody } from '../agents/chat/rich/FileChips';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS, type ArtifactPreviewValue } from '../../../shared/received-artifact-previews';

function failure(result: Extract<ArtifactHumanResult<unknown>, { ok: false }>, direction: 'send' | 'receive' = 'send'): string {
  const { code, findingClasses, indeterminate, cleanupFailed } = result.error;
  const unknown = 'The outcome is unknown. Check status; do not send or save again.';
  const message = code === 'secret_blocked' ? `Finding: ${findingClasses.join(', ') || 'secret policy'}. ${direction === 'receive' ? 'This file cannot be saved from this artifact offer.' : 'This file cannot be sent as an artifact.'}`
    : indeterminate || code === 'outcome_unknown' ? unknown
    : code === 'bounds_exceeded' ? 'Choose one regular file no larger than 8 GiB.'
      : code === 'incompatible_peer' ? 'Update Clubhouse on both computers before transferring this file.'
      : code === 'cancelled' ? 'The action was cancelled.'
        : code === 'transport_retired' ? 'The original connection changed. Reopen this page before another action.'
          : 'The file action could not finish. Refresh to check its status before another action.';
  return message + (code === 'secret_blocked' && indeterminate ? ` ${unknown}` : '')
    + (cleanupFailed ? ' Private temporary-file cleanup could not be confirmed.' : '');
}
function Inspection({ manifest, incoming = false }: { manifest: HandoffArtifactManifest; incoming?: boolean }) {
  return <div className={`${textRole.caption} space-y-1`}>
    <p>{manifest.file.size.toLocaleString()} bytes · {incoming ? 'Reported type' : 'Detected type'}: {manifest.inspection.detected}</p>
    {incoming && <p>The source reports this metadata. Bytes, size, hash and secret checks are verified here before saving.</p>}
    <p>{manifest.inspection.coverage === 'path-only' ? ARTIFACT_PATH_ONLY_DISCLOSURE : 'Inspectable text was checked against the default secret rules; this is not a guarantee that the file contains no secrets.'}</p>
    {manifest.inspection.archive && <p>{ARTIFACT_ARCHIVE_DISCLOSURE}</p>}
    <p className="break-all font-mono">SHA256 {manifest.file.sha256}</p>
  </div>;
}

/** Local human file picker/inbox. No agent delegation, extraction, install or automatic retry. */
export function HandoffArtifactsPanel({ devices, enabled }: { devices: AnnexDevice[]; enabled: boolean }) {
  const [selection, setSelection] = useState<ArtifactFileSelection>();
  const [machine, setMachine] = useState('');
  const [offers, setOffers] = useState<ArtifactOfferView[]>([]);
  const [busy, setBusy] = useState(false), [saving, setSaving] = useState<string>();
  const [message, setMessage] = useState('');
  const [previewing, setPreviewing] = useState<string>(), [preview, setPreview] = useState<ArtifactPreviewValue>();
  const previewScope = useRef<string | undefined>(undefined);
  const previewTicket = useRef(0), activePreview = useRef<string | undefined>(undefined);
  const lifetime = useRef(0), selected = useRef<ArtifactFileSelection | undefined>(undefined), mounted = useRef(false);
  // A cosmetic alias/state update does not change the review. Pairing/role/enable changes do.
  const scope = JSON.stringify([enabled, devices.map(peer => [peer.fingerprint, peer.pairedAt, peer.role, peer.kind, peer.sessionOnly])]);
  const peers = devices.filter(peer => peer.role === 'member' && peer.kind === 'desktop' && !peer.sessionOnly);
  const available = typeof window.clubhouse.project.listHandoffArtifactOffers === 'function';
  const cancelReference = (reference: string) => { void window.clubhouse.project.pickHandoffArtifact({ action: 'cancel', reference }).catch(() => {}); };
  useEffect(() => {
    mounted.current = true; const generation = ++lifetime.current;
    setSelection(undefined); setOffers([]); setBusy(false); setSaving(undefined); setMessage(''); setPreview(undefined); setPreviewing(undefined); previewTicket.current++;
    if (available) void window.clubhouse.project.listHandoffArtifactOffers().then(result => {
      if (!mounted.current || lifetime.current !== generation) return;
      if (result.ok === false) setMessage(failure(result)); else setOffers(result.value);
    }).catch(() => { if (mounted.current && lifetime.current === generation) setMessage('File offers are unavailable.'); });
    return () => {
      mounted.current = false; lifetime.current++;
      if (selected.current) cancelReference(selected.current.reference);
      if (activePreview.current) void window.clubhouse.project.saveHandoffArtifact({ action: 'cancel', id: activePreview.current }).catch(() => {});
      activePreview.current = undefined;
      selected.current = undefined;
    };
  }, [scope, available]);
  useEffect(() => {
    if (!selection) return;
    const timer = setTimeout(() => {
      if (selected.current?.reference === selection.reference) { cancelReference(selection.reference); selected.current = undefined; setSelection(undefined); setMessage('The file selection expired. Choose it again.'); }
    }, Math.max(0, selection.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [selection]);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => { setPreview(undefined); setMessage('The received-file preview expired.'); }, Math.max(0, preview.offer.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);
  const current = (generation: number) => mounted.current && lifetime.current === generation;
  const refresh = async (id?: string) => {
    const generation = lifetime.current;
    try { const result = await window.clubhouse.project.listHandoffArtifactOffers(id); if (current(generation)) { if (result.ok === false) setMessage(failure(result)); else setOffers(result.value); } }
    catch { /* telemetry-exempt: private file-offer flow; the outcome is shown as bounded UI text and native errors must not enter telemetry. */ if (current(generation)) setMessage('Status could not be read. No file action was retried.'); }
  };
  const choose = async () => {
    const generation = lifetime.current; setBusy(true); setMessage('');
    try {
      const result = await window.clubhouse.project.pickHandoffArtifact({ action: 'pick' });
      if (!current(generation)) { if (result.ok && result.value.kind === 'selection') cancelReference(result.value.selection.reference); return; }
      if (result.ok === false) setMessage(failure(result));
      else if (result.value.kind === 'selection') { selected.current = result.value.selection; setSelection(result.value.selection); }
    } catch { /* telemetry-exempt: private file-offer flow; the outcome is shown as bounded UI text and native errors must not enter telemetry. */ if (current(generation)) setMessage('The file picker did not finish.'); }
    finally { if (current(generation)) setBusy(false); }
  };
  const send = async () => {
    if (!selection || !peers.some(peer => peer.fingerprint === machine)) return;
    const generation = lifetime.current, reference = selection.reference;
    // Consume the UI draft before the one explicit offer; uncertainty never restores a Send button.
    selected.current = undefined; setSelection(undefined); setBusy(true); setMessage('');
    try { const result = await window.clubhouse.project.pickHandoffArtifact({ action: 'offer', reference, machine }); if (current(generation)) { if (result.ok === false) setMessage(failure(result)); await refresh(); } }
    catch { /* telemetry-exempt: private file-offer flow; the outcome is shown as bounded UI text and native errors must not enter telemetry. */ if (current(generation)) setMessage('The offer outcome is unknown. Check status; do not send again.'); }
    finally { if (current(generation)) setBusy(false); }
  };
  const settle = async (id: string, action: 'save' | 'decline') => {
    setPreview(undefined);
    const generation = lifetime.current; setSaving(id); setMessage('');
    try {
      const result = await window.clubhouse.project.saveHandoffArtifact({ action, id });
      if (current(generation)) {
        if (result.ok === false) setMessage(failure(result, 'receive'));
        else if (result.value.kind === 'saved') setMessage(result.value.cleanupFailed ? 'The file was saved; private temporary-file cleanup could not be confirmed.' : 'The verified file was saved.');
        else if (result.value.kind === 'declined') setMessage(result.value.cleanupFailed ? 'The file offer was declined; private temporary-file cleanup could not be confirmed.' : 'The file offer was declined.');
        await refresh();
      }
    } catch { /* telemetry-exempt: private file-offer flow; the outcome is shown as bounded UI text and native errors must not enter telemetry. */ if (current(generation)) setMessage(action === 'save' ? 'The save outcome is unknown. Check status; do not save again.' : 'Decline could not be confirmed. Refresh to check its status.'); }
    finally { if (current(generation)) setSaving(undefined); }
  };
  const previewFile = async (id: string) => {
    const generation = lifetime.current, ticket = ++previewTicket.current; activePreview.current = id;
    setPreview(undefined); setPreviewing(id); setMessage('');
    try {
      const result = await window.clubhouse.project.previewHandoffArtifact({ id });
      if (!current(generation) || previewTicket.current !== ticket) return;
      if (result.ok === false) setMessage(result.error.cleanupFailed ? 'Preview could not finish; private temporary-file cleanup could not be confirmed.' : 'The received file could not be previewed. Refresh to check its status.');
      else { previewScope.current = scope; setPreview(result.value); }
      await refresh();
    } catch {
      // telemetry-exempt: private preview failures are shown as bounded UI text; bytes, names and native errors must not enter telemetry.
      if (current(generation) && previewTicket.current === ticket) setMessage('The received file could not be previewed.');
    }
    finally { if (current(generation) && activePreview.current === id) { activePreview.current = undefined; setPreviewing(undefined); } }
  };
  const cancel = async (id: string, activeSave: boolean, previewOnly = false) => {
    const generation = lifetime.current;
    if (previewOnly) { previewTicket.current++; setPreview(undefined); }
    try {
      const result = activeSave ? await window.clubhouse.project.saveHandoffArtifact({ action: 'cancel', id }) : await window.clubhouse.project.pickHandoffArtifact({ action: 'cancel', id });
      if (current(generation)) { if (result.ok === false) setMessage(failure(result, activeSave ? 'receive' : 'send')); else setMessage(previewOnly ? 'Preview cancellation requested.' : 'Cancellation requested. A completed save cannot be undone.'); await refresh(); }
    } catch { /* telemetry-exempt: private file-offer flow; the outcome is shown as bounded UI text and native errors must not enter telemetry. */ if (current(generation)) setMessage('Cancellation could not be confirmed. Check status.'); }
  };
  const shownPreview = previewScope.current === scope ? preview : undefined;
  return <SettingsSection title="File offers" actions={<Button kind="quiet" onClick={() => { void refresh(); }} disabled={!available}>Refresh file offers</Button>}>
    <p className={`${textRole.help} py-2`}>Offer one file to a saved computer. A person there chooses a folder and confirms any replacement. Files are never unpacked, opened or installed.</p>
    {!available ? <p>File offers are unavailable in this app version.</p> : <>
      <Button onClick={() => { void choose(); }} disabled={!enabled || busy || !!selection}>Choose a file to offer</Button>
      {selection && <article aria-label="Selected file offer" className="space-y-2 py-3">
        <p className={`${textRole.body} break-all`}>{selection.manifest.file.name}</p><Inspection manifest={selection.manifest} />
        <label>Destination computer <select aria-label="Destination computer" className={settingsInput} value={machine} disabled={busy} onChange={event => setMachine(event.target.value)}>
          <option value="">Choose a computer</option>{peers.map(peer => <option key={peer.fingerprint} value={peer.fingerprint}>{peer.alias} ({peer.fingerprint.slice(0, 11)})</option>)}
        </select></label>
        <Button disabled={busy || !enabled || !peers.some(peer => peer.fingerprint === machine)} onClick={() => { void send(); }}>Send file offer</Button>
        <Button kind="quiet" onClick={() => { cancelReference(selection.reference); selected.current = undefined; setSelection(undefined); }}>Discard selection</Button>
      </article>}
      {offers.map(({ direction, offer }) => <article key={offer.id} aria-label={`${direction === 'sent' ? 'Sent' : 'Received'} file offer: ${offer.manifest.file.name}`} className="space-y-2 border-t border-surface-0 py-3">
        <p className={`${textRole.body} break-all`}>{direction === 'sent' ? 'Sent' : 'Received'}: {offer.manifest.file.name}</p>
        <p className={textRole.compact}>{direction === 'sent' ? `To ${devices.find(peer => peer.fingerprint === offer.to.machine)?.alias ?? offer.to.machine}` : `From ${offer.from.actor === 'agent' ? 'Agent ' : offer.from.actor === 'dispatcher' ? 'Dispatcher ' : ''}${offer.from.name} (${offer.from.machine.slice(0, 11)})`} · {offer.state === 'declined' ? direction === 'sent' ? 'Declined by the receiver' : 'You declined this file offer' : offer.state}</p>
        <Inspection manifest={offer.manifest} incoming={direction === 'received'} />
        {direction === 'received' && ['offered', 'transferring', 'verified'].includes(offer.state) && <>
          {offer.manifest.file.size <= RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes
            ? <Button kind="quiet" disabled={!enabled || !!saving || !!previewing} onClick={() => { void previewFile(offer.id); }}>Preview received file</Button>
            : <p className={textRole.caption}>This file exceeds the 64 MiB preview staging limit. Only its reported type and size are available before Save.</p>}
          <Button disabled={!enabled || !!saving || !!previewing} onClick={() => { void settle(offer.id, 'save'); }}>Choose folder and save</Button><Button kind="quiet" disabled={!!saving || !!previewing} onClick={() => { void settle(offer.id, 'decline'); }}>Decline</Button>
        </>}
        {previewing === offer.id && <Button kind="quiet" onClick={() => { void cancel(offer.id, true, true); }}>Cancel preview</Button>}
        {saving === offer.id && <Button kind="quiet" onClick={() => { void cancel(offer.id, true); }}>Cancel transfer</Button>}
        {direction === 'sent' && !['saved', 'cancelled', 'expired', 'failed', 'declined'].includes(offer.state) && <>
          <Button kind="quiet" onClick={() => { void refresh(offer.id); }}>Check receiver status</Button>
          <Button kind="quiet" onClick={() => { void cancel(offer.id, false); }}>Withdraw file offer</Button>
        </>}
      </article>)}
    </>}
    {message && <p role="status" className={settingsError}>{message}</p>}
    <Modal open={!!shownPreview} onClose={() => setPreview(undefined)} title="Received file preview" width="w-[min(900px,calc(100vw-48px))]" padding="none" testId="received-artifact-preview">
      {shownPreview && <div className="flex flex-col h-[min(640px,calc(100vh-140px))] min-h-0">
        <p className={`p-3 ${textRole.compact} border-b border-surface-0 break-all`}>{shownPreview.offer.manifest.file.name} · Read-only</p>
        {shownPreview.kind === 'unavailable' ? <p role="status" className={`p-3 ${textRole.compact}`}>ZIP entry listing unavailable ({shownPreview.reason}). No entries were extracted.</p> : <>
          {shownPreview.preview.typeMismatch && <p role="status" className={`p-3 ${textRole.compact} text-ctp-warning`}>The reported name or type does not match the detected content.</p>}
          {shownPreview.preview.previewUnavailableReason === 'html_preview_unavailable' && <p role="status" className={`p-3 ${textRole.compact}`}>Rendered HTML preview is unavailable in this version. Source is shown.</p>}
          <PreviewBody preview={shownPreview.preview} target={{ path: shownPreview.offer.manifest.file.name }} showOpenHint={false} />
        </>}
      </div>}
    </Modal>
  </SettingsSection>;
}
