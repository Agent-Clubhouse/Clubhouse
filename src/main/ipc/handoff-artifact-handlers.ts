/** File access originates in actual local native dialogs, never an agent ID or renderer path. */
import { BrowserWindow, dialog, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isMachineFingerprint } from '../../shared/agent-address';
import { parseArtifactSaveRequest, isArtifactId, type ArtifactHumanResult, type ArtifactPickValue, type ArtifactSaveValue, type ArtifactOfferView } from '../../shared/handoff-artifacts';
import type { artifactHost } from '../services/handoff-artifact-host';
import { artifactFailure, HandoffArtifactError } from '../services/handoff-artifact-errors';
import type { ArtifactHumanDocument } from '../services/handoff-artifact-selections';
import * as annexIdentity from '../services/annex-identity';
import type { ArtifactPreviewValue } from '../../shared/received-artifact-previews';
import { withHostSender } from './validation';

const invalid = (): never => { throw new HandoffArtifactError('invalid'); };
const record = (raw: unknown, allowed: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !allowed.includes(key))) return invalid();
  return raw as Record<string, unknown>;
};
const reference = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
async function result<T>(run: () => Promise<T>): Promise<ArtifactHumanResult<T>> {
  try { return { ok: true, value: await run() }; }
  catch (error) {
    const failure = artifactFailure(error);
    // telemetry-exempt: the human UI receives only bounded codes/classes, never bytes, paths or opaque handles.
    return { ok: false, error: { code: failure.code, findingClasses: failure.findingClasses, cleanupFailed: failure.cleanupFailed, indeterminate: failure.indeterminate } };
  }
}

export function registerHandoffArtifactHandlers(): void {
  const documents = new WeakMap<Electron.WebContents, { document: ArtifactHumanDocument; window: Electron.BrowserWindow; host: ReturnType<typeof artifactHost>; retire(): void }>();
  const human = async (event: Electron.IpcMainInvokeEvent) => {
    const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
    if (!window || window.isDestroyed() || sender.isDestroyed() || !frame || frame !== sender.mainFrame) throw new HandoffArtifactError('refused');
    const prior = documents.get(sender);
    if (prior) { try { prior.document.current(); return prior; } catch { /* telemetry-exempt: a stale document is retired and a fresh one opened */ prior.retire(); } }
    const identity = annexIdentity.getIdentity()?.fingerprint;
    if (!identity) throw new HandoffArtifactError('refused');
    const controller = new AbortController();
    const document: ArtifactHumanDocument = { current() {
      if (controller.signal.aborted || sender.isDestroyed() || window.isDestroyed() || BrowserWindow.fromWebContents(sender) !== window
        || frame !== sender.mainFrame || annexIdentity.getIdentity()?.fingerprint !== identity) throw new HandoffArtifactError('cancelled');
    } };
    let host: ReturnType<typeof artifactHost> | undefined;
    const retire = () => {
      controller.abort(); if (documents.get(sender)?.document === document) documents.delete(sender);
      sender.off('destroyed', retire); sender.off('did-start-navigation', retire);
      void host?.retire(document).catch(() => {}); // telemetry-exempt: retired private cache remains inaccessible/reserved if cleanup fails
    };
    sender.once('destroyed', retire); sender.on('did-start-navigation', retire);
    try {
      // Install lifetime observation before this await. Registration itself does not load transport/storage.
      host = (await import('../services/handoff-artifact-host')).artifactHost(); document.current();
      const existing = documents.get(sender);
      if (existing) { retire(); existing.document.current(); return existing; }
      const value = { document, window, host, retire }; documents.set(sender, value); return value;
    } catch (error) { retire(); throw error; }
  };
  ipcMain.handle(IPC.PROJECT.PICK_HANDOFF_ARTIFACT, withHostSender((event, raw: unknown) => result<ArtifactPickValue>(async () => {
    const { document, window, host } = await human(event as Electron.IpcMainInvokeEvent), input = record(raw, ['action', 'reference', 'machine', 'id']);
    let value: ArtifactPickValue;
    if (input.action === 'pick' && Object.keys(input).length === 1) {
      const selection = await host.pick(document, async () => {
        document.current(); const chosen = await dialog.showOpenDialog(window, { title: 'Choose one file to offer', properties: ['openFile'] }); document.current();
        if (chosen.canceled || chosen.filePaths.length === 0) return undefined;
        if (chosen.filePaths.length !== 1) return invalid(); return chosen.filePaths[0];
      });
      value = { kind: 'selection', selection };
    } else if (input.action === 'offer' && Object.keys(input).length === 3 && reference(input.reference) && typeof input.machine === 'string' && isMachineFingerprint(input.machine)) {
      value = { kind: 'offer', offer: await host.offer(document, input.reference, input.machine.toLowerCase()) };
    } else if (input.action === 'cancel' && Object.keys(input).length === 2 && (reference(input.reference) || isArtifactId(input.id))) {
      const offer = await host.cancel(document, reference(input.reference) ? { reference: input.reference } : { id: input.id as string });
      value = { kind: 'cancelled', ...(offer && { offer }) };
    } else return invalid();
    try { document.current(); }
    catch { if (value.kind === 'offer' || value.kind === 'cancelled' && value.offer) throw new HandoffArtifactError('outcome_unknown'); throw new HandoffArtifactError('cancelled'); }
    return value;
  }), IPC.PROJECT.PICK_HANDOFF_ARTIFACT));
  ipcMain.handle(IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS, withHostSender((event, refresh?: unknown) => result<ArtifactOfferView[]>(async () => {
    const { document, host } = await human(event as Electron.IpcMainInvokeEvent); if (refresh !== undefined && !isArtifactId(refresh)) return invalid();
    const value = await host.list(document, refresh as string | undefined); document.current(); return value;
  }), IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS));
  ipcMain.handle(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, withHostSender((event, raw: unknown) => result<ArtifactSaveValue>(async () => {
    const { document, window, host } = await human(event as Electron.IpcMainInvokeEvent);
    let input: ReturnType<typeof parseArtifactSaveRequest>;
    try { input = parseArtifactSaveRequest(raw); } catch { /* telemetry-exempt: a malformed request is refused as invalid */ return invalid(); }
    if (input.action === 'cancel') { await host.cancelSave(document, input.id); document.current(); return { kind: 'cancellation-requested' }; }
    if (input.action !== 'save' && input.action !== 'decline') return invalid();
    // One answer per offer (#5167): this takes its Needs you request, or refuses while a device's answer is under way.
    const { claimFileOfferOnThisComputer } = await import('../services/file-offer-requests');
    const ended = claimFileOfferOnThisComputer(input.id);
    try {
      if (input.action === 'decline') {
        const declined = await host.decline(document, input.id); ended({ state: 'declined' });
        try { document.current(); } catch { throw new HandoffArtifactError('outcome_unknown'); }
        return { kind: 'declined', ...declined };
      }
      const { savedAs, ...saved } = await saveOnThisComputer(document, window, host, input.id); ended({ state: 'received', savedAs });
      try { document.current(); } catch { throw new HandoffArtifactError('outcome_unknown'); }
      return { kind: 'saved', ...saved };
    } catch (error) {
      const failure = artifactFailure(error);
      // A refused or cancelled answer settled nothing: Needs you asks again. Anything else is this answer's outcome.
      ended(['cancelled', 'refused', 'busy'].includes(failure.code) ? { state: 'cancelled' } : { state: 'failed', reason: failure.code });
      throw error;
    } finally { ended({ state: 'cancelled' }); }
  }), IPC.PROJECT.SAVE_HANDOFF_ARTIFACT));
  const saveOnThisComputer = (document: ArtifactHumanDocument, window: Electron.BrowserWindow, host: ReturnType<typeof artifactHost>, id: string) =>
    host.save(document, id, {
      chooseFolder: async () => {
        document.current(); const chosen = await dialog.showOpenDialog(window, { title: 'Choose where to save the offered file', properties: ['openDirectory', 'createDirectory'] }); document.current();
        if (chosen.canceled || chosen.filePaths.length === 0) return undefined;
        if (chosen.filePaths.length !== 1) return invalid(); return chosen.filePaths[0];
      },
      confirmOverwrite: async name => {
        document.current(); const answer = await dialog.showMessageBox(window, { type: 'warning', buttons: ['Cancel', 'Replace'], defaultId: 0, cancelId: 0,
          message: `Replace “${name}”?`, detail: 'The existing file will be replaced by the verified offered bytes.', noLink: true }); document.current(); return answer.response === 1;
      },
    });
  ipcMain.handle(IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT, withHostSender((event, raw: unknown) => result<ArtifactPreviewValue>(async () => {
    const { document, host } = await human(event as Electron.IpcMainInvokeEvent), input = record(raw, ['id']);
    if (Object.keys(input).length !== 1 || !isArtifactId(input.id)) return invalid();
    const publication = host.previewPublicationCurrent(input.id, () => document.current());
    const value = await host.preview(document, input.id); publication(); document.current(); return value;
  }), IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT));
}
