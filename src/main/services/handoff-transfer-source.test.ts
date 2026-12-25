import { createHash, randomUUID } from 'crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { Handoff } from '../../shared/handoffs';
import { HANDOFF_TRANSFER_DEFAULTS, type HandoffWorktreeManifest } from '../../shared/handoff-manifest';
import { HANDOFF_CHUNK_BYTES, HandoffTransferBusy } from '../../shared/handoff-transfer';
import { handoffTransferDiagnostic, tagHandoffTransferError } from '../../shared/handoff-transfer-diagnostics';
import type { HandoffSecretPolicy } from './handoff-secret-settings';
import { HandoffTransferSource, type HandoffTransferSourceOptions } from './handoff-transfer-source';

const machine = Array(16).fill('ab').join(':');
const peer = Array(16).fill('cd').join(':');
const peerWith = (hex: string) => Array(16).fill(hex).join(':');

function makeRecord(overrides: Partial<Handoff> = {}, bytes = Buffer.alloc(600 * 1024, 17)) {
  const manifest: HandoffWorktreeManifest = {
    v: 1,
    repo: { branch: 'main', base: 'a'.repeat(40), remote: null },
    include: { tracked_changes: true, untracked: true, ignored: [] },
    exclude: [],
    files: [{ path: 'large.bin', size: bytes.length, mode: '100644', sha256: createHash('sha256').update(bytes).digest('hex') }],
    deletions: [],
    total_bytes: bytes.length,
    manifest_sha256: 'b'.repeat(64),
  };
  const receiver = { machine: peer, agentId: 'receiver' };
  const record: Handoff = {
    schemaVersion: 1,
    id: randomUUID(),
    from: { machine, agentId: 'sender' },
    to: receiver,
    mode: 'worktree',
    task: { title: 'Continue', brief: 'Do the work' },
    manifest: { fileCount: 1, totalBytes: bytes.length, sha256: manifest.manifest_sha256 },
    state: 'accepted',
    acceptance: { by: receiver, target: receiver },
    history: [],
    version: 2,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
  return { record, manifest, bytes };
}

function fixture(overrides: Partial<Handoff> = {}) {
  const { record, manifest, bytes } = makeRecord(overrides);
  const prepared: { snapshot: { root: string; manifest: HandoffWorktreeManifest }; source: { bounds: typeof HANDOFF_TRANSFER_DEFAULTS; secretPolicy?: HandoffSecretPolicy } } = {
    snapshot: { root: 'private-staging', manifest },
    source: { bounds: HANDOFF_TRANSFER_DEFAULTS },
  };
  const descriptor = {
    size: bytes.length,
    read: vi.fn(async (offset: number, maximum: number) => bytes.subarray(offset, offset + maximum)),
    close: vi.fn(async () => {}),
  };
  const options: HandoffTransferSourceOptions = {
    machine,
    record: (id) => (id === record.id ? record : undefined),
    authorize: vi.fn(async () => {}),
    prepared: vi.fn(async () => prepared),
    verify: vi.fn(async () => prepared.snapshot),
    open: vi.fn(async () => descriptor),
    timeoutMs: 5_000,
  };
  const service = new HandoffTransferSource(options);
  return { service, options, descriptor, bytes, manifest, record, prepared };
}

afterEach(() => { vi.useRealTimers(); });

it('resumes an artifact larger than 512 KiB in independently hashed bounded chunks and clears its timer', async () => {
  vi.useFakeTimers();
  const f = fixture(); const chunks: Buffer[] = [];
  expect(await f.service.receive(peer, { op: 'manifest', id: f.record.id })).toEqual({ manifest: f.manifest });
  expect(vi.getTimerCount()).toBe(0);
  for (let offset = 0; offset < f.bytes.length; offset += HANDOFF_CHUNK_BYTES) {
    const reply = await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset });
    if (!('data' in reply)) throw new Error('Missing chunk');
    const bytes = Buffer.from(reply.data, 'base64'); chunks.push(bytes);
    expect(bytes.length).toBeLessThanOrEqual(HANDOFF_CHUNK_BYTES); expect(reply.offset).toBe(offset);
    expect(reply.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(reply.eof).toBe(offset + bytes.length === f.bytes.length);
  }
  expect(Buffer.concat(chunks).equals(f.bytes)).toBe(true); expect(f.options.verify).toHaveBeenCalledTimes(1); expect(f.options.open).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await f.service.close(); await Promise.resolve(); expect(f.descriptor.close).toHaveBeenCalled();
});

it('permits only the addressed machine, enforces states/acceptance, and tags exact refusal diagnostics', async () => {
  const f = fixture();
  // record_missing
  const missingErr = await f.service.receive(peer, { op: 'manifest', id: randomUUID() }).catch(e => e);
  expect(handoffTransferDiagnostic(missingErr)).toBe('record_missing');

  // record_identity: wrong peer, wrong source machine, wrong record.id, missing manifest
  const wrongPeerErr = await f.service.receive(machine, { op: 'manifest', id: f.record.id }).catch(e => e);
  expect(wrongPeerErr.message).toContain('unavailable');
  expect(handoffTransferDiagnostic(wrongPeerErr)).toBe('record_identity');
  expect(f.options.prepared).not.toHaveBeenCalled();

  const origFrom = f.record.from.machine;
  f.record.from = { ...f.record.from, machine: peer };
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'manifest', id: f.record.id }).catch(e => e))).toBe('record_identity');
  f.record.from = { ...f.record.from, machine: origFrom };

  const savedManifest = f.record.manifest;
  delete f.record.manifest;
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'manifest', id: f.record.id }).catch(e => e))).toBe('record_identity');
  f.record.manifest = savedManifest;

  const wrongIdSource = new HandoffTransferSource({ ...f.options, record: () => ({ ...f.record, id: randomUUID() }) });
  expect(handoffTransferDiagnostic(await wrongIdSource.receive(peer, { op: 'manifest', id: f.record.id }).catch(e => e))).toBe('record_identity');

  // record_state: disallowed terminal state
  f.record.state = 'cancelled';
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'manifest', id: f.record.id }).catch(e => e))).toBe('record_state');

  // acceptance: offered allows manifest but rejects read; accepted without acceptance rejects read
  f.record.state = 'offered';
  const savedAcceptance = f.record.acceptance;
  delete f.record.acceptance;
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }).catch(e => e))).toBe('acceptance');
  expect(f.options.open).not.toHaveBeenCalled();
  expect(await f.service.receive(peer, { op: 'manifest', id: f.record.id })).toEqual({ manifest: f.manifest });

  f.record.state = 'accepted';
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }).catch(e => e))).toBe('acceptance');
  f.record.acceptance = savedAcceptance;

  // offered WITH acceptance still rejects read (state must be accepted or transferring)
  f.record.state = 'offered';
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }).catch(e => e))).toBe('acceptance');

  // transferring state permits both manifest and read; missing acceptance in transferring reports 'acceptance', not 'record_state'
  f.record.state = 'transferring';
  delete f.record.acceptance;
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }).catch(e => e))).toBe('acceptance');
  f.record.acceptance = savedAcceptance;
  expect(await f.service.receive(peer, { op: 'manifest', id: f.record.id })).toEqual({ manifest: f.manifest });
  expect(await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 })).toMatchObject({ offset: 0 });
  // binding drift during read in transferring state reports 'agreement_binding', not 'acceptance'
  vi.mocked(f.options.authorize).mockImplementationOnce(async () => {
    f.record.manifest = { ...f.record.manifest!, totalBytes: 999 };
  });
  expect(handoffTransferDiagnostic(await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }).catch(e => e))).toBe('agreement_binding');
  await f.service.close();
});

it('binds immutable agreement fields (including via routing and acceptance on reads) and detects entry binding drift', async () => {
  // 1. Agreement binding drift during authorize() on manifest (via routing)
  const fVia = fixture({ to: { machine: peer, via: 'dispatcher' }, state: 'offered', acceptance: undefined });
  vi.mocked(fVia.options.authorize).mockImplementationOnce(async () => {
    fVia.record.to = { machine: peer, via: 'changed-via' as 'dispatcher' };
  });
  const viaErr = await fVia.service.receive(peer, { op: 'manifest', id: fVia.record.id }).catch(e => e);
  expect(handoffTransferDiagnostic(viaErr)).toBe('agreement_binding');

  // 1b. Agreement binding drift during authorize() on manifest (agentId routing)
  const fAgent = fixture();
  vi.mocked(fAgent.options.authorize).mockImplementationOnce(async () => {
    fAgent.record.to = { machine: peer, agentId: 'different-agent' };
  });
  expect(handoffTransferDiagnostic(await fAgent.service.receive(peer, { op: 'manifest', id: fAgent.record.id }).catch(e => e))).toBe('agreement_binding');

  // 2. Acceptance target binding drift during read authorize()
  const fRead = fixture();
  vi.mocked(fRead.options.authorize).mockImplementationOnce(async () => {
    fRead.record.acceptance = { ...fRead.record.acceptance!, target: { machine: peer, agentId: 'other-receiver' } };
  });
  const accErr = await fRead.service.receive(peer, { op: 'read', id: fRead.record.id, file: 0, offset: 0 }).catch(e => e);
  expect(handoffTransferDiagnostic(accErr)).toBe('agreement_binding');

  // 3. Cached entry binding mismatch across requests -> entry_binding & invalidates old entry
  const fEntry = fixture();
  await fEntry.service.receive(peer, { op: 'read', id: fEntry.record.id, file: 0, offset: 0 });
  fEntry.record.manifest = { ...fEntry.record.manifest!, sha256: 'f'.repeat(64) };
  const entryErr = await fEntry.service.receive(peer, { op: 'manifest', id: fEntry.record.id }).catch(e => e);
  expect(handoffTransferDiagnostic(entryErr)).toBe('entry_binding');
  await Promise.resolve();
  expect(fEntry.descriptor.close).toHaveBeenCalled();

  // 4. sender_authorization diagnostic when authorize rejects
  const fAuth = fixture();
  vi.mocked(fAuth.options.authorize).mockRejectedValueOnce(new Error('denied'));
  expect(handoffTransferDiagnostic(await fAuth.service.receive(peer, { op: 'manifest', id: fAuth.record.id }).catch(e => e))).toBe('sender_authorization');
});

it('rescans the complete source before exposing any artifact bytes and tags prepared_source only on untagged errors', async () => {
  const f = fixture(); vi.mocked(f.options.verify!).mockRejectedValue(new Error('blocked'));
  await expect(f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 })).rejects.toThrow('blocked');
  expect(f.options.open).not.toHaveBeenCalled(); expect(f.descriptor.read).not.toHaveBeenCalled();

  // Untagged prepared() failure gets tagged prepared_source
  const fPrep = fixture();
  vi.mocked(fPrep.options.prepared).mockRejectedValueOnce(new Error('boom'));
  expect(handoffTransferDiagnostic(await fPrep.service.receive(peer, { op: 'manifest', id: fPrep.record.id }).catch(e => e))).toBe('prepared_source');

  // Pre-tagged prepared() failure preserves its original diagnostic
  vi.mocked(fPrep.options.prepared).mockRejectedValueOnce(tagHandoffTransferError(new Error('lease gone'), 'lease_authority'));
  expect(handoffTransferDiagnostic(await fPrep.service.receive(peer, { op: 'manifest', id: fPrep.record.id }).catch(e => e))).toBe('lease_authority');
});

it('enforces authority lease, secretPolicy, and beforeRead fences across prepare, verify, open, and read', async () => {
  const f = fixture();
  const check = vi.fn();
  const dispose = vi.fn();
  f.options.authority = vi.fn(() => ({ check, dispose }));
  const assertCurrent = vi.fn();
  f.prepared.source.secretPolicy = { assertCurrent } as unknown as HandoffSecretPolicy;

  // Verify passes secretPolicy and calls fence()
  vi.mocked(f.options.verify!).mockImplementationOnce(async (_root, _m, _s, _b, policyOpts, onProgress) => {
    expect(policyOpts).toEqual({ policy: f.prepared.source.secretPolicy, handoffId: f.record.id, side: 'sender' });
    onProgress?.();
    return f.prepared.snapshot;
  });
  const beforeRead = vi.fn();
  await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }, beforeRead);
  expect(check).toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(assertCurrent).toHaveBeenCalled();
  expect(beforeRead).toHaveBeenCalled();

  // secretPolicy failure during subsequent read is tagged secret_policy and disposes authority
  assertCurrent.mockImplementationOnce(() => { throw new Error('policy updated'); });
  const policyErr = await f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 }).catch(e => e);
  expect(handoffTransferDiagnostic(policyErr)).toBe('secret_policy');
  expect(dispose).toHaveBeenCalledTimes(2);

  // authority.check() failure stops before read and still disposes
  check.mockImplementationOnce(() => { throw new Error('lease revoked'); });
  await expect(f.service.receive(peer, { op: 'manifest', id: f.record.id })).rejects.toThrow('lease revoked');
  expect(dispose).toHaveBeenCalledTimes(3);

  // beforeRead failure stops before open/read
  const f2 = fixture();
  await expect(f2.service.receive(peer, { op: 'manifest', id: f2.record.id }, () => { throw new Error('caller_fence'); })).rejects.toThrow('caller_fence');
  expect(f2.options.prepared).not.toHaveBeenCalled();

  // beforeRead failure right after prepared() stops before verify()
  const f3 = fixture();
  let calls = 0;
  await expect(f3.service.receive(peer, { op: 'manifest', id: f3.record.id }, () => { if (++calls === 2) throw new Error('post_prepared'); })).rejects.toThrow('post_prepared');
  expect(f3.options.verify).not.toHaveBeenCalled();

  // Policy failure inside verify's pre-fence prevents verify from running
  const f4 = fixture();
  f4.prepared.source.secretPolicy = { assertCurrent: () => { throw new Error('policy_pre_verify'); } } as unknown as HandoffSecretPolicy;
  await expect(f4.service.receive(peer, { op: 'manifest', id: f4.record.id })).rejects.toThrow('policy_pre_verify');
  expect(f4.options.verify).not.toHaveBeenCalled();

  // Verify passes undefined when no secretPolicy is configured
  const fNoPol = fixture();
  await fNoPol.service.receive(peer, { op: 'manifest', id: fNoPol.record.id });
  expect(fNoPol.options.verify).toHaveBeenCalledWith(
    fNoPol.prepared.snapshot.root, fNoPol.manifest, fNoPol.record.manifest, HANDOFF_TRANSFER_DEFAULTS, undefined, expect.any(Function),
  );

  // Revoking authorize() during prepared() stops before returning manifest (assertCurrent after entry.source)
  const fRevokePrep = fixture();
  vi.mocked(fRevokePrep.options.prepared).mockImplementationOnce(async () => {
    vi.mocked(fRevokePrep.options.authorize).mockRejectedValueOnce(new Error('revoked_after_prepare'));
    return fRevokePrep.prepared;
  });
  expect(handoffTransferDiagnostic(await fRevokePrep.service.receive(peer, { op: 'manifest', id: fRevokePrep.record.id }).catch(e => e))).toBe('sender_authorization');

  // Revoking beforeRead right before open prevents open from running, and right before read prevents read from running
  const fFenceOpen = fixture();
  let openGateCalls = 0;
  await expect(fFenceOpen.service.receive(peer, { op: 'read', id: fFenceOpen.record.id, file: 0, offset: 0 }, () => {
    // 1: before entry, 2: after prepared, 3: pre-verify fence, 4: post-verify fence, 5: assertCurrent pre, 6: assertCurrent post, 7: pre-open
    if (++openGateCalls === 7) throw new Error('stop_before_open');
  })).rejects.toThrow('stop_before_open');
  expect(fFenceOpen.options.open).not.toHaveBeenCalled();

  const fFenceRead = fixture();
  await fFenceRead.service.receive(peer, { op: 'read', id: fFenceRead.record.id, file: 0, offset: 0 });
  let readGateCalls = 0;
  fFenceRead.descriptor.read.mockClear();
  await expect(fFenceRead.service.receive(peer, { op: 'read', id: fFenceRead.record.id, file: 0, offset: 0 }, () => {
    // Cached entry + open descriptor: 1: before entry, 2: assertCurrent pre, 3: assertCurrent post, 4: pre-read
    if (++readGateCalls === 4) throw new Error('stop_before_read');
  })).rejects.toThrow('stop_before_read');
  expect(fFenceRead.descriptor.read).not.toHaveBeenCalled();

  // Policy failure right after verify() prevents returning manifest
  const f5 = fixture();
  let policyChecks = 0;
  f5.prepared.source.secretPolicy = { assertCurrent: () => { if (++policyChecks === 2) throw new Error('policy_post_verify'); } } as unknown as HandoffSecretPolicy;
  await expect(f5.service.receive(peer, { op: 'manifest', id: f5.record.id })).rejects.toThrow('policy_post_verify');
});

it('switches files cleanly by closing the previous descriptor, and close(id) only invalidates the named entry', async () => {
  const r1 = makeRecord();
  const r2 = makeRecord();
  const map = new Map([[r1.record.id, r1], [r2.record.id, r2]]);
  const descriptors: { close: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn>; size: number }[] = [];
  const service = new HandoffTransferSource({
    machine,
    record: (id) => map.get(id)?.record,
    authorize: vi.fn(async () => {}),
    prepared: vi.fn(async (rec) => ({ snapshot: { root: 's', manifest: map.get(rec.id)!.manifest }, source: { bounds: HANDOFF_TRANSFER_DEFAULTS } })),
    verify: vi.fn(async (_root, manifest) => ({ root: 's', manifest })),
    open: vi.fn(async ({ snapshot, authorize }) => {
      await authorize();
      const d = { size: snapshot.manifest.total_bytes, read: vi.fn(async () => Buffer.from('x')), close: vi.fn(async () => {}) };
      descriptors.push(d);
      return d;
    }),
  });

  await service.receive(peer, { op: 'read', id: r1.record.id, file: 0, offset: 0 });
  await service.receive(peer, { op: 'read', id: r2.record.id, file: 0, offset: 0 });
  expect(descriptors).toHaveLength(2);

  // Switching r1 to file 1 must close r1's file 0 descriptor first.
  await service.receive(peer, { op: 'read', id: r1.record.id, file: 1, offset: 0 });
  expect(descriptors[0].close).toHaveBeenCalledTimes(1);
  expect(descriptors[1].close).not.toHaveBeenCalled();

  // Targeted close(r1) must close only r1's open descriptor and leave r2 open.
  await service.close(r1.record.id);
  expect(descriptors[2].close).toHaveBeenCalledTimes(1);
  expect(descriptors[1].close).not.toHaveBeenCalled();

  await service.close();
  expect(descriptors[1].close).toHaveBeenCalledTimes(1);
});

it('rejects entry closed mid-verify or mid-open and detects entry_expired', async () => {
  // Closed while verify is awaiting -> rejects with entry_expired
  const f1 = fixture();
  let finishVerify!: () => void;
  let markVerifyStarted!: () => void;
  const verifyStarted = new Promise<void>(resolve => { markVerifyStarted = resolve; });
  vi.mocked(f1.options.verify!).mockImplementationOnce(() => {
    markVerifyStarted();
    return new Promise(resolve => { finishVerify = () => resolve(f1.prepared.snapshot); });
  });
  const p1 = f1.service.receive(peer, { op: 'manifest', id: f1.record.id });
  await verifyStarted;
  await f1.service.close(f1.record.id);
  finishVerify();
  const err1 = await p1.catch(e => e);
  expect(err1.message).toContain('expired');
  expect(handoffTransferDiagnostic(err1)).toBe('entry_expired');

  // Closed right after open's beforeOpen passes, inside open's authorize callback -> expired
  const f2 = fixture();
  vi.mocked(f2.options.open!).mockImplementationOnce(async ({ authorize }) => {
    await f2.service.close(f2.record.id);
    await authorize();
    return f2.descriptor;
  });
  await expect(f2.service.receive(peer, { op: 'read', id: f2.record.id, file: 0, offset: 0 })).rejects.toThrow('expired');

  // Closed right after open resolves (before caching) -> closes descriptor and throws entry_expired
  const f3 = fixture();
  vi.mocked(f3.options.open!).mockImplementationOnce(async () => {
    await f3.service.close(f3.record.id);
    return f3.descriptor;
  });
  const err3 = await f3.service.receive(peer, { op: 'read', id: f3.record.id, file: 0, offset: 0 }).catch(e => e);
  expect(err3.message).toContain('expired');
  expect(handoffTransferDiagnostic(err3)).toBe('entry_expired');
  expect(f3.descriptor.close).toHaveBeenCalledTimes(1);

  // Entry closed while cached before reading: next read fails with entry_expired before read() runs
  const f4 = fixture();
  await f4.service.receive(peer, { op: 'read', id: f4.record.id, file: 0, offset: 0 });
  vi.mocked(f4.options.authorize).mockImplementationOnce(async () => { await f4.service.close(f4.record.id); });
  // The closed entry is re-created after authorize, so instead close it on the 2nd authorize (inside assertCurrent after entry was fetched)
  const f5 = fixture();
  await f5.service.receive(peer, { op: 'manifest', id: f5.record.id });
  let authN = 0;
  vi.mocked(f5.options.authorize).mockImplementation(async () => { if (++authN === 2) await f5.service.close(f5.record.id); });
  const err5 = await f5.service.receive(peer, { op: 'manifest', id: f5.record.id }).catch(e => e);
  expect(handoffTransferDiagnostic(err5)).toBe('entry_expired');
});

it('evicts entries strictly after 5 minutes of idle time and enforces the 8-entry and 8-global-request caps', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const records = Array.from({ length: 9 }, () => makeRecord());
  const byId = new Map(records.map(r => [r.record.id, r]));
  const preparedSpy = vi.fn(async (rec: Handoff) => ({ snapshot: { root: 's', manifest: byId.get(rec.id)!.manifest }, source: { bounds: HANDOFF_TRANSFER_DEFAULTS } }));
  const service = new HandoffTransferSource({
    machine,
    record: (id) => byId.get(id)?.record,
    authorize: vi.fn(async () => {}),
    prepared: preparedSpy,
    verify: vi.fn(async (_root, manifest) => ({ root: 's', manifest })),
    open: vi.fn(async () => ({ size: 1, read: vi.fn(async () => Buffer.from('a')), close: vi.fn(async () => {}) })),
    timeoutMs: 5_000,
  });

  // Fill 8 cache entries (exact boundary 8 succeeds; 9th rejects HandoffTransferBusy)
  for (let i = 0; i < 8; i++) {
    await service.receive(peer, { op: 'manifest', id: records[i].record.id });
  }
  await expect(service.receive(peer, { op: 'manifest', id: records[8].record.id })).rejects.toBeInstanceOf(HandoffTransferBusy);

  // At exactly 5 * 60_000 ms, entries are NOT yet evicted (> not >=)
  vi.advanceTimersByTime(5 * 60_000);
  await expect(service.receive(peer, { op: 'manifest', id: records[8].record.id })).rejects.toBeInstanceOf(HandoffTransferBusy);

  // At 5 * 60_000 + 1 ms, all 8 idle entries are evicted and the 9th succeeds!
  vi.advanceTimersByTime(1);
  await expect(service.receive(peer, { op: 'manifest', id: records[8].record.id })).resolves.toEqual({ manifest: records[8].manifest });
  await service.close();
});

it('enforces the global 8-request concurrency cap and keeps per-peer slot count accurate when 1 of 2 requests finishes', async () => {
  const peerRecords = Array.from({ length: 5 }, (_, i) => {
    const p = peerWith((0x10 + i).toString(16));
    return { p, ...makeRecord({ to: { machine: p, agentId: 'r' }, acceptance: { by: { machine: p, agentId: 'r' }, target: { machine: p, agentId: 'r' } } }) };
  });
  const byId = new Map(peerRecords.map(r => [r.record.id, r]));
  const pendingAuth: { peer: string; resolve: () => void }[] = [];
  let autoResolvePeer0 = false;
  let autoResolveAll = false;
  const service = new HandoffTransferSource({
    machine,
    record: (id) => byId.get(id)?.record,
    authorize: (_rec, p) => {
      if (autoResolveAll || (autoResolvePeer0 && p === peerRecords[0].p)) return Promise.resolve();
      return new Promise<void>(resolve => { pendingAuth.push({ peer: p, resolve }); });
    },
    prepared: async (rec) => ({ snapshot: { root: 's', manifest: byId.get(rec.id)!.manifest }, source: { bounds: HANDOFF_TRANSFER_DEFAULTS } }),
    verify: async (_root, manifest) => ({ root: 's', manifest: manifest as HandoffWorktreeManifest }),
    timeoutMs: 5_000,
  });

  // Start 2 requests per peer for 4 peers = 8 concurrent global requests.
  const inflight: Promise<unknown>[] = [];
  for (let i = 0; i < 4; i++) {
    inflight.push(service.receive(peerRecords[i].p, { op: 'manifest', id: peerRecords[i].record.id }));
    inflight.push(service.receive(peerRecords[i].p, { op: 'manifest', id: peerRecords[i].record.id }));
  }
  // 9th global request (even from a brand-new 5th peer) must fail with HandoffTransferBusy.
  await expect(service.receive(peerRecords[4].p, { op: 'manifest', id: peerRecords[4].record.id })).rejects.toBeInstanceOf(HandoffTransferBusy);

  // Release ONLY the first of peer 0's 2 requests so peer 0 drops from 2 -> 1 (leaving the 2nd still blocked!).
  autoResolvePeer0 = true;
  pendingAuth.shift()!.resolve();
  await inflight[0];
  autoResolvePeer0 = false;

  // Peer 0 now has 1 active request: 1 more for peer 0 is admitted (reaching 2), then another must be busy!
  const peer0Next = service.receive(peerRecords[0].p, { op: 'manifest', id: peerRecords[0].record.id });
  await expect(service.receive(peerRecords[0].p, { op: 'manifest', id: peerRecords[0].record.id })).rejects.toBeInstanceOf(HandoffTransferBusy);

  // Unblock all remaining pending authorizes cleanly.
  autoResolveAll = true;
  for (const item of pendingAuth.splice(0)) item.resolve();
  await Promise.all([...inflight.slice(1), peer0Next]);
  await service.close();
});

it('rechecks authority after reading and emits no chunk if consent changed', async () => {
  const f = fixture();
  f.descriptor.read.mockImplementation(async () => { vi.mocked(f.options.authorize).mockRejectedValue(new Error('revoked')); return f.bytes.subarray(0, 1); });
  await expect(f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 })).rejects.toThrow('revoked');
  await Promise.resolve(); expect(f.descriptor.close).toHaveBeenCalled();
});

it('expires a never-settling sampler without retaining or overwriting a fresh cache entry', async () => {
  vi.useFakeTimers(); const f = fixture(); f.options.timeoutMs = 50;
  vi.mocked(f.options.prepared).mockImplementationOnce(() => new Promise(() => {}));
  const pending = expect(f.service.receive(peer, { op: 'manifest', id: f.record.id })).rejects.toThrow('deadline');
  await vi.advanceTimersByTimeAsync(51); await pending;
  expect(await f.service.receive(peer, { op: 'manifest', id: f.record.id })).toEqual({ manifest: f.manifest });
  expect(f.options.prepared).toHaveBeenCalledTimes(2); await f.service.close();
});

it('closes a descriptor that opens after its deadline rather than caching it', async () => {
  vi.useFakeTimers(); const f = fixture(); f.options.timeoutMs = 50; let release!: (value: typeof f.descriptor) => void;
  vi.mocked(f.options.open!).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const pending = expect(f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 })).rejects.toThrow('deadline');
  await vi.advanceTimersByTimeAsync(51); await pending;
  release(f.descriptor); await vi.advanceTimersByTimeAsync(0);
  expect(f.descriptor.close).toHaveBeenCalledTimes(1); expect(f.descriptor.read).not.toHaveBeenCalled();
  expect(await f.service.receive(peer, { op: 'manifest', id: f.record.id })).toEqual({ manifest: f.manifest });
  expect(f.options.prepared).toHaveBeenCalledTimes(2); await f.service.close();
});

it('keeps the total deadline when closing a failed descriptor never settles', async () => {
  vi.useFakeTimers(); const f = fixture(); f.options.timeoutMs = 50;
  f.descriptor.read.mockRejectedValue(new Error('read failed'));
  f.descriptor.close.mockImplementation(() => new Promise(() => {}));
  const pending = expect(f.service.receive(peer, { op: 'read', id: f.record.id, file: 0, offset: 0 })).rejects.toThrow('read failed');
  await vi.advanceTimersByTimeAsync(51); await pending;
  expect(await f.service.receive(peer, { op: 'manifest', id: f.record.id })).toEqual({ manifest: f.manifest });
  await f.service.close();
});

it('P6 retains a timed-out request slot until its actual service work settles', async () => {
  vi.useFakeTimers(); const f = fixture(); f.options.timeoutMs = 50;
  vi.mocked(f.options.prepared!).mockImplementation(() => new Promise(() => {}));
  for (let i = 0; i < 2; i++) {
    const result = f.service.receive(peer, { op: 'manifest', id: f.record.id }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(51); expect((await result).message).toContain('deadline');
  }
  const third = f.service.receive(peer, { op: 'manifest', id: f.record.id }).catch((error) => error);
  await vi.advanceTimersByTimeAsync(51);
  expect((await third).constructor.name).toBe('HandoffTransferBusy');
  expect(f.options.prepared).toHaveBeenCalledTimes(2);
  await f.service.close();
});
