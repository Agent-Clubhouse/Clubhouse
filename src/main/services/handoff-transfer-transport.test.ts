import { createHash } from 'crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { Handoff } from '../../shared/handoffs';
import { canonicalHandoffManifest, summarizeHandoffManifest, type HandoffWorktreeManifest } from '../../shared/handoff-manifest';
import { HANDOFF_TRANSFER_TIMEOUT_MS, HANDOFF_TRANSFER_ROUTE, HANDOFF_TRANSFER_BODY_BYTES, HandoffTransferBusy } from '../../shared/handoff-transfer';
const state = vi.hoisted(() => ({ machine: Array(16).fill('ab').join(':'), remote: Array(16).fill('cd').join(':'), post: vi.fn(), local: vi.fn() }));
vi.mock('./annex-identity', () => ({ getOrCreateIdentity: () => ({ fingerprint: state.machine }) }));
vi.mock('./annex-client', () => ({ postToMachine: state.post }));
vi.mock('./handoff-host', () => ({ receiveHandoffTransfer: state.local }));
import { readHandoffTransferManifest, requestHandoffTransfer } from './handoff-transfer-transport';
import { HandoffTransferInterrupted, HandoffTransferRefused } from './handoff-transfer-receiver';
import { HandoffSnapshotError } from './handoff-snapshot';

const request = { op: 'manifest' as const, id: '11111111-1111-4111-8111-111111111111' };
const record = (machine = state.remote) => ({ id: request.id, from: { machine }, to: { machine: state.machine } }) as Handoff;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function validManifestFixture() {
  const manifest: HandoffWorktreeManifest = {
    v: 1,
    repo: { branch: 'main', base: 'a'.repeat(40), remote: null },
    include: { tracked_changes: true, untracked: true, ignored: [] },
    exclude: [],
    files: [{ path: 'src/app.ts', size: 12, mode: '100644', sha256: sha256('hello world!') }],
    deletions: [],
    total_bytes: 12,
    manifest_sha256: '0'.repeat(64),
  };
  manifest.manifest_sha256 = sha256(canonicalHandoffManifest(manifest));
  const summary = summarizeHandoffManifest(manifest);
  return { manifest, record: { ...record(), manifest: summary } as Handoff };
}

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it('uses the same local authorization boundary without network traffic', async () => {
  state.local.mockResolvedValue({ manifest: 'local' });
  expect(await requestHandoffTransfer(record(state.machine), request)).toEqual({ manifest: 'local' });
  expect(state.local).toHaveBeenCalledWith(state.machine, request); expect(state.post).not.toHaveBeenCalled();
});
it('uses only the pinned machine route and bounded response option and clears its timeout', async () => {
  vi.useFakeTimers();
  state.post.mockResolvedValue({ status: 200, body: { manifest: 'remote' } });
  expect(await requestHandoffTransfer(record(), request)).toEqual({ manifest: 'remote' });
  expect(state.post).toHaveBeenCalledWith(state.remote, HANDOFF_TRANSFER_ROUTE, request, { signal: expect.any(AbortSignal), maxResponseBytes: HANDOFF_TRANSFER_BODY_BYTES });
  expect(vi.getTimerCount()).toBe(0);
});
it('does not send an advisory manifest request to a remote source', async () => {
  await expect(requestHandoffTransfer(record(), request, { advisory: true })).rejects.toBeInstanceOf(HandoffTransferRefused);
  expect(state.post).not.toHaveBeenCalled(); expect(state.local).not.toHaveBeenCalled();
});
it('retains the advisory boundary across the local source import', async () => {
  state.local.mockResolvedValue({ manifest: 'local' });
  expect(await requestHandoffTransfer(record(state.machine), request, { advisory: true })).toEqual({ manifest: 'local' });
  expect(state.local).toHaveBeenCalledWith(state.machine, request, undefined, { advisory: true });
  expect(state.post).not.toHaveBeenCalled();
});
it.each([400, 403, 404])('classifies permanent HTTP %s refusal without retrying the data', async (status) => {
  state.post.mockResolvedValue({ status }); await expect(requestHandoffTransfer(record(), request)).rejects.toBeInstanceOf(HandoffTransferRefused);
});
it.each([null, 'plain text', 42, {}])('classifies permanent HTTP 400 refusal with non-diagnostic body %j as unknown', async (body) => {
  state.post.mockResolvedValue({ status: 400, body });
  const error = await requestHandoffTransfer(record(), request).catch((value) => value);
  expect(error).toBeInstanceOf(HandoffTransferRefused);
  expect((error as HandoffTransferRefused).diagnostic).toBe('unknown');
});
it.each([429, 500, 503])('retains resumable data on transient HTTP %s', async (status) => {
  state.post.mockResolvedValue({ status }); await expect(requestHandoffTransfer(record(), request)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
});
it('normalizes raw network transport errors to resumable HandoffTransferInterrupted', async () => {
  state.post.mockRejectedValue(new Error('ECONNRESET'));
  await expect(requestHandoffTransfer(record(), request)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
});
it('aborts a never-settling remote response at its total deadline', async () => {
  vi.useFakeTimers(); state.post.mockImplementation(() => new Promise(() => {}));
  const pending = expect(requestHandoffTransfer(record(), request)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
  await vi.advanceTimersByTimeAsync(HANDOFF_TRANSFER_TIMEOUT_MS + 1); await pending;
  expect(state.post.mock.calls[0][3].signal.aborted).toBe(true);
});
it('makes local admission or verification refusal terminal, while preserving local busy as resumable', async () => {
  state.local.mockRejectedValueOnce(new Error('private verification detail'));
  await expect(requestHandoffTransfer(record(state.machine), request)).rejects.toBeInstanceOf(HandoffTransferRefused);
  state.local.mockRejectedValueOnce(new HandoffTransferBusy());
  await expect(requestHandoffTransfer(record(state.machine), request)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
});
it('bounds a never-settling local sample too', async () => {
  vi.useFakeTimers(); state.local.mockImplementation(() => new Promise(() => {}));
  const pending = expect(requestHandoffTransfer(record(state.machine), request)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
  await vi.advanceTimersByTimeAsync(HANDOFF_TRANSFER_TIMEOUT_MS + 1); await pending;
  expect(state.post).not.toHaveBeenCalled();
});
it.each(['agreement_binding', 'lease_authority', 'peer_or_link', 'private/path secret'])('propagates only allowlisted HTTP refusal diagnostic %s', async (reason) => {
  state.post.mockResolvedValue({ status: 400, body: { error: 'handoff_transfer_refused', reason } });
  const error = await requestHandoffTransfer(record(), request).catch((value) => value);
  expect(error).toBeInstanceOf(HandoffTransferRefused);
  expect(error.message).toBe(`Handoff transfer refused: ${reason === 'private/path secret' ? 'unknown' : reason}.`);
});
it('propagates a tagged local refusal through the same diagnostic allowlist', async () => {
  const { tagHandoffTransferError } = await import('../../shared/handoff-transfer-diagnostics');
  state.local.mockRejectedValue(tagHandoffTransferError(new Error('private verification detail'), 'lease_config_generation'));
  const error = await requestHandoffTransfer(record(state.machine), request).catch((value) => value);
  expect(error.message).toBe('Handoff transfer refused: lease_config_generation.');
  expect(error.message).not.toContain('private');
});

it('reads and verifies an offered manifest matching the record summary', async () => {
  const f = validManifestFixture();
  state.post.mockResolvedValue({ status: 200, body: { manifest: f.manifest } });
  expect(await readHandoffTransferManifest(f.record)).toEqual(f.manifest);
});

it('rejects readHandoffTransferManifest when the handoff record has no manifest summary', async () => {
  await expect(readHandoffTransferManifest(record())).rejects.toThrow('prepared and offered again');
  expect(state.post).not.toHaveBeenCalled();
});

it.each([
  null,
  'string',
  [],
  Object.assign([], { manifest: {} }),
  {},
  { other: 1 },
  { manifest: {}, extra: true },
])('rejects malformed manifest envelope %j with hash_mismatch', async (body) => {
  const f = validManifestFixture();
  state.post.mockResolvedValue({ status: 200, body });
  await expect(readHandoffTransferManifest(f.record)).rejects.toMatchObject({ name: 'HandoffSnapshotError', code: 'hash_mismatch' });
});

it('rejects manifest whose summary or canonical sha256 disagrees with the offered record', async () => {
  const f = validManifestFixture();
  state.post.mockResolvedValue({ status: 200, body: { manifest: f.manifest } });

  // Mismatched sha256
  await expect(readHandoffTransferManifest({ ...f.record, manifest: { ...f.record.manifest!, sha256: 'f'.repeat(64) } }))
    .rejects.toBeInstanceOf(HandoffSnapshotError);

  // Mismatched totalBytes
  await expect(readHandoffTransferManifest({ ...f.record, manifest: { ...f.record.manifest!, totalBytes: 999 } }))
    .rejects.toMatchObject({ code: 'hash_mismatch' });

  // Mismatched fileCount
  await expect(readHandoffTransferManifest({ ...f.record, manifest: { ...f.record.manifest!, fileCount: 2 } }))
    .rejects.toMatchObject({ code: 'hash_mismatch' });

  // Forged manifest_sha256 matching record.manifest.sha256 but NOT canonical manifest digest
  const forged = { ...f.manifest, manifest_sha256: 'e'.repeat(64) };
  state.post.mockResolvedValue({ status: 200, body: { manifest: forged } });
  await expect(readHandoffTransferManifest({ ...f.record, manifest: { ...f.record.manifest!, sha256: 'e'.repeat(64) } }))
    .rejects.toMatchObject({ code: 'hash_mismatch' });
});
