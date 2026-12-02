/** Owner-bound retained bytes only. Never an executor, rebind, local-human fallback or saved-destination receipt. */
import { DELETE_PATCH_LIMITS, PatchArtifactError, type DeletePatchArtifacts, type PatchArtifactOwner, type PatchArtifactReference } from './delete-patch-artifacts';
import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES } from '../../shared/delete-patch-recovery';

export interface DeletePatchArtifactRequester { owner: Readonly<PatchArtifactOwner>; current(): void }
interface OriginalRequest {
  host: string; requester: string;
  /** Capture from the host's effective HumanPairingLifetimes before any await, never from wire fields. */
  pairing: { key: string | undefined; current(): boolean };
  /** Original host/server/transport and standard reauthorization; this is deliberately not durable ownership. */
  authorized(): boolean;
}
export function captureDeletePatchArtifactRequester(original: OriginalRequest): DeletePatchArtifactRequester {
  const owner = Object.freeze({ host: original.host, requester: original.requester, pairing: original.pairing.key ?? '' });
  const pairing = original.pairing.current.bind(original.pairing), authorized = original.authorized.bind(original);
  const current = () => {
    if (!owner.host || !owner.requester || !owner.pairing || pairing() !== true || authorized() !== true) throw new PatchArtifactError('artifact_authorization_revoked');
  };
  current(); return { owner, current };
}
export type DeletePatchArtifactReply = { version: 1; state: 'available'; artifact: PatchArtifactReference; data: string; offset: number; eof: boolean }
  | { version: 1; state: 'unknown' | 'expired' | 'refused' | 'unavailable'; error?: string };
type Send = (status: number, body: DeletePatchArtifactReply, beforeBytes?: () => void) => void;
type Store = Pick<DeletePatchArtifacts, 'read' | 'assertAvailable'>;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_ACTIVE_RESPONSES = 4;
let activeResponses = 0;
function publicationCheck(owner: PatchArtifactOwner, reference: Readonly<PatchArtifactReference>, current: () => void, available: Store['assertAvailable']): () => void {
  // Separate factory: no decoded bytes/body retained by the final publication witness.
  return () => { current(); available(owner, reference, current); current(); };
}

/** The synchronous send belongs to this last-await boundary, so encoded bytes cannot escape on a retired request. */
export async function respondDeletePatchArtifactRead(rawId: string, query: URLSearchParams, requester: DeletePatchArtifactRequester, source: Store, send: Send): Promise<void> {
  const owner = { ...requester.owner }, current = requester.current.bind(requester);
  const read = source.read.bind(source), available = source.assertAvailable.bind(source);
  const parts: Buffer[] = []; let joined: Buffer | undefined, admitted = false;
  try {
    current();
    const number = (name: string, fallback: number) => {
      const values = query.getAll(name);
      if (!values.length) return fallback;
      if (values.length !== 1 || !/^(0|[1-9][0-9]{0,9})$/.test(values[0])) throw new PatchArtifactError('invalid_artifact_range');
      return Number(values[0]);
    };
    const offset = number('offset', 0), length = number('length', DELETE_PATCH_LIMITS.chunkBytes);
    if (!idPattern.test(rawId) || [...query.keys()].some(key => key !== 'offset' && key !== 'length') || offset > DELETE_PATCH_LIMITS.artifactBytes
      || length < 1 || length > DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES) throw new PatchArtifactError('invalid_artifact_range');
    if (activeResponses >= MAX_ACTIVE_RESPONSES) throw new PatchArtifactError('artifact_busy');
    activeResponses++; admitted = true;
    let reference: Readonly<PatchArtifactReference> | undefined, size = 0, eof = false;
    do {
      const requested = Math.min(DELETE_PATCH_LIMITS.chunkBytes, length - size);
      const part = await read(owner, rawId, offset + size, requested, current); parts.push(part.data); current();
      const next = part.artifact;
      if (next.id !== rawId || !Number.isSafeInteger(next.bytes) || next.bytes < 1 || next.bytes > DELETE_PATCH_LIMITS.artifactBytes
        || !/^[a-f0-9]{64}$/.test(next.sha256) || !Number.isSafeInteger(next.expiresAt) || next.bytes < offset + size
        || part.offset !== offset + size || part.data.length !== Math.min(requested, next.bytes - part.offset)
        || part.eof !== (part.offset + part.data.length === next.bytes)
        || reference && (reference.id !== next.id || reference.bytes !== next.bytes || reference.sha256 !== next.sha256 || reference.expiresAt !== next.expiresAt)) throw new PatchArtifactError('artifact_unavailable');
      reference ??= Object.freeze({ id: next.id, bytes: next.bytes, sha256: next.sha256, expiresAt: next.expiresAt });
      size += part.data.length; eof = part.eof;
    } while (size < length && !eof);
    joined = Buffer.concat(parts, size);
    const body: DeletePatchArtifactReply = { version: 1, state: 'available', artifact: { ...reference }, data: joined.toString('base64'), offset, eof };
    const beforeBytes = publicationCheck(owner, reference, current, available); beforeBytes();
    send(200, body, beforeBytes);
  } catch (error) {
    let code = error instanceof PatchArtifactError ? error.code : 'artifact_unavailable';
    try { current(); } catch { code = 'artifact_authorization_revoked'; }
    const status = code === 'artifact_authorization_revoked' ? 403 : code === 'artifact_not_found' ? 404
      : code === 'artifact_expired' ? 410 : code === 'invalid_artifact_range' ? 400 : code === 'artifact_busy' ? 429 : 503;
    const state = status === 403 ? 'refused' : status === 404 ? 'unknown' : status === 410 ? 'expired' : 'unavailable';
    send(status, { version: 1, state, ...(status === 400 && { error: 'invalid_artifact_range' }) });
  } finally {
    joined?.fill(0); for (const part of parts) part.fill(0);
    if (admitted) activeResponses--;
  }
}
