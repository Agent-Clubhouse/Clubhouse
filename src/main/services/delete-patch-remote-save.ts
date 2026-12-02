/** Main-owned Save boundary. Required native ports; no IPC, route, picker or writer is registered by this module. */
import { createHash } from 'node:crypto';
import { parseDeletePatchPreview, parseDeletePatchReference } from '../../shared/delete-patch-wire';
import type { DeletePatchPreview, DeletePatchRetainedOutput } from '../../shared/delete-patch-command';
import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES, type DeletePatchArtifactChunk, type LocalDeletePatchSaveResult } from '../../shared/delete-patch-recovery';
import { reserveDeletePatchSave } from './delete-patch-save-budget';
interface Human {
  /** Exact original Electron WebContents, captured by the main-frame handler; never an IPC field. */
  key: object;
  current(): void;
  focused(): boolean;
  pick(suggestedName: string): Promise<string | undefined>;
}
interface Remote {
  assertCurrent(): void;
  readArtifact(reference: DeletePatchRetainedOutput['artifact'], offset: number, length: number): Promise<DeletePatchArtifactChunk>;
}
interface Native {
  protectDestination(destination: string): Promise<void>;
  write(destination: string, bytes: Uint8Array): Promise<void>;
}
const fail = (): never => { throw new Error('delete_patch_save_unavailable'); };
function synchronous(check: () => unknown) {
  const value = check(); if (value && typeof (value as { then?: unknown }).then === 'function') { void Promise.resolve(value).catch(() => {}); fail(); } // telemetry-exempt: asynchronous checks cannot authorize a native write.
}
/** Caller supplies its held original host review/ref and main-captured local human, not renderer bytes or a destination. */
export async function saveRemoteDeletePatch(rawPreview: DeletePatchPreview, rawOutput: DeletePatchRetainedOutput, human: Human, remote: Remote, native: Native, now = Date.now): Promise<LocalDeletePatchSaveResult> {
  let release: (() => void) | undefined, bytes: Buffer | undefined, dispatched = false;
  try {
    const key = human.key, humanCurrent = human.current.bind(human), focused = human.focused.bind(human), pick = human.pick.bind(human);
    const remoteCurrent = remote.assertCurrent.bind(remote), remoteRead = remote.readArtifact.bind(remote);
    const protect = native.protectDestination.bind(native), write = native.write.bind(native);
    const preview = parseDeletePatchPreview(rawPreview), output = structuredClone(rawOutput), expected = Object.freeze(parseDeletePatchReference(output.artifact));
    const summary = preview.outputs.find(item => item.target.projectId === output.target.projectId && item.target.agentId === output.target.agentId);
    const approved = output.format === 'plain-patch' ? summary?.plain : output.format === 'exact-restore' ? summary?.exact : undefined;
    if (!approved || approved.bytes !== expected.bytes || approved.sha256 !== expected.sha256) fail();
    const authority = () => { synchronous(humanCurrent); synchronous(remoteCurrent); };
    const current = () => { authority(); if (now() >= expected.expiresAt) fail(); authority(); };
    current(); if (focused() !== true) return { state: 'failed', reason: 'delete_patch_original_window_not_focused' };
    release = reserveDeletePatchSave(key, expected.bytes); if (!release) return { state: 'failed', reason: 'delete_patch_save_busy' };
    const read = async (offset: number, length: number) => {
      current(); const part = await remoteRead(expected, offset, length); current();
      const reference = parseDeletePatchReference(part.artifact);
      if (reference.id !== expected.id || reference.bytes !== expected.bytes || reference.sha256 !== expected.sha256 || reference.expiresAt !== expected.expiresAt
        || part.offset !== offset || part.eof !== (offset + length === expected.bytes) || typeof part.data !== 'string' || part.data.length !== 4 * Math.ceil(length / 3)) fail();
      const decoded = Buffer.from(part.data, 'base64');
      if (decoded.length !== length || decoded.toString('base64') !== part.data) { decoded.fill(0); fail(); } return decoded;
    };
    // Verify original owner/ref/TTL before showing a native picker, including recovery with no remaining agent/worktree.
    const probe = await read(0, 1); probe.fill(0); current(); if (focused() !== true) return { state: 'failed', reason: 'delete_patch_original_window_not_focused' };
    const destination = await pick(`${expected.id}${output.format === 'plain-patch' ? '.patch' : '.clubhouse-patch'}`);
    authority(); if (destination === undefined) return { state: 'cancelled' }; current();
    if (typeof destination !== 'string' || !destination || destination.includes('\0')) fail();
    bytes = Buffer.alloc(expected.bytes); const digest = createHash('sha256');
    for (let offset = 0; offset < bytes.length;) {
      const part = await read(offset, Math.min(DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES, bytes.length - offset));
      try { part.copy(bytes, offset); digest.update(part); offset += part.length; } finally { part.fill(0); }
    }
    if (digest.digest('hex') !== expected.sha256) fail();
    current(); await protect(destination);
    // The last awaited lookup precedes the original window/host/TTL fence and native write with no intervening await.
    current(); dispatched = true; await write(destination, bytes); authority();
    return { state: 'saved' };
  } catch { return { state: dispatched ? 'unknown' : 'failed', reason: dispatched ? 'delete_patch_save_outcome_unknown' : 'delete_patch_save_unavailable' }; } // telemetry-exempt: no path, owner or native diagnostic is returned.
  finally { bytes?.fill(0); release?.(); }
}
