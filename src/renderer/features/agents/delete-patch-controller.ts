/** Original-intent controller state. A mounted view's lifetime can never become current again. */
import type { DeletePatchOutcome, DeletePatchPreview, DeletePatchSelection } from '../../../shared/delete-patch-command';
import { captureDeletePatchReviewTime, type DeletePatchReviewTime } from './delete-patch-review-time';
import { parseDeletePatchOutcome, parseDeletePatchPreview } from '../../../shared/delete-patch-wire';
export interface DeletePatchControllerPort {
  prepare(selection: DeletePatchSelection, commandId: string): Promise<DeletePatchPreview>;
  submit(preview: DeletePatchPreview): Promise<DeletePatchOutcome>;
  status(preview: DeletePatchPreview): Promise<DeletePatchOutcome>;
}
export interface DeletePatchControllerRecord {
  preview: DeletePatchPreview; submitted: boolean; reconciled: boolean; outcome?: DeletePatchOutcome;
}
export interface DeletePatchControllerState { records: readonly DeletePatchControllerRecord[]; selected?: string; busy: boolean; notice?: string }
const unknown = (before?: DeletePatchOutcome): DeletePatchOutcome => ({ ...before, state: 'unknown', artifacts: before?.artifacts.map(item => ({ ...item, availability: 'unknown' })) ?? [], reason: 'delete_patch_disposition_unknown' });
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { for (const nested of Object.values(value)) freeze(nested); Object.freeze(value); }
  return value;
}
function observe(original: DeletePatchControllerRecord, next: DeletePatchOutcome): DeletePatchOutcome {
  const refs = original.outcome?.artifacts ?? [];
  if (!refs.length) return next;
  if (!next.artifacts.length && next.state === 'unknown') return { ...next, artifacts: refs.map(item => ({ ...item, availability: 'unknown' })) };
  if (refs.length !== next.artifacts.length || refs.some(item => !next.artifacts.some(value => JSON.stringify(value.target) === JSON.stringify(item.target)
    && value.format === item.format && JSON.stringify(value.artifact) === JSON.stringify(item.artifact)))) throw new Error('delete_patch_original_references_changed');
  return next;
}
/** Integration keeps one bounded session per original host/target identity; attaching a remount retires all old callbacks. */
export class DeletePatchControllerSession {
  private state: DeletePatchControllerState = freeze({ records: [], busy: false });
  private readonly listeners = new Set<() => void>();
  private retire?: () => void;
  private busy?: { token: symbol; view: symbol; id: string; kind: 'review' | 'submit' | 'status' };
  private readonly reviewTimes = new Map<string, DeletePatchReviewTime>();
  reviewTime = (commandId: string) => this.reviewTimes.get(commandId);
  private readonly target: Readonly<{ projectId: string; agentId: string }>;
  constructor(target: Readonly<{ projectId: string; agentId: string }>, private readonly now = () => performance.now(), private readonly id = () => crypto.randomUUID()) { this.target = Object.freeze({ ...target }); }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(change: Partial<DeletePatchControllerState>) { this.state = freeze({ ...this.state, ...change }); for (const listener of this.listeners) listener(); }
  private change(id: string, change: Partial<DeletePatchControllerRecord>) {
    this.publish({ records: this.state.records.map(record => record.preview.commandId === id ? { ...record, ...structuredClone(change) } : record) });
  }
  attach(port: DeletePatchControllerPort, originalCurrent: () => boolean) {
    const original = { prepare: port.prepare.bind(port), submit: port.submit.bind(port), status: port.status.bind(port) };
    this.retire?.(); const view = Symbol('delete-patch-view'); let active = true;
    const detach = () => {
      if (!active) return; active = false;
      if (this.busy?.view === view) {
        const pending = this.busy;
        if (pending.kind === 'submit') {
          const record = this.state.records.find(record => record.preview.commandId === pending.id);
          if (record) this.change(pending.id, { outcome: unknown(record.outcome), reconciled: false });
        }
        this.busy = undefined; this.publish({ busy: false });
      }
      if (this.retire === detach) this.retire = undefined;
    };
    this.retire = detach;
    const current = () => { if (!active || !originalCurrent()) { detach(); throw new Error('delete_patch_original_view_retired'); } };
    const begin = (id: string, kind: 'review' | 'submit' | 'status') => {
      current(); if (this.busy) throw new Error('delete_patch_controller_busy');
      const token = Symbol(id); this.busy = { token, view, id, kind }; this.publish({ busy: true, notice: undefined }); return token;
    };
    const live = (token: symbol, id: string) => {
      if (!active || !originalCurrent()) { detach(); return false; }
      return this.busy?.token === token && this.busy.view === view && this.busy.id === id;
    };
    const finish = (token: symbol, id: string) => { if (live(token, id)) { this.busy = undefined; this.publish({ busy: false }); } };
    const selected = () => { current(); const record = this.state.records.find(record => record.preview.commandId === this.state.selected); if (!record) throw new Error('delete_patch_review_required'); return record; };
    return {
      detach,
      review: async (options: Pick<DeletePatchSelection, 'helpers' | 'force'>) => {
        const chosen = { helpers: options.helpers, force: options.force };
        current(); const before = this.state.records.find(record => record.preview.commandId === this.state.selected);
        if (before?.submitted && before.outcome?.state === 'unknown' && (!before.reconciled || before.outcome.reason === 'delete_patch_disposition_pending')) throw new Error('delete_patch_check_original_outcome_first');
        if (before && !before.submitted && (this.reviewTimes.get(before.preview.commandId)?.remainingMs() ?? 0) > 0) throw new Error('delete_patch_review_already_prepared');
        if (this.state.records.length >= 32) throw new Error('delete_patch_controller_history_full');
        const id = this.id(), token = begin(id, 'review');
        try {
          const preview = parseDeletePatchPreview(await original.prepare({ ...this.target, ...chosen }, id));
          if (!live(token, id)) return;
          if (preview.commandId !== id || preview.selection.projectId !== this.target.projectId || preview.selection.agentId !== this.target.agentId
            || preview.selection.helpers !== chosen.helpers || preview.selection.force !== chosen.force) throw new Error('delete_patch_review_changed');
          const clock = captureDeletePatchReviewTime(preview.remainingMs, this.now);
          if (clock.remainingMs() <= 0) throw new Error('delete_patch_review_expired');
          this.reviewTimes.set(id, clock);
          this.publish({ records: [...this.state.records, { preview, submitted: false, reconciled: false }], selected: id });
        } catch { if (live(token, id)) this.publish({ notice: 'Could not prepare this host review. No deletion was submitted.' }); }
        finally { finish(token, id); }
      },
      submit: async () => {
        const record = selected(), preview = structuredClone(record.preview), id = preview.commandId;
        if (record.submitted) throw new Error('delete_patch_intent_status_only');
        if ((this.reviewTimes.get(id)?.remainingMs() ?? 0) <= 0) throw new Error('delete_patch_review_expired');
        const token = begin(id, 'submit'); this.change(id, { submitted: true, reconciled: false, outcome: unknown() });
        try {
          const outcome = parseDeletePatchOutcome(await original.submit(preview), preview);
          if (live(token, id)) this.change(id, { outcome: observe(record, outcome) });
        } catch { if (live(token, id)) this.change(id, { outcome: unknown(record.outcome), reconciled: false }); }
        finally { finish(token, id); }
      },
      check: async (commandId?: string) => {
        current(); const record = commandId === undefined ? selected() : this.state.records.find(record => record.preview.commandId === commandId);
        if (!record) throw new Error('delete_patch_review_required');
        const preview = structuredClone(record.preview), id = preview.commandId;
        if (!record.submitted) throw new Error('delete_patch_not_submitted');
        const token = begin(id, 'status');
        try {
          const outcome = parseDeletePatchOutcome(await original.status(preview), preview);
          if (live(token, id)) this.change(id, { outcome: observe(record, outcome), reconciled: true });
        } catch { if (live(token, id)) this.change(id, { outcome: unknown(record.outcome), reconciled: false }); }
        finally { finish(token, id); }
      },
    };
  }
}
