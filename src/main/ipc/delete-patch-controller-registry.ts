/** Main-private bounded original-window intents. No renderer preview/owner/path can replace held authority. */
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { DeletePatchArtifactRef, DeletePatchOutcome, DeletePatchSelection } from '../../shared/delete-patch-command';
import { parseDeletePatchPreview, parseDeletePatchSelection } from '../../shared/delete-patch-wire';
import { canonical } from '../../shared/canonical';
import { captureDeletePatchControllerWindow } from './delete-patch-controller-window';
import { prepareDeletePatchWindowController } from './delete-patch-window-controller';

export const DELETE_PATCH_CONTROLLER_LIMITS = Object.freeze({ perWindow: 32, total: 128, lifetimeMs: 24 * 60 * 60_000 });
type Held = Awaited<ReturnType<typeof prepareDeletePatchWindowController>>;
type Human = ReturnType<typeof captureDeletePatchControllerWindow>;
interface Entry { deadline: number; controller?: Held; submitted: boolean }
interface Scope { human: Human; rows: Map<string, Entry>; retire(): void }
interface Ports {
  prepare: typeof prepareDeletePatchWindowController;
  capture: typeof captureDeletePatchControllerWindow;
  now(): number;
}
const refused = (): never => { throw new Error('delete_patch_controller_unavailable'); };
const unknown = (): DeletePatchOutcome => ({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
export class DeletePatchControllerRegistry {
  private readonly scopes = new Map<WebContents, Scope>();
  private readonly publications = new WeakMap<object, { scope: Scope; row: Entry; prepared?: true }>();
  private readonly ports: Ports;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(ports: Partial<Ports> = {}) {
    this.ports = { prepare: ports.prepare?.bind(ports) ?? prepareDeletePatchWindowController,
      capture: ports.capture?.bind(ports) ?? captureDeletePatchControllerWindow, now: ports.now?.bind(ports) ?? (() => performance.now()) };
  }
  private count() { let count = 0; for (const scope of this.scopes.values()) count += scope.rows.size; return count; }
  private sweep() {
    const now = this.ports.now();
    for (const scope of this.scopes.values()) {
      try { scope.human.current(); } catch { scope.retire(); continue; } // telemetry-exempt: retirement releases private leases, never discloses their contents.
      for (const [key, row] of scope.rows) if (now >= row.deadline) { row.controller?.dispose(); scope.rows.delete(key); }
      if (!scope.rows.size) scope.retire();
    }
  }
  private schedule() {
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
    let next = Infinity; for (const scope of this.scopes.values()) for (const row of scope.rows.values()) next = Math.min(next, row.deadline);
    if (Number.isFinite(next)) { this.timer = setTimeout(() => { this.timer = undefined; this.sweep(); this.schedule(); }, Math.max(1, Math.min(60_000, next - this.ports.now()))); this.timer.unref?.(); }
  }
  private scope(event: IpcMainInvokeEvent): Scope {
    if (event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) refused();
    let scope = this.scopes.get(event.sender);
    if (scope) {
      // A new document does not inherit the old document's receipts or callbacks.
      if (scope.human.frame !== event.senderFrame) { scope.retire(); scope = undefined; }
      else { try { scope.human.current(); } catch { scope.retire(); refused(); } }
    }
    if (!scope) {
      const human = this.ports.capture(event), rows = new Map<string, Entry>();
      const retire = () => {
        if (this.scopes.get(event.sender) !== original) return;
        this.scopes.delete(event.sender); for (const row of rows.values()) row.controller?.dispose(); rows.clear(); human.release();
        event.sender.off('destroyed', retire); event.sender.off('render-process-gone', retire); event.sender.off('did-start-navigation', navigate);
      };
      const navigate = (_event: unknown, _url: string, _inPlace: boolean, main: boolean) => { if (main) retire(); };
      const original: Scope = { human, rows, retire }; scope = original; this.scopes.set(event.sender, original);
      event.sender.once('destroyed', retire); event.sender.once('render-process-gone', retire); event.sender.on('did-start-navigation', navigate);
    }
    return scope;
  }
  private key(host: string, id: string): string {
    if (typeof host !== 'string' || !host || host.length > 256 || typeof id !== 'string' || !id || id.length > 128) refused(); return JSON.stringify([host.toLowerCase(), id]);
  }
  private current(event: IpcMainInvokeEvent, scope: Scope, row: Entry) {
    scope.human.current();
    if (this.scopes.get(event.sender) !== scope || scope.human.frame !== event.senderFrame || this.ports.now() >= row.deadline || ![...scope.rows.values()].includes(row)) refused();
    row.controller?.assertCurrent();
  }
  private held(event: IpcMainInvokeEvent, host: string, id: string) {
    this.sweep(); const key = this.key(host, id), scope = this.scope(event), row = scope.rows.get(key);
    if (!row?.controller) { if (!scope.rows.size) scope.retire(); refused(); } this.current(event, scope, row); return { scope, row, controller: row.controller! };
  }
  async prepare(event: IpcMainInvokeEvent, host: string, selection: DeletePatchSelection, id: string) {
    this.sweep(); const key = this.key(host, id), chosen = parseDeletePatchSelection(selection), scope = this.scope(event);
    if (scope.rows.has(key) || scope.rows.size >= DELETE_PATCH_CONTROLLER_LIMITS.perWindow || this.count() >= DELETE_PATCH_CONTROLLER_LIMITS.total) {
      if (!scope.rows.size) scope.retire(); refused();
    }
    const row: Entry = { deadline: this.ports.now() + DELETE_PATCH_CONTROLLER_LIMITS.lifetimeMs, submitted: false };
    scope.rows.set(key, row); this.schedule(); // Includes in-flight/failed preparations; a failure never implicitly reuses this intent ID.
    let controller: Held | undefined;
    try {
      controller = await this.ports.prepare(event, host, chosen, id, scope.human); this.current(event, scope, row); controller.assertCurrent();
      const preview = parseDeletePatchPreview(controller.preview);
      if (preview.commandId !== id || canonical(preview.selection) !== canonical(chosen) || !Number.isSafeInteger(preview.remainingMs) || preview.remainingMs! <= 0) refused();
      row.controller = controller; this.publications.set(preview, { scope, row, prepared: true }); return preview;
    } catch { controller?.dispose(); refused(); } // telemetry-exempt: retain only the consumed intent ID, never native or transport diagnostics.
  }
  async submit(event: IpcMainInvokeEvent, host: string, id: string) {
    const { scope, row, controller } = this.held(event, host, id); if (row.submitted) refused(); row.submitted = true;
    const result = await controller.submit(); this.current(event, scope, row); this.publications.set(result, { scope, row }); return result;
  }
  async status(event: IpcMainInvokeEvent, host: string, id: string): Promise<DeletePatchOutcome> {
    // No absent/expired lease can recreate a controller or issue a mutation. The explicit GET becomes unknown.
    this.sweep(); const key = this.key(host, id), scope = this.scope(event), row = scope.rows.get(key);
    if (!row?.controller) { if (!scope.rows.size) scope.retire(); return unknown(); }
    this.current(event, scope, row); const result = await row.controller.status(); this.current(event, scope, row); this.publications.set(result, { scope, row }); return result;
  }
  async read(event: IpcMainInvokeEvent, host: string, id: string, reference: DeletePatchArtifactRef, offset: number, length: number) {
    const { scope, row, controller } = this.held(event, host, id), original = controller.reference(reference);
    const result = await controller.read(original, offset, length); this.current(event, scope, row);
    if (Date.now() >= original.artifact.expiresAt) refused(); this.publications.set(result, { scope, row }); return result;
  }
  async save(event: IpcMainInvokeEvent, host: string, id: string, reference: DeletePatchArtifactRef) {
    const { scope, row, controller } = this.held(event, host, id), original = controller.reference(reference);
    // The native Save service owns its dispatched/unknown outcome. Never reinterpret an already dispatched write as refusal.
    const result = await controller.save(original);
    try { this.current(event, scope, row); return result; }
    catch { return { state: result.state === 'saved' || result.state === 'unknown' ? 'unknown' as const : 'failed' as const, reason: 'delete_patch_original_window_retired' }; } // telemetry-exempt: no private result crosses a retired window/receipt lease.
  }
  /** Last await is in the IPC handler. Its exact returned object carries only a main-private weak publication witness. */
  assertPublication(event: IpcMainInvokeEvent, body: object) {
    const original = this.publications.get(body);
    if (!original) {
      // An absent receipt is a public unknown, never a private body or a reconstructed intent.
      if (Object.keys(body).sort().join(',') !== 'artifacts,reason,state' || (body as DeletePatchOutcome).state !== 'unknown'
        || (body as DeletePatchOutcome).reason !== 'delete_patch_review_unknown_or_expired' || (body as DeletePatchOutcome).artifacts.length) refused();
      const human = this.ports.capture(event); try { human.current(); } finally { human.release(); } return;
    }
    this.current(event, original.scope, original.row);
    if (original.prepared) {
      original.row.controller!.assertPrepared();
      const held = original.row.controller!.preview, preview = body as import('../../shared/delete-patch-command').DeletePatchPreview;
      // Never increase an already-projected response budget at final publication.
      preview.remainingMs = Math.min(preview.remainingMs ?? 0, held.remainingMs ?? 0);
      if (!Number.isSafeInteger(preview.remainingMs) || preview.remainingMs <= 0) refused();
    } else original.row.controller!.assertPublication(body);
  }
  dispose() { if (this.timer) clearTimeout(this.timer); this.timer = undefined; for (const scope of this.scopes.values()) scope.retire(); }
}
