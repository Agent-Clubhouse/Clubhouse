/** One pinned selected-host lifetime. No controller-local deletion or retry path exists. */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { canonical } from '../../shared/canonical';
import { DELETE_PATCH_COMMAND, DELETE_PATCH_VIEWER_FEATURE, deletePatchReviewCanonical, type DeletePatchPreview, type DeletePatchSelection, type DeletePatchOutcome, type DeletePatchArtifactRef } from '../../shared/delete-patch-command';
import { DELETE_PATCH_CAPABILITY, DELETE_PATCH_OUTCOME_PATH, DELETE_PATCH_RESPONSE_BYTES, DELETE_PATCH_REVIEW_PATH, DELETE_PATCH_SUBMIT_PATH, parseDeletePatchPreview, parseDeletePatchSelection, parseDeletePatchOutcome, parseDeletePatchReference } from '../../shared/delete-patch-wire';
import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES, type DeletePatchArtifactChunk } from '../../shared/delete-patch-recovery';
import { APPROVAL_FEATURES_HEADER } from '../../shared/approval-features';
interface Transport {
  current(): boolean;
  request(method: 'GET' | 'POST', path: string, body?: unknown, headers?: Record<string, string>, artifactMaxResponseBytes?: number): Promise<{ status: number; body: Uint8Array }>;
  now?(): number;
  monotonicNow?(): number;
}
const unknown = (): DeletePatchOutcome => ({ state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_unknown' });
export class DeletePatchUpdateSelectedHostError extends Error {
  constructor() {
    super('delete_patch_update_selected_host');
    this.name = 'DeletePatchUpdateSelectedHostError';
  }
}
export class RemoteDeletePatchClient {
  private readonly prepared = new Set<string>();
  private readonly submitted = new Set<string>();
  private readonly reviewTimes = new Map<string, { preview: DeletePatchPreview; remaining: number; previous: number; retired: boolean }>();
  private readonly transport: Transport;
  constructor(transport: Transport) { this.transport = { current: transport.current.bind(transport), request: transport.request.bind(transport), now: transport.now?.bind(transport), monotonicNow: transport.monotonicNow?.bind(transport) }; }
  private current() {
    const value: unknown = this.transport.current();
    if (value !== true) {
      if (value && typeof (value as { then?: unknown }).then === 'function') void Promise.resolve(value).catch(() => {}); // telemetry-exempt: an async port is never a synchronous transport authority.
      throw new Error('delete_patch_original_host_retired');
    }
  }
  private now() { return this.transport.now?.() ?? Date.now(); }
  private monotonicNow() { return this.transport.monotonicNow?.() ?? performance.now(); }
  private reviewIdentity(preview: DeletePatchPreview) {
    return canonical([preview.commandId, preview.epoch, preview.reviewId, preview.expiresAt, preview.selection, preview.deleteReview, preview.outputs]);
  }
  private remaining(preview: DeletePatchPreview) {
    this.current(); const time = this.reviewTimes.get(preview.commandId);
    if (!time || this.reviewIdentity(time.preview) !== this.reviewIdentity(preview)) throw new Error('delete_patch_review_changed_or_expired');
    const now = this.monotonicNow();
    if (time.retired || !Number.isFinite(now) || now < time.previous) { time.retired = true; return 0; }
    time.remaining = Math.max(0, time.remaining - (now - time.previous)); time.previous = now;
    return Math.floor(time.remaining);
  }
  /** Main-private projection of the held ORIGINAL budget; callers cannot replace or renew it. */
  projectReview(preview: DeletePatchPreview): DeletePatchPreview {
    const remainingMs = this.remaining(preview), held = this.reviewTimes.get(preview.commandId)!;
    return { ...structuredClone(held.preview), remainingMs };
  }
  assertReviewCurrent(preview: DeletePatchPreview) {
    if (this.remaining(preview) <= 0) throw new Error('delete_patch_review_changed_or_expired');
  }
  /** Main-only final local Save fence for the same pinned transport lifetime. */
  assertCurrent() { this.current(); }
  private id(raw: string) { if (typeof raw !== 'string' || !raw || raw.length > 128) throw new Error('invalid_delete_patch_intent'); return raw; }
  private async request(method: 'GET' | 'POST', path: string, body?: unknown, artifactMaxResponseBytes?: number) {
    this.current(); const result = await this.transport.request(method, path, body, { [APPROVAL_FEATURES_HEADER]: DELETE_PATCH_VIEWER_FEATURE }, ...artifactMaxResponseBytes === undefined ? [] : [artifactMaxResponseBytes]); this.current();
    if (result.body.byteLength > (artifactMaxResponseBytes ?? DELETE_PATCH_RESPONSE_BYTES)) throw new Error('delete_patch_response_unconfirmed');
    let value: unknown; try { value = JSON.parse(Buffer.from(result.body).toString('utf8')); }
    catch { throw new Error('delete_patch_response_unconfirmed'); } // telemetry-exempt: do not expose arbitrary host body or parse diagnostics.
    return { status: result.status, value };
  }
  /** Executor support is independent of viewer support; call before offering and again before submission. */
  async support(): Promise<{ epoch: string }> {
    const result = await this.request('GET', '/api/v1/mobile/capabilities');
    const value = result.value as { epoch?: unknown; commands?: unknown; deleteSavePatch?: unknown; controlAvailable?: unknown } | null;
    const capability = value?.deleteSavePatch as Record<string, unknown> | null;
    if (result.status !== 200 || !value || typeof value.epoch !== 'string' || !value.epoch || value.epoch.length > 128 || value.controlAvailable !== true
      || !Array.isArray(value.commands) || !value.commands.includes(DELETE_PATCH_COMMAND) || !capability || Object.entries(DELETE_PATCH_CAPABILITY).some(([key, expected]) => capability[key] !== expected)) {
      throw new DeletePatchUpdateSelectedHostError();
    }
    return { epoch: value.epoch };
  }
  async prepare(raw: DeletePatchSelection, commandId: string): Promise<DeletePatchPreview> {
    const selection = parseDeletePatchSelection(raw), id = this.id(commandId);
    this.current(); if (this.prepared.has(id) || this.prepared.size >= 128) throw new Error('delete_patch_new_intent_required'); this.prepared.add(id);
    const { epoch } = await this.support();
    const result = await this.request('POST', DELETE_PATCH_REVIEW_PATH, { selection, commandId: id, epoch });
    if (result.status !== 200) throw new Error('delete_patch_review_unavailable');
    const preview = parseDeletePatchPreview(result.value);
    if (preview.commandId !== id || preview.epoch !== epoch || JSON.stringify(preview.selection) !== JSON.stringify(selection)) throw new Error('delete_patch_review_changed_or_expired');
    if (!Number.isSafeInteger(preview.remainingMs) || preview.remainingMs! <= 0 || preview.remainingMs! > 300_000) throw new Error('delete_patch_review_changed_or_expired');
    const previous = this.monotonicNow(); if (!Number.isFinite(previous)) throw new Error('delete_patch_review_changed_or_expired');
    this.reviewTimes.set(id, { preview: structuredClone(preview), remaining: preview.remainingMs!, previous, retired: false });
    this.assertReviewCurrent(preview); return this.projectReview(preview);
  }
  /** Only this separate human call can POST a mutation. Any reply lost after dispatch remains status-only. */
  async submit(raw: DeletePatchPreview): Promise<DeletePatchOutcome> {
    const preview = parseDeletePatchPreview(raw); this.current();
    const id = this.id(preview.commandId);
    if (this.submitted.has(id) || this.submitted.size >= 128) throw new Error('delete_patch_intent_status_only');
    this.assertReviewCurrent(preview); this.submitted.add(id);
    const { epoch } = await this.support();
    if (epoch !== preview.epoch) throw new Error('delete_patch_review_changed_or_expired');
    this.assertReviewCurrent(preview);
    const reviewedDigest = createHash('sha256').update(deletePatchReviewCanonical(preview)).digest('hex');
    this.current();
    try {
      const result = await this.request('POST', DELETE_PATCH_SUBMIT_PATH, { version: 1, type: DELETE_PATCH_COMMAND, epoch: preview.epoch,
        commandId: id, ...preview.selection, reviewId: preview.reviewId, reviewedDigest });
      const receipt = result.value as { version?: unknown; epoch?: unknown; commandId?: unknown; status?: unknown; result?: unknown; error?: { code?: unknown } } | null;
      // These exact matching host gates execute before any coordinator call. Other rejected/lost replies can follow an effect and stay unknown.
      if (result.status === 409 && receipt?.version === 1 && receipt.epoch === preview.epoch && receipt.commandId === id && receipt.status === 'rejected'
        && ['delete_patch_executor_unavailable', 'delete_patch_viewer_update_required'].includes(receipt.error?.code as string)) return { state: 'refused', artifacts: [], reason: receipt.error!.code as string };
      if (result.status === 202 && receipt?.version === 1 && receipt.epoch === preview.epoch && receipt.commandId === id && receipt.status === 'pending') {
        return { state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_pending' };
      }
      if (result.status !== 200 || !receipt || receipt.version !== 1 || receipt.epoch !== preview.epoch || receipt.commandId !== id || receipt.status !== 'completed') return unknown();
      return parseDeletePatchOutcome(receipt.result, preview);
    } catch { this.current(); return unknown(); } // telemetry-exempt: post-dispatch errors never prove refusal or permit a replay.
  }
  async status(raw: DeletePatchPreview): Promise<DeletePatchOutcome> {
    const preview = parseDeletePatchPreview(raw);
    // No capability/agent lookup and no POST: an expired review or removed target still has its original receipt identity.
    const result = await this.request('GET', `${DELETE_PATCH_OUTCOME_PATH}/${encodeURIComponent(preview.epoch)}/${encodeURIComponent(preview.commandId)}`);
    if ([403, 404, 409, 410].includes(result.status)) return { state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' };
    if (result.status !== 200) throw new Error('delete_patch_status_unavailable');
    return parseDeletePatchOutcome(result.value, preview);
  }
  /** Independent original-owner GET. No capability, agent lookup, review refresh or mutation replay. */
  async readArtifact(raw: DeletePatchArtifactRef, offset: number, length: number): Promise<DeletePatchArtifactChunk> {
    const reference = parseDeletePatchReference(raw);
    const current = () => { this.current(); if (reference.expiresAt <= this.now()) throw new Error('delete_patch_artifact_expired'); };
    current();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= reference.bytes || !Number.isSafeInteger(length) || length < 1 || length > DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES) throw new Error('invalid_delete_patch_read_range');
    const result = await this.request('GET', `/api/v1/delete-patch-artifacts/${encodeURIComponent(reference.id)}?offset=${offset}&length=${length}`, undefined, 4 * Math.ceil(length / 3) + 4096); current();
    if (result.status !== 200 || !result.value || typeof result.value !== 'object' || Array.isArray(result.value)) throw new Error('delete_patch_artifact_unavailable');
    const page = result.value as Partial<DeletePatchArtifactChunk> & { version?: unknown; state?: unknown }, observed = parseDeletePatchReference(page.artifact);
    const bytes = Math.min(length, reference.bytes - offset);
    if (page.version !== 1 || page.state !== 'available' || observed.id !== reference.id || observed.bytes !== reference.bytes || observed.sha256 !== reference.sha256 || observed.expiresAt !== reference.expiresAt
      || page.offset !== offset || page.eof !== (offset + bytes === reference.bytes) || typeof page.data !== 'string' || page.data.length !== 4 * Math.ceil(bytes / 3)) throw new Error('delete_patch_artifact_changed');
    const decoded = Buffer.from(page.data, 'base64');
    try { if (decoded.length !== bytes || decoded.toString('base64') !== page.data) throw new Error('delete_patch_artifact_changed'); }
    finally { decoded.fill(0); }
    current(); return { artifact: observed, data: page.data, offset, eof: page.eof };
  }
}
