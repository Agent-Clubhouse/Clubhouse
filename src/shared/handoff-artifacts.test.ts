import { expect, it } from 'vitest';
import { HANDOFF_ARTIFACT_BOUNDS, HANDOFF_ARTIFACT_CHUNK_BYTES, HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_TRANSFER, decodeHandoffArtifactChunk, parseArtifactSaveRequest, parseHandoffArtifactManifest, supportsHandoffArtifactTransfer } from './handoff-artifacts';
const id = '11111111-1111-4111-8111-111111111111';
it.each(['save', 'cancel', 'decline'])('accepts the strict %s human request', action => {
  expect(parseArtifactSaveRequest({ action, id })).toEqual({ action, id });
});
it.each([{ action: 'decline' }, { action: 'decline', id: 'bad' }, { action: 'decline', id, path: '/untrusted' }, { action: ['decline'], id }, { action: 'withdraw', id }, null])('refuses malformed request %j', raw => {
  expect(() => parseArtifactSaveRequest(raw)).toThrow('artifact_invalid');
});

import { parseHandoffArtifactOffer } from './handoff-artifacts';
const machine = Array(32).fill('aa').join(':');
const artifactOffer = (actor: unknown) => ({ v: 1, kind: 'artifact', id, createdAt: 1, expiresAt: 2,
  from: { machine, actor, name: 'Sender' }, to: { machine }, state: 'offered',
  manifest: { v: 1, kind: 'artifact', file: { name: 'file.txt', size: 0, sha256: 'a'.repeat(64) }, inspection: { detected: 'text', archive: false, coverage: 'raw-text' }, manifest_sha256: 'b'.repeat(64) } });
it.each(['human', 'agent', 'dispatcher'])('preserves the closed %s actor', actor => {
  expect(parseHandoffArtifactOffer(artifactOffer(actor)).from.actor).toBe(actor);
});
it.each(['user', 'Agent', 'phone', {}, null])('refuses an unknown actor %j', actor => {
  expect(() => parseHandoffArtifactOffer(artifactOffer(actor))).toThrow();
});

it('keeps an 8 GiB file and 16 GiB staging budget independent of code defaults', () => {
  const manifest = { v: 1, kind: 'artifact', file: { name: 'large.bin', size: 8 * 1024 ** 3, sha256: 'a'.repeat(64) },
    inspection: { detected: 'binary', archive: false, coverage: 'path-only' }, manifest_sha256: 'b'.repeat(64) };
  expect(parseHandoffArtifactManifest(manifest).file.size).toBe(HANDOFF_ARTIFACT_BOUNDS.perFileBytes);
  expect(() => parseHandoffArtifactManifest({ ...manifest, file: { ...manifest.file, size: manifest.file.size + 1 } })).toThrow();
  expect(HANDOFF_ARTIFACT_LIMITS.totalBytes).toBe(16 * 1024 ** 3);
  expect(HANDOFF_ARTIFACT_LIMITS.perPeer).toBe(2);
  expect(4 * Math.ceil(HANDOFF_ARTIFACT_CHUNK_BYTES / 3) + 4096).toBeLessThan(HANDOFF_ARTIFACT_LIMITS.bodyBytes);
});
it.each([undefined, { v: 1 }, { ...HANDOFF_ARTIFACT_TRANSFER, chunkBytes: 262144 }, { ...HANDOFF_ARTIFACT_TRANSFER, inFlight: 8 }])('requires explicit compatible transfer capabilities %j', raw => {
  expect(supportsHandoffArtifactTransfer(raw)).toBe(false);
  expect(supportsHandoffArtifactTransfer(HANDOFF_ARTIFACT_TRANSFER)).toBe(true);
});
it('checks size and alphabet before calling the native decoder', () => {
  let calls = 0;
  const decode = (data: string) => { calls++; return Buffer.from(data, 'base64'); };
  const raw = { offset: 0, totalBytes: 1, data: 'AA==', sha256: 'a'.repeat(64), eof: true };
  expect(decodeHandoffArtifactChunk(raw, 0, 1, decode)).toEqual(Buffer.from([0]));
  expect(() => decodeHandoffArtifactChunk({ ...raw, data: '!!!!' }, 0, 1, decode)).toThrow();
  expect(() => decodeHandoffArtifactChunk({ ...raw, data: 'A'.repeat(4 * Math.ceil(HANDOFF_ARTIFACT_CHUNK_BYTES / 3) + 4) }, 0, 1, decode)).toThrow();
  expect(calls).toBe(1);
});
