/** Actual disposable saved-peer and artifact stores reopened; no server sockets, real pairing, delete or OS Save. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import { AnnexPeerStore } from './annex-peer-store';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { authorize, reauthorize, type AnnexPrincipal } from './annex-authorizer';
import { trustOf } from './annex-peers';
import { DeletePatchArtifacts, DELETE_PATCH_LIMITS, type PatchArtifactReference } from './delete-patch-artifacts';
import { captureDeletePatchArtifactRequester, respondDeletePatchArtifactRead, type DeletePatchArtifactReply } from './annex-delete-patch-artifacts';
vi.mock('electron', () => ({ app: { getPath: () => '/inert/unused-peer-singleton', isPackaged: false } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const nativeIt = process.platform === 'win32' ? it.skip : it;
const host = 'a'.repeat(64), fingerprint = 'b'.repeat(64), pin = 'c'.repeat(64);
const peer = (): AnnexPeer => ({ fingerprint, publicKey: 'public-fixture', alias: 'Original requester', icon: 'computer', color: 'blue',
  role: 'member', kind: 'desktop', tlsCertificateFingerprint: pin, tlsCertificatePem: 'public fixture', pairingId: 'same-pairing', pairedAt: '2026-12-01T00:00:00.000Z', lastSeen: '' });
const payload = Buffer.from('retained fixture bytes; original agent is already absent\n');
let directory: string, peers: AnnexPeerStore, rows: AnnexPeer[], session: AnnexPeer | undefined, lifetimes: HumanPairingLifetimes, store: DeletePatchArtifacts;
let epoch: number, connection: boolean, wall: number, elapsed: number, reference: PatchArtifactReference;
const find = (id: string) => session?.fingerprint === id ? session : rows.find(row => row.fingerprint === id);
const deps = { findPeer: find, isSessionOnly: () => !!session, networkEnabled: () => true };
const resetLifetimes = () => { lifetimes = new HumanPairingLifetimes(id => { const selected = find(id); return selected ? { peer: selected, session: selected === session } : undefined; }, trustOf); };
function requester(via: 'direct' | 'reverse' = 'direct') {
  const auth = authorize({ fingerprint, pin, via }, deps);
  if (!auth.ok) throw new Error(auth.error);
  const principal: AnnexPrincipal = { ...auth.principal }, generation = epoch;
  return captureDeletePatchArtifactRequester({ host, requester: fingerprint, pairing: lifetimes.capture(fingerprint),
    authorized: () => generation === epoch && connection && reauthorize(principal, deps).ok });
}
const open = () => new DeletePatchArtifacts({ root: path.join(directory, 'retained'), now: () => wall, monotonicNow: () => elapsed });
async function publish() {
  const original = requester();
  reference = await store.publish(original.owner, { operationEpoch: 'original-process-epoch', intentId: 'one-human-intent', reviewedDigest: 'd'.repeat(64), worktreeVersion: 'e'.repeat(64),
    output: { format: 'plain-patch', target: { projectId: 'removed-project', agentId: 'already-absent-agent' } } }, payload, original.current);
  return original;
}
async function restart() {
  await store.close(); peers.dispose(); epoch++; session = undefined;
  peers = new AnnexPeerStore(path.join(directory, 'peers.json')); rows = peers.load(); resetLifetimes(); store = open();
}
async function get(via: 'direct' | 'reverse' = 'direct', query = new URLSearchParams(), source = store) {
  const sent: Array<{ status: number; body: DeletePatchArtifactReply }> = [];
  await respondDeletePatchArtifactRead(reference.id, query, requester(via), source, (status, body) => sent.push({ status, body }));
  expect(sent).toHaveLength(1); return sent[0];
}
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-owner-restart-')); epoch = 1; connection = true;
  wall = Date.parse('2026-12-01T00:00:00Z'); elapsed = 0; session = undefined;
  peers = new AnnexPeerStore(path.join(directory, 'peers.json')); peers.load(); rows = [freshSavedPairing(peer())]; peers.save(rows);
  resetLifetimes(); store = open();
});
afterEach(async () => { await store.close(); peers.dispose(); await removeTestTempDir(directory); });

nativeIt.each(['direct', 'reverse'] as const)('retrieves the same saved-owner artifact after actual peer/artifact reopen (%s)', async via => {
  const original = await publish(), oldOwner = { ...original.owner }, incarnation = savedPairingIncarnation(rows[0]);
  await restart(); expect(savedPairingIncarnation(rows[0])).toBe(incarnation); expect(requester(via).owner).toEqual(oldOwner);
  expect(() => original.current()).toThrow();
  const result = await get(via); expect(result.status).toBe(200);
  if (result.body.state !== 'available') throw new Error('Expected available fixture');
  expect(result.body.artifact).toEqual(reference); expect(Buffer.from(result.body.data, 'base64')).toEqual(payload);
  expect(result.body.eof).toBe(true); expect(result.body).not.toHaveProperty('saved');
});
nativeIt('keeps cosmetic/lastSeen copies stable but denies equal-scalar accepted re-PIN after reopen', async () => {
  const original = await publish(), stable = savedPairingIncarnation(rows[0]);
  Object.assign(rows[0], { alias: 'Renamed', lastSeen: 'later' }); peers.save(rows); lifetimes.observe();
  expect(original.current).not.toThrow(); expect((await get()).status).toBe(200);
  rows = [freshSavedPairing({ ...rows[0] })]; peers.save(rows); lifetimes.renew(fingerprint);
  expect(savedPairingIncarnation(rows[0])).not.toBe(stable); expect(() => original.current()).toThrow();
  expect(await get()).toMatchObject({ status: 404, body: { state: 'unknown' } });
  await restart(); expect(await get()).toMatchObject({ status: 404, body: { state: 'unknown' } });
  expect((await store.listForLocalHuman(() => {}))[0].artifact).toEqual(reference);
});
nativeIt('refuses a session requester remotely after restart while host-human recovery retains its bytes', async () => {
  session = { ...peer(), role: 'controller', kind: 'phone' }; resetLifetimes(); const original = await publish();
  await restart();
  // The unchanged saved shadow is authorized as itself, but cannot inherit the session's artifact owner.
  expect(requester().owner.pairing).not.toBe(original.owner.pairing);
  expect(await get()).toMatchObject({ status: 404, body: { state: 'unknown' } });
  session = { ...peer(), role: 'controller', kind: 'phone' }; lifetimes.observe();
  expect(await get()).toMatchObject({ status: 404, body: { state: 'unknown' } });
  const local = await store.listForLocalHuman(() => {}); expect(local.map(row => row.artifact.id)).toContain(reference.id);
  expect(local[0].output?.target.agentId).toBe('already-absent-agent');
  const bytes = await store.readForLocalHuman(reference.id, 0, DELETE_PATCH_LIMITS.chunkBytes, () => {});
  expect(bytes.data).toEqual(payload); bytes.data.fill(0);
});
nativeIt('refuses an unpaired session remotely after restart without fabricating a recovery owner', async () => {
  peers.save([]); rows = []; session = { ...peer(), role: 'controller', kind: 'phone' }; resetLifetimes(); await publish();
  await restart(); expect(() => requester()).toThrow('peer_not_paired');
  const local = await store.listForLocalHuman(() => {}); expect(local[0].artifact).toEqual(reference);
  expect((await store.readForLocalHuman(reference.id, 0, payload.length, () => {})).data).toEqual(payload);
});
nativeIt('restores saved artifact access after a temporary session shadow without resurrecting an old request', async () => {
  const original = await publish(); session = { ...peer(), role: 'controller', kind: 'phone' }; lifetimes.observe();
  expect(() => original.current()).toThrow(); expect((await get()).status).toBe(404);
  session = undefined; lifetimes.observe(); expect((await get()).status).toBe(200);
  expect(() => original.current()).toThrow();
});
nativeIt('does not transfer an opaque artifact ID to another host owner', async () => {
  await publish(); const original = requester(), sent: Array<{ status: number; body: DeletePatchArtifactReply }> = [];
  await respondDeletePatchArtifactRead(reference.id, new URLSearchParams(), { ...original, owner: { ...original.owner, host: 'f'.repeat(64) } }, store,
    (status, body) => sent.push({ status, body }));
  expect(sent).toEqual([{ status: 404, body: { version: 1, state: 'unknown' } }]);
});
nativeIt.each(['pairing', 'host-epoch', 'disconnect'] as const)('withholds bytes when original %s retires during the awaited read', async change => {
  await publish(); const actual = store.read.bind(store);
  const source = { assertAvailable: store.assertAvailable.bind(store), read: async (...args: Parameters<typeof store.read>) => {
    const result = await actual(...args);
    if (change === 'pairing') { rows = [freshSavedPairing({ ...rows[0] })]; peers.save(rows); lifetimes.renew(fingerprint); }
    if (change === 'host-epoch') epoch++;
    if (change === 'disconnect') connection = false;
    return result;
  } };
  const sent: Array<{ status: number; body: DeletePatchArtifactReply }> = [];
  await respondDeletePatchArtifactRead(reference.id, new URLSearchParams(), requester(), source, (status, body) => sent.push({ status, body }));
  expect(sent).toEqual([{ status: 403, body: { version: 1, state: 'refused' } }]);
});
nativeIt('withholds encoded bytes if fixed retention expires after the awaited read', async () => {
  await publish(); const actual = store.read.bind(store);
  const source = { assertAvailable: store.assertAvailable.bind(store), read: async (...args: Parameters<typeof store.read>) => {
    const result = await actual(...args); wall += DELETE_PATCH_LIMITS.ttlMs; elapsed += DELETE_PATCH_LIMITS.ttlMs; return result;
  } };
  const sent: Array<{ status: number; body: DeletePatchArtifactReply }> = [];
  await respondDeletePatchArtifactRead(reference.id, new URLSearchParams(), requester(), source, (status, body) => sent.push({ status, body }));
  expect(sent).toEqual([{ status: 410, body: { version: 1, state: 'expired' } }]);
});
nativeIt.each(['length=4194305', 'offset=-1', 'length=0', 'offset=00', 'length=1&length=2', 'owner=other'])('refuses the bounded query %s before reading', async query => {
  await publish(); const read = vi.spyOn(store, 'read');
  expect(await get('direct', new URLSearchParams(query))).toMatchObject({ status: 400, body: { error: 'invalid_artifact_range' } });
  expect(read).not.toHaveBeenCalled();
});
