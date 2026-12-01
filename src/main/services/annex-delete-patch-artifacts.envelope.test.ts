/** Actual reply -> control encoder/frameFits, with an inert target/socket. This is NOT the pending guarded-read lifetime proof. */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES } from '../../shared/delete-patch-recovery';
import { CONTROL_FRAME_MAX_BYTES, decodeControlBody } from '../../shared/annex-control-protocol';
import { captureDeletePatchArtifactRequester, respondDeletePatchArtifactRead, type DeletePatchArtifactReply } from './annex-delete-patch-artifacts';
import { PatchArtifactError } from './delete-patch-artifacts';
vi.mock('electron', () => ({ app: { getPath: () => '/inert/unused-envelope-fixture' } }));
vi.mock('ws', () => ({ WebSocket: { OPEN: 1, CLOSED: 3 }, WebSocketServer: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-tls', () => ({ extractPeerFingerprint: vi.fn(), extractPeerCertificateFingerprint: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));
import * as control from './annex-control';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const id = '11111111-1111-4111-8111-111111111111';
afterEach(() => { control.setControlTarget(null); control.closeAll(); });
function source(payload: Buffer) {
  const artifact = { id, bytes: payload.length, sha256: sha(payload), expiresAt: Date.now() + 86_400_000 };
  return { read: vi.fn(async (_owner, _id, offset: number, length: number) => ({ data: Buffer.from(payload.subarray(offset, offset + length)), artifact: { ...artifact }, offset, eof: offset + length >= payload.length })),
    assertAvailable: vi.fn((_owner, _reference, current) => current()) };
}
const requester = (current = () => true) => captureDeletePatchArtifactRequester({ host: 'host', requester: 'requester', pairing: { key: 'original', current }, authorized: () => true });

it.each(['binary', 'control-character-utf8'] as const)('fits the real 4 MiB %s reply and control frame within 8 MiB without bulk', async kind => {
  expect(DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES).toBe(4 * 1024 ** 2);
  const payload = Buffer.alloc(DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES);
  if (kind === 'binary') for (let index = 0; index < payload.length; index++) payload[index] = index % 256;
  else payload.fill(1);
  const expected = sha(payload), store = source(payload), frames: string[] = [];
  control.setConnectionSource(null);
  control.setControlTarget({ authorize: caller => ({ ok: true, fingerprint: caller.fingerprint, peer: {} as never,
    principal: { fingerprint: caller.fingerprint, pin: caller.pin!, role: 'member', via: 'reverse' } }), stillAuthorized: () => true,
  dispatch: async () => {
    let result!: control.DispatchResult;
    await respondDeletePatchArtifactRead(id, new URLSearchParams({ length: String(payload.length) }), requester(), store, (status, body, beforeBytes) => {
      const bytes = Buffer.from(JSON.stringify(body)); beforeBytes?.();
      result = { status, complete: true, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': String(bytes.length) }, body: bytes };
    });
    return result;
  } });
  const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send(data: string, callback?: () => void) { frames.push(data); callback?.(); }, ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
  control._attachForTesting(ws as never, 'requester', 'pin', 'out'); control._sendHelloForTesting('requester', ['request']);
  ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'hello', features: ['request'] })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ v: 1, type: 'request', id: 'envelope', method: 'GET', path: `/api/v1/delete-patch-artifacts/${id}` })), false);
  await vi.waitFor(() => expect(frames.some(frame => JSON.parse(frame).id === 'envelope')).toBe(true));
  const encoded = frames.find(frame => JSON.parse(frame).id === 'envelope')!, frame = JSON.parse(encoded);
  expect(frame.type).toBe('response'); expect(frame.status).toBe(200); expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(CONTROL_FRAME_MAX_BYTES);
  const body = JSON.parse(decodeControlBody(frame.body, frame.encoding).toString('utf8')) as DeletePatchArtifactReply;
  if (body.state !== 'available') throw new Error('Expected available fixture');
  expect(body.data.length).toBe(Math.ceil(payload.length / 3) * 4); expect(sha(Buffer.from(body.data, 'base64'))).toBe(expected);
  expect(store.read).toHaveBeenCalledTimes(16); expect(store.read.mock.calls.every(call => call[3] <= 256 * 1024)).toBe(true);
  expect(frames.every(frame => typeof frame === 'string')).toBe(true); expect(ws.close).not.toHaveBeenCalled();
});
it('refuses more than 4 MiB before any byte read', async () => {
  const store = source(Buffer.from('fixture')), sent = vi.fn();
  await respondDeletePatchArtifactRead(id, new URLSearchParams({ length: String(DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES + 1) }), requester(), store, sent);
  expect(sent).toHaveBeenCalledWith(400, { version: 1, state: 'unavailable', error: 'invalid_artifact_range' }); expect(store.read).not.toHaveBeenCalled();
});
it.each(['pairing', 'expiry'] as const)('withholds direct bytes when %s changes after JSON encoding before publication', async kind => {
  let live = true; const store = source(Buffer.from('private fixture')), sent: Array<{ status: number; body: DeletePatchArtifactReply }> = [];
  await respondDeletePatchArtifactRead(id, new URLSearchParams(), requester(() => live), store, (status, body, beforeBytes) => {
    JSON.stringify(body);
    if (status === 200) {
      if (kind === 'pairing') live = false;
      if (kind === 'expiry') store.assertAvailable.mockImplementationOnce(() => { throw new PatchArtifactError('artifact_expired'); });
      beforeBytes?.();
    }
    sent.push({ status, body });
  });
  expect(sent).toEqual([{ status: kind === 'pairing' ? 403 : 410, body: { version: 1, state: kind === 'pairing' ? 'refused' : 'expired' } }]);
});
it('bounds concurrent response assembly and releases every slot after completion', async () => {
  const store = source(Buffer.from('private fixture')), actual = store.read.getMockImplementation()!;
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  store.read.mockImplementation(async (...args) => { await waiting; return actual(...args); });
  const pending = Array.from({ length: 4 }, () => respondDeletePatchArtifactRead(id, new URLSearchParams(), requester(), store, () => {}));
  await vi.waitFor(() => expect(store.read).toHaveBeenCalledTimes(4));
  const sent = vi.fn(); await respondDeletePatchArtifactRead(id, new URLSearchParams(), requester(), store, sent);
  expect(sent).toHaveBeenCalledWith(429, { version: 1, state: 'unavailable' }); expect(store.read).toHaveBeenCalledTimes(4);
  release(); await Promise.all(pending);
  const next = vi.fn(); await respondDeletePatchArtifactRead(id, new URLSearchParams(), requester(), store, next);
  expect(next.mock.calls[0][0]).toBe(200); expect(store.read).toHaveBeenCalledTimes(5);
});
