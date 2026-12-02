/** Inert controller DTOs only; no byte producer, storage, native deletion or grant behavior is modeled here. */
import type { DeletePatchPreview, DeletePatchOutcome } from '../delete-patch-command';
export function deletePatchPreviewFixture(commandId = 'intent-1', expiresAt = Date.now() + 300_000): DeletePatchPreview {
  return { version: 1, commandId, epoch: 'host-epoch', reviewId: `review-${commandId}`, expiresAt, remainingMs: 300_000,
    selection: { projectId: 'host-project', agentId: 'original', helpers: 'dispose', force: true },
    deleteReview: { items: [{ index: 0, requestedProject: 'Host project', requestedAgent: 'Original', status: 'ready', mode: 'save-patch', worktree: 'delete', helpers: 'dispose', force: true,
      target: { project: '/host/registered', agentId: 'original', name: 'Original', worktreePath: '/host/worktree', branch: 'original',
        work: { isValid: true, branch: 'original', uncommittedFiles: [{ path: 'draft', status: 'M', staged: false }], unpushedCommits: [], hasRemote: false } }, helperTargets: [] }] },
    outputs: [{ target: { projectId: 'host-project', agentId: 'original' }, base: 'c'.repeat(40), head: 'd'.repeat(40), sourceVersion: 'e'.repeat(64),
      exact: { bytes: 3, sha256: 'a'.repeat(64) }, plain: { bytes: 2, sha256: 'b'.repeat(64), scope: 'base-to-working' } }] };
}
export function deletePatchOutcomeFixture(preview = deletePatchPreviewFixture()): DeletePatchOutcome {
  return { state: 'completed', artifacts: ['exact-restore', 'plain-patch'].map((format, index) => ({ format: format as 'exact-restore' | 'plain-patch', target: { ...preview.outputs[0].target },
    artifact: { id: `${index ? '22222222-2222-4222-8222-222222222222' : '11111111-1111-4111-8111-111111111111'}`, ...preview.outputs[0][index ? 'plain' : 'exact'], expiresAt: preview.expiresAt + 86_000_000 } }))
    .map(item => ({ ...item, artifact: { id: item.artifact.id, bytes: item.artifact.bytes, sha256: item.artifact.sha256, expiresAt: item.artifact.expiresAt } })),
  lifecycle: { gate: 'kept_closed', stops: [{ agentId: 'original', kind: 'root', requested: false, state: 'already_stopped' }] },
  targets: [{ target: { ...preview.outputs[0].target }, removal: 'observed', gone: true, effects: ['git'], membership: 'observed', branch: { status: 'kept', reason: 'Clubhouse did not create it' },
    metadata: [{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }] }] };
}
