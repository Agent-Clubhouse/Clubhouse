/** Dedicated read/prepare protocol, not a grant answer or mutation dispatcher. */
import { DELETE_PATCH_VIEWER_FEATURE } from '../../shared/delete-patch-command';
import { DELETE_PATCH_RESPONSE_BYTES, parseDeletePatchPreview, parseDeletePatchSelection } from '../../shared/delete-patch-wire';
import { DeletePatchReviewError, type HumanPatchReviewCaller } from './delete-patch-reviews';
import type { HostDeletePatchCommands } from './delete-patch-host-commands';
interface Request {
  kind: 'review' | 'status'; epoch: string; commandId?: string; viewerFeatures: readonly string[];
  readBody(limit: number): Promise<Buffer>;
}
type Host = Pick<HostDeletePatchCommands, 'prepare' | 'status'>;
function fail(code: string): never { throw new DeletePatchReviewError(code); }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Separate scope avoids retaining a returned body in the final-publication assertion. */
function publication(current: () => void, expiresAt: number): () => void {
  return () => { current(); if (Date.now() >= expiresAt) fail('delete_patch_review_expired'); current(); };
}
export async function dispatchDeletePatchReadRoute(host: Host, caller: HumanPatchReviewCaller, request: Request) {
  const current = caller.current.bind(caller); current();
  if (request.kind === 'review') {
    if (!request.viewerFeatures.includes(DELETE_PATCH_VIEWER_FEATURE)) fail('delete_patch_viewer_update_required');
    let body: unknown;
    try { body = JSON.parse((await request.readBody(4096)).toString('utf8')); }
    catch { fail('invalid_delete_patch_request'); } // telemetry-exempt: never expose raw body or parse diagnostics.
    current();
    if (!record(body) || Object.keys(body).length !== 3 || body.epoch !== request.epoch || typeof body.commandId !== 'string' || !body.commandId || body.commandId.length > 128) fail('invalid_delete_patch_request');
    let selection;
    try { selection = parseDeletePatchSelection(body.selection); } catch { fail('invalid_delete_patch_request'); } // telemetry-exempt: fixed protocol error.
    const preview = parseDeletePatchPreview(await host.prepare(caller, selection!, body.commandId)); current();
    if (preview.commandId !== body.commandId || preview.epoch !== request.epoch || JSON.stringify(preview.selection) !== JSON.stringify(selection)) fail('delete_patch_review_changed');
    const assertCurrent = publication(current, preview.expiresAt); assertCurrent();
    return { status: 200, body: preview, assertCurrent };
  }
  if (typeof request.commandId !== 'string' || !request.commandId || request.commandId.length > 128) fail('invalid_delete_patch_request');
  const outcome = await host.status(caller, request.commandId); current();
  if (Buffer.byteLength(JSON.stringify(outcome)) > DELETE_PATCH_RESPONSE_BYTES) fail('delete_patch_response_too_large');
  const expiry = Math.min(Infinity, ...outcome.artifacts.filter(item => item.availability === 'available').map(item => item.artifact.expiresAt));
  const assertCurrent = publication(current, expiry); assertCurrent(); return { status: 200, body: outcome, assertCurrent };
}
