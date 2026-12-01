/** Dedicated human receipt→host coordinator adapter. Neither grant/answer routing nor a generic desktop command. */
import type { DeletePatchOutcome, DeletePatchReceiptCommand } from '../../shared/delete-patch-command';
import { DELETE_PATCH_VIEWER_FEATURE } from '../../shared/delete-patch-command';
import { DELETE_PATCH_RESPONSE_BYTES } from '../../shared/delete-patch-wire';
import { DeletePatchReviewError, type HumanPatchReviewCaller } from './delete-patch-reviews';
import type { HostDeletePatchCommands } from './delete-patch-host-commands';

/** Held until the single combined MBP security review and integrated proof. No settings/renderer switch can enable this. */
export const DELETE_PATCH_EXECUTOR_RELEASED: boolean = false;
export function deletePatchExecutorEnabled(): boolean { return DELETE_PATCH_EXECUTOR_RELEASED; }
export class DeletePatchReceiptError extends Error {
  constructor(readonly code: 'delete_patch_executor_unavailable' | 'delete_patch_authorization_revoked' | 'delete_patch_viewer_update_required', readonly status = 409) { super(code); }
}
interface Ports {
  host: Pick<HostDeletePatchCommands, 'submit' | 'status'>;
  epoch(): string;
  /** Main-owned release gate only; never a DTO flag. Required so an inert fixture may prove the actual adapter. */
  enabled(): boolean;
}
export class DeletePatchReceiptDispatcher {
  private readonly host: Ports['host']; private readonly epoch: Ports['epoch']; private readonly enabled: Ports['enabled'];
  constructor(ports: Ports) { this.host = { submit: ports.host.submit.bind(ports.host), status: ports.host.status.bind(ports.host) }; this.epoch = ports.epoch.bind(ports); this.enabled = ports.enabled.bind(ports); }
  async submit(caller: HumanPatchReviewCaller, command: DeletePatchReceiptCommand, features: readonly string[], assertAuthorized: () => void): Promise<DeletePatchOutcome> {
    const selected = structuredClone(command), owner = Object.freeze({ ...caller.owner }), callerCurrent = caller.current.bind(caller), authorized = assertAuthorized;
    const current = () => {
      try {
        for (const check of [callerCurrent, authorized]) {
          const value: unknown = check();
          if (value && typeof (value as { then?: unknown }).then === 'function') { void Promise.resolve(value).catch(() => {}); throw new Error('async_authority'); }
          if (value === false) throw new Error('refused_authority');
        }
        if (this.epoch() !== selected.epoch || !owner.host || !owner.requester || !owner.pairing) throw new Error('retired');
      } catch { throw new DeletePatchReceiptError('delete_patch_authorization_revoked', 403); } // telemetry-exempt: no private authority failure is projected into a receipt.
    };
    current(); if (this.enabled() !== true) throw new DeletePatchReceiptError('delete_patch_executor_unavailable');
    if (!features.includes(DELETE_PATCH_VIEWER_FEATURE)) throw new DeletePatchReceiptError('delete_patch_viewer_update_required');
    const original = { owner, current };
    const bounded = (result: DeletePatchOutcome) => { current(); if (Buffer.byteLength(JSON.stringify(result)) > DELETE_PATCH_RESPONSE_BYTES) return { state: 'unknown' as const, artifacts: [], reason: 'delete_patch_disposition_unknown' }; return structuredClone(result); };
    try {
      const result = await this.host.submit(original, selected.commandId, { projectId: selected.projectId, agentId: selected.agentId, helpers: selected.helpers, force: selected.force,
        reviewId: selected.reviewId, reviewedDigest: selected.reviewedDigest }); current(); return bounded(result);
    } catch (error) {
      current(); // Lost/retired authority cannot receive original private artifacts or an invented pre-effect refusal.
      try {
        const result = await this.host.status(original, selected.commandId); current();
        if (result.state === 'unknown' && ['delete_patch_not_submitted', 'delete_patch_review_unknown_or_expired'].includes(result.reason ?? '') && error instanceof DeletePatchReviewError
          && ['delete_patch_review_mismatch', 'delete_patch_review_unknown'].includes(error.code)) return { state: 'refused', artifacts: [], reason: 'delete_patch_review_mismatch' };
        return bounded(result); // Read-only reconciliation, never a second submit/retain/complete.
      } catch { current(); return { state: 'unknown', artifacts: [], reason: 'delete_patch_disposition_unknown' }; } // telemetry-exempt: do not expose a raw native error or infer an effect from a rejected reply.
    }
  }
}
