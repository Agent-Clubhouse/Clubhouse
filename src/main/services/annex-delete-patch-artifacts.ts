/** Owner-bound retained bytes only. Never an executor, rebind, local-human fallback or saved-destination receipt. */
import { DELETE_PATCH_LIMITS, PatchArtifactError, type DeletePatchArtifacts, type PatchArtifactOwner, type PatchArtifactReference } from './delete-patch-artifacts';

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
type Send = (status: number, body: DeletePatchArtifactReply) => void;
type Store = Pick<DeletePatchArtifacts, 'read' | 'assertAvailable'>;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The synchronous send belongs to this last-await boundary, so encoded bytes cannot escape on a retired request. */
export async function respondDeletePatchArtifactRead(rawId: string, query: URLSearchParams, requester: DeletePatchArtifactRequester, source: Store, send: Send): Promise<void> {
  const owner = { ...requester.owner }, current = requester.current.bind(requester);
  const read = source.read.bind(source), available = source.assertAvailable.bind(source);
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
      || length < 1 || length > DELETE_PATCH_LIMITS.chunkBytes) throw new PatchArtifactError('invalid_artifact_range');
    const result = await read(owner, rawId, offset, length, current);
    try {
      current();
      const body: DeletePatchArtifactReply = { version: 1, state: 'available', artifact: { ...result.artifact }, data: result.data.toString('base64'), offset: result.offset, eof: result.eof };
      available(owner, result.artifact, current); current();
      send(200, body);
    } finally { result.data.fill(0); }
  } catch (error) {
    let code = error instanceof PatchArtifactError ? error.code : 'artifact_unavailable';
    try { current(); } catch { code = 'artifact_authorization_revoked'; }
    const status = code === 'artifact_authorization_revoked' ? 403 : code === 'artifact_not_found' ? 404
      : code === 'artifact_expired' ? 410 : code === 'invalid_artifact_range' ? 400 : code === 'artifact_busy' ? 429 : 503;
    const state = status === 403 ? 'refused' : status === 404 ? 'unknown' : status === 410 ? 'expired' : 'unavailable';
    send(status, { version: 1, state, ...(status === 400 && { error: 'invalid_artifact_range' }) });
  }
}
