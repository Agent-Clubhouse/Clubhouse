/** Bounded dedicated controller protocol; parsing never admits an execution or advertises support. */
import { deletePatchReviewCanonical, DELETE_PATCH_COMMAND, DELETE_PATCH_EXECUTOR_FEATURE, type DeletePatchPreview, type DeletePatchSelection, type DeletePatchOutcome, type DeletePatchArtifactRef } from './delete-patch-command';
export const DELETE_PATCH_REVIEW_PATH = '/api/v1/delete-with-patch/reviews';
export const DELETE_PATCH_OUTCOME_PATH = '/api/v1/delete-with-patch/operations';
export const DELETE_PATCH_SUBMIT_PATH = '/api/v1/delete-with-patch/commands?receiptVersion=1';
export const DELETE_PATCH_RESPONSE_BYTES = 512 * 1024;
export const DELETE_PATCH_COMMAND_MAX_BYTES = 4096;
export const DELETE_PATCH_CAPABILITY = { version: 1, feature: DELETE_PATCH_EXECUTOR_FEATURE, reviewPath: DELETE_PATCH_REVIEW_PATH, outcomePath: DELETE_PATCH_OUTCOME_PATH, submitPath: DELETE_PATCH_SUBMIT_PATH, command: DELETE_PATCH_COMMAND } as const;
const object = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === 'object' && !Array.isArray(raw);
const text = (raw: unknown, max = 256): raw is string => typeof raw === 'string' && raw.length > 0 && raw.length <= max;
function fail(): never { throw new Error('delete_patch_response_unconfirmed'); }
const sha = (raw: unknown) => typeof raw === 'string' && /^[a-f0-9]{64}$/.test(raw);
const bytes = (raw: unknown, max = 64 * 1024 ** 2): raw is number => Number.isSafeInteger(raw) && (raw as number) > 0 && (raw as number) <= max;
const bounded = (raw: unknown) => { if (new TextEncoder().encode(JSON.stringify(raw) ?? '').length > DELETE_PATCH_RESPONSE_BYTES) fail(); };
export function parseDeletePatchSelection(raw: unknown): DeletePatchSelection {
  if (!object(raw) || Object.keys(raw).length !== 4 || !text(raw.projectId) || !text(raw.agentId) || !['keep', 'dispose'].includes(raw.helpers as string) || typeof raw.force !== 'boolean') fail();
  return { projectId: raw.projectId as string, agentId: raw.agentId as string, helpers: raw.helpers as 'keep' | 'dispose', force: raw.force as boolean };
}
export function parseDeletePatchReference(raw: unknown): DeletePatchArtifactRef {
  if (!object(raw) || Object.keys(raw).length !== 4 || !text(raw.id) || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(raw.id)
    || !bytes(raw.bytes) || !sha(raw.sha256) || !Number.isSafeInteger(raw.expiresAt) || (raw.expiresAt as number) <= 0 || (raw.expiresAt as number) > 8.64e15) fail();
  return { id: raw.id as string, bytes: raw.bytes as number, sha256: raw.sha256 as string, expiresAt: raw.expiresAt as number };
}
function reviewTarget(raw: unknown): boolean {
  if (!object(raw) || !text(raw.project, 4096) || !text(raw.agentId) || !text(raw.name, 1024)
    || raw.worktreePath !== undefined && !text(raw.worktreePath, 4096) || raw.branch !== undefined && !text(raw.branch, 1024)) return false;
  if (raw.work === undefined) return raw.worktreePath === undefined;
  const work = raw.work;
  return object(work) && work.isValid === true && !work.checkError && !work.worktreeMissing && typeof work.branch === 'string' && work.branch.length <= 1024
    && Array.isArray(work.uncommittedFiles) && work.uncommittedFiles.length <= 2000 && work.uncommittedFiles.every(file => object(file) && text(file.path, 4096) && text(file.status, 8) && typeof file.staged === 'boolean')
    && Array.isArray(work.unpushedCommits) && work.unpushedCommits.length <= 128 && work.unpushedCommits.every(commit => object(commit) && text(commit.hash, 64)
      && text(commit.shortHash, 64) && typeof commit.subject === 'string' && commit.subject.length <= 4096 && typeof commit.author === 'string' && commit.author.length <= 1024 && text(commit.date, 256));
}
export function parseDeletePatchPreview(raw: unknown): DeletePatchPreview {
  bounded(raw);
  if (!object(raw) || raw.version !== 1 || !text(raw.commandId, 128) || !text(raw.epoch, 128) || !text(raw.reviewId, 128)
    || raw.remainingMs !== undefined && (!Number.isSafeInteger(raw.remainingMs) || (raw.remainingMs as number) < 0 || (raw.remainingMs as number) > 300_000)
    || typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt) || raw.expiresAt <= 0 || raw.expiresAt > 8.64e15 || !object(raw.deleteReview) || !Array.isArray(raw.deleteReview.items) || raw.deleteReview.items.length !== 1
    || !Array.isArray(raw.outputs) || !raw.outputs.length || raw.outputs.length > 8) fail();
  const selection = parseDeletePatchSelection(raw.selection), item = raw.deleteReview.items[0];
  if (!object(item) || !text(item.requestedProject, 1024) || !text(item.requestedAgent, 1024) || !reviewTarget(item.target)
    || !Array.isArray(item.helperTargets) || item.helperTargets.length > 64 || !item.helperTargets.every(reviewTarget)) fail();
  const targets = [item.target as { agentId: string }, ...(selection.helpers === 'dispose' ? item.helperTargets as Array<{ agentId: string }> : [])];
  let total = 0;
  if (new Set(targets.map(target => target.agentId)).size !== targets.length || raw.outputs.length !== targets.length) fail();
  for (const output of raw.outputs) {
    if (!object(output) || !object(output.target) || Object.keys(output.target).length !== 2 || !text(output.target.agentId) || !text(output.target.projectId)
      || !sha(output.sourceVersion)
      || typeof output.base !== 'string' || !/^[a-f0-9]{40}$/.test(output.base) || typeof output.head !== 'string' || !/^[a-f0-9]{40}$/.test(output.head)
      || !object(output.exact) || !bytes(output.exact.bytes) || !sha(output.exact.sha256) || !object(output.plain) || !bytes(output.plain.bytes, 8 * 1024 ** 2)
      || !sha(output.plain.sha256) || output.plain.scope !== 'base-to-working') fail();
    const target = output.target; if (!targets.some(value => value.agentId === target.agentId)) fail();
    total += output.exact.bytes as number; total += output.plain.bytes as number;
  }
  if (total > 64 * 1024 ** 2 || new Set(raw.outputs.map(output => (output as { target: { agentId: string } }).target.agentId)).size !== raw.outputs.length
    || !raw.outputs.some(output => object(output) && object(output.target) && output.target.agentId === selection.agentId && output.target.projectId === selection.projectId)) fail();
  const value = { ...structuredClone(raw), selection } as unknown as DeletePatchPreview;
  deletePatchReviewCanonical(value); return value;
}
export function parseDeletePatchOutcome(raw: unknown, original: DeletePatchPreview): DeletePatchOutcome {
  bounded(raw);
  if (!object(raw) || !['completed', 'partial', 'unknown', 'refused'].includes(raw.state as string) || !Array.isArray(raw.artifacts) || raw.artifacts.length > 16
    || raw.reason !== undefined && (typeof raw.reason !== 'string' || !/^[a-z_]{1,100}$/.test(raw.reason))) fail();
  const artifacts = raw.artifacts.map(item => {
    if (!object(item) || !object(item.target) || !text(item.target.agentId) || !text(item.target.projectId) || !['plain-patch', 'exact-restore'].includes(item.format as string)
      || item.availability !== undefined && !['available', 'expired', 'unknown'].includes(item.availability as string)) fail();
    const target = item.target;
    const ref = parseDeletePatchReference(item.artifact), expected = original.outputs.find(output => output.target.agentId === target.agentId && output.target.projectId === target.projectId);
    const format = item.format as 'plain-patch' | 'exact-restore', approved = format === 'plain-patch' ? expected?.plain : expected?.exact;
    if (!approved || approved.bytes !== ref.bytes || approved.sha256 !== ref.sha256) fail();
    return { format, target: { projectId: item.target.projectId as string, agentId: item.target.agentId as string }, artifact: ref,
      ...(item.availability !== undefined && { availability: item.availability as 'available' | 'expired' | 'unknown' }) };
  });
  if (new Set(artifacts.map(item => item.artifact.id)).size !== artifacts.length || new Set(artifacts.map(item => `${item.target.agentId}:${item.format}`)).size !== artifacts.length) fail();
  // Targets/lifecycle carry only small enums and public target IDs. Never project arbitrary host/native errors or extra fields.
  const targets = raw.targets === undefined ? undefined : (() => {
    if (!Array.isArray(raw.targets) || raw.targets.length > 8) return fail();
    return raw.targets.map(item => {
      if (!object(item) || !object(item.target)
        || !['not_observed', 'observed', 'already_absent', 'refused', 'partial'].includes(item.removal as string) || ![true, false, null].includes(item.gone as never)
        || !Array.isArray(item.effects) || item.effects.length > 2 || item.effects.some((effect, index) => !['git', 'folder'].includes(effect) || index === 1 && (effect !== 'folder' || (item.effects as unknown[])[0] !== 'git'))
        || !['observed', 'pending', 'conflict', 'unknown'].includes(item.membership as string)) fail();
      const target = item.target; if (!original.outputs.some(output => output.target.agentId === target.agentId && output.target.projectId === target.projectId)) fail();
      const value = { target: { projectId: item.target.projectId, agentId: item.target.agentId }, removal: item.removal, gone: item.gone, effects: [...item.effects], membership: item.membership };
      const branch = item.branch;
      if (branch !== undefined && (!object(branch) || !['removed', 'kept'].includes(branch.status as string) || branch.reason !== undefined && (typeof branch.reason !== 'string' || branch.reason.length > 160 || /[\r\n]/.test(branch.reason)))) fail();
      const metadata = item.metadata;
      if (metadata !== undefined && (!Array.isArray(metadata) || metadata.length > 8 || metadata.some(part => !object(part) || !Number.isSafeInteger(part.scope) || (part.scope as number) < 0 || (part.scope as number) >= 8
        || !['not_attempted', 'renamed', 'unknown'].includes(part.publication as string) || !['original', 'observed', 'unknown'].includes(part.disk as string)
        || !['not_accepted', 'accepted', 'unknown'].includes(part.cache as string) || !['removed', 'retained'].includes(part.stage as string)))) fail();
      if (Array.isArray(metadata) && new Set(metadata.map(part => part.scope)).size !== metadata.length) fail();
      const knownReason = new Set(['Clubhouse did not create it', 'its recorded start commit is not a commit id', 'its recorded start commit could not be verified',
        'it has moved since the agent was created', 'original authority changed before branch deletion', 'git refused (checked out, or unmerged)']);
      return { ...value, ...(object(branch) && { branch: { status: branch.status, ...(branch.status === 'kept' && { reason: knownReason.has(branch.reason as string) ? branch.reason : 'host_kept_branch' }) } }),
        ...(Array.isArray(metadata) && { metadata: metadata.map(part => ({ scope: part.scope, publication: part.publication, disk: part.disk, cache: part.cache, stage: part.stage })) }) };
    });
  })();
  const lifecycle = raw.lifecycle === undefined ? undefined : (() => {
    const value = raw.lifecycle;
    if (!object(value) || !['unchanged', 'closed', 'restored', 'kept_closed', 'unknown'].includes(value.gate as string) || !Array.isArray(value.stops) || value.stops.length > 72) return fail();
    const stops = value.stops.map(stop => {
      if (!object(stop) || !text(stop.agentId) || !['root', 'helper', 'quick'].includes(stop.kind as string) || typeof stop.requested !== 'boolean'
        || !['not_requested', 'already_stopped', 'stopped', 'still_running', 'unknown'].includes(stop.state as string)
        || stop.stopError !== undefined && stop.stopError !== 'stop_failed') fail();
      if (stop.kind === 'root' ? stop.agentId !== original.selection.agentId : stop.kind === 'quick' ? !stop.agentId.startsWith('quick_')
        : stop.agentId === original.selection.agentId || !original.outputs.some(output => output.target.agentId === stop.agentId)) fail();
      if (['already_stopped', 'not_requested'].includes(stop.state as string) && stop.requested || ['stopped', 'still_running'].includes(stop.state as string) && !stop.requested) fail();
      return { agentId: stop.agentId, kind: stop.kind, requested: stop.requested, state: stop.state, ...(stop.stopError && { stopError: 'stop_failed' }) };
    });
    if (new Set(stops.map(stop => stop.agentId)).size !== stops.length) fail();
    return { gate: value.gate, stops };
  })();
  if (targets && new Set(targets.map(item => item.target.agentId)).size !== targets.length) fail();
  if (raw.state === 'completed' && (artifacts.length !== original.outputs.length * 2 || targets?.length !== original.outputs.length || lifecycle?.gate !== 'kept_closed'
    || lifecycle.stops.some(stop => !['already_stopped', 'stopped'].includes(stop.state as string) || stop.stopError)
    || original.outputs.some(output => !lifecycle.stops.some(stop => stop.agentId === output.target.agentId))
    || targets.some(item => item.removal !== 'observed' || item.gone !== true || !item.effects.length || item.membership !== 'observed'
      || !item.metadata?.length || item.metadata.some(part => part.publication !== 'renamed' || part.disk !== 'observed' || part.cache !== 'accepted' || part.stage !== 'removed')))) fail();
  if (raw.state === 'refused' && (targets?.some(item => item.effects.length || item.removal === 'observed')
    || lifecycle?.stops.some(stop => stop.requested || stop.state === 'unknown') || lifecycle && !['unchanged', 'restored'].includes(lifecycle.gate as string))) fail();
  return { state: raw.state, artifacts, ...(targets && { targets }), ...(lifecycle && { lifecycle }), ...(raw.reason !== undefined && { reason: raw.reason }) } as DeletePatchOutcome;
}
