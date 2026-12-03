/** Actual disposable file/journal/save pipeline; remote transport and native human choices are inert. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
const fixture = vi.hoisted(() => ({ root: '', deny: vi.fn(() => { throw new Error('No external process in human artifact service fixture'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execFile: fixture.deny, execSync: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: {} }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, renameSync: vi.fn(actual.renameSync) }; });
import { HumanArtifactService, type ArtifactNetworkAuthority, type HumanArtifactOptions } from './handoff-artifact-service';
import { HandoffArtifactSelections } from './handoff-artifact-selections';
import { HandoffArtifactStore } from './handoff-artifact-store';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { artifactInspection, sealArtifactManifest } from './handoff-artifact-files';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_ROUTES, type HandoffArtifactOffer } from '../../shared/handoff-artifacts';
import { parseHandoffTransferRequest } from '../../shared/handoff-transfer';
import { HANDOFF_ARTIFACT_CHUNK_BYTES, HANDOFF_ARTIFACT_TRANSFER } from '../../shared/handoff-artifacts';
import { handoffArtifactZip } from '../../../test/fixtures/handoff-artifact-zip';
import { withSettingsSurface } from './settings-audit';

const A = Array(32).fill('aa').join(':'), B = Array(32).fill('bb').join(':');
let roots: { sent: string; received: string }, target: string, source: string, now: number, accepting: boolean, humanLive: boolean;
let owners: Map<string, string>, store: HandoffArtifactStore, service: HumanArtifactService, options: HumanArtifactOptions;
let remote: (route: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
let calls: Array<{ machine: string; route: string; body: Record<string, unknown> }>;
const document = { current() { if (!humanLive) throw new HandoffArtifactError('cancelled'); } };
const cap = { v: 2, accepts: true, perFileBytes: HANDOFF_ARTIFACT_LIMITS.perFileBytes, transfer: HANDOFF_ARTIFACT_TRANSFER };
beforeEach(async () => {
  fixture.root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'artifact-human-service-')));
  roots = { sent: path.join(fixture.root, 'sent'), received: path.join(fixture.root, 'received') }; target = path.join(fixture.root, 'chosen-folder'); source = path.join(fixture.root, 'sample.zip');
  await fs.promises.mkdir(roots.sent, { mode: 0o700 }); await fs.promises.mkdir(roots.received, { mode: 0o700 }); await fs.promises.mkdir(target);
  await fs.promises.writeFile(source, handoffArtifactZip()); now = 1000; accepting = true; humanLive = true; calls = [];
  owners = new Map([[A, 'saved-private-source-owner'], [B, 'saved-private-recipient-owner']]); store = new HandoffArtifactStore();
  remote = async (_route, body) => ({ status: 200, body: body.op === 'capabilities' ? cap : body.offer });
  options = { machine: A, name: () => 'Sender computer', currentApp() {}, incomingAllowed: () => accepting, roots: async () => roots,
    peerOwner: machine => owners.get(machine), store, now: () => now,
    captureTransport: (machine, humanCurrent, signal) => {
      const original = owners.get(machine);
      const current = () => { humanCurrent(); if (signal.aborted) throw new HandoffArtifactError('cancelled'); if (!original || owners.get(machine) !== original) throw new HandoffArtifactError('transport_retired'); };
      current(); return { machine, current, async post(route, body) {
        current(); calls.push({ machine, route, body: structuredClone(body) });
        try { const reply = await remote(route, body); current(); return reply; }
        catch (error) { if (error instanceof HandoffArtifactError) error.indeterminate = true; throw error; }
      } };
    } };
  service = new HumanArtifactService(options);
});
afterEach(async () => { vi.restoreAllMocks(); await fs.promises.rm(fixture.root, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });
const pick = () => service.pick(document, async () => source);
function barrier() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
function incoming(data = handoffArtifactZip(), name = 'sample.zip'): HandoffArtifactOffer {
  return { v: 1, kind: 'artifact', id: randomUUID(), createdAt: now, expiresAt: now + HANDOFF_ARTIFACT_LIMITS.retentionMs,
    from: { machine: A, actor: 'human', name: 'Sender computer' }, to: { machine: B }, state: 'offered',
    manifest: sealArtifactManifest({ v: 1, kind: 'artifact', file: { name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') }, inspection: artifactInspection(name, data, data.length) }) };
}
function receiver(data = handoffArtifactZip(), name = 'sample.zip') {
  service = new HumanArtifactService({ ...options, machine: B }); const offer = incoming(data, name);
  const authority: ArtifactNetworkAuthority = { machine: A, owner: owners.get(A)!, current() {} };
  remote = async (route, raw) => {
    expect(route).toBe(HANDOFF_ARTIFACT_ROUTES.transfer);
    const request = parseHandoffTransferRequest(raw); expect(request.id).toBe(offer.id);
    if (request.op === 'manifest') return { status: 200, body: { manifest: offer.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER } };
    const bytes = data.subarray(request.offset, request.offset + HANDOFF_ARTIFACT_CHUNK_BYTES);
    return { status: 200, body: { offset: request.offset, totalBytes: data.length, data: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'), eof: request.offset + bytes.length === data.length } };
  };
  return { offer, authority };
}
const prompts = () => ({ chooseFolder: vi.fn(async () => target), confirmOverwrite: vi.fn(async () => true) });

it('keeps selection local until explicit human offer and never converts inherited agent audit ALS into provenance', async () => {
  const selected = await pick(); expect(calls).toEqual([]);
  const offered = await withSettingsSurface('mcp', 'AMBIENT_AGENT_MUST_NOT_OWN_BYTES', () => service.offer(document, selected.reference, B));
  expect(calls.map(value => value.body.op)).toEqual(['capabilities', 'offer']);
  expect(offered.from).toEqual({ machine: A, actor: 'human', name: 'Sender computer' });
  expect(JSON.stringify(calls)).not.toContain('AMBIENT_AGENT'); expect(JSON.stringify(calls)).not.toContain(fixture.root);
  expect(JSON.stringify(await service.list(document))).not.toContain('saved-private-');
  expect(Object.keys(offered.from).sort()).toEqual(['actor', 'machine', 'name']);
});
it('never publishes a second offer for a spent reference, including after a lost first answer', async () => {
  const selected = await pick(); remote = async (_route, body) => {
    if (body.op === 'capabilities') return { status: 200, body: cap };
    const failure = new HandoffArtifactError('interrupted'); failure.indeterminate = true; throw failure;
  };
  await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ code: 'interrupted' });
  expect((await service.list(document))[0].offer.state).toBe('unknown');
  await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ code: 'refused' });
  expect(calls.map(value => value.body.op)).toEqual(['capabilities', 'offer']);
});
it('refuses a concurrent offer without another host probe or publication', async () => {
  const selected = await pick(), entered = barrier(), held = barrier();
  remote = async (_route, body) => { if (body.op === 'capabilities') { entered.release(); await held.promise; return { status: 200, body: cap }; } return { status: 200, body: body.offer }; };
  const first = service.offer(document, selected.reference, B);
  try { await entered.promise; await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ code: 'busy' }); held.release(); await first; }
  finally { held.release(); await Promise.allSettled([first]); }
  expect(calls.map(value => value.body.op)).toEqual(['capabilities', 'offer']);
});
it('refuses a copied other-window reference before any request', async () => {
  const selected = await pick();
  await expect(service.offer({ current() {} }, selected.reference, B)).rejects.toMatchObject({ code: 'refused' }); expect(calls).toEqual([]);
  await service.cancel(document, { reference: selected.reference });
});
it('cancels a held capability probe before offer publication and cleans the selected bytes', async () => {
  const selected = await pick(), entered = barrier(), held = barrier();
  remote = async () => { entered.release(); await held.promise; return { status: 200, body: cap }; };
  const work = service.offer(document, selected.reference, B), refused = expect(work).rejects.toMatchObject({ code: 'cancelled' });
  try { await entered.promise; await service.cancel(document, { reference: selected.reference }); held.release(); await refused; }
  finally { held.release(); await Promise.allSettled([work]); }
  expect(calls.map(value => value.body.op)).toEqual(['capabilities']); expect(await fs.promises.readdir(roots.sent)).toEqual([]);
});
it('serves only original frozen bytes to the bound recipient and retires their final publication witness', async () => {
  const selected = await pick(), offered = await service.offer(document, selected.reference, B);
  await fs.promises.writeFile(source, 'Changed user file after selection');
  const authority = { machine: B, owner: owners.get(B)!, current() {} };
  const reply = await service.transfer(authority, { op: 'read', id: offered.id, file: 0, offset: 0 });
  expect((reply.body as { data: string }).data).toBe(handoffArtifactZip().subarray(0, HANDOFF_ARTIFACT_CHUNK_BYTES).toString('base64'));
  owners.set(B, 'saved-repaired-recipient-owner'); expect(reply.current).toThrow('artifact_refused');
  await expect(service.transfer({ ...authority, owner: owners.get(B)! }, { op: 'manifest', id: offered.id })).rejects.toMatchObject({ code: 'refused' });
});
it('stores an incoming offer as metadata only, then saves one verified ZIP after local human folder/overwrite consent', async () => {
  const { offer, authority } = receiver(), native = prompts(); await service.network(authority, { op: 'offer', offer });
  expect(calls).toEqual([]); expect(native.chooseFolder).not.toHaveBeenCalled();
  await fs.promises.writeFile(path.join(target, 'sample.zip'), 'old human file');
  const result = await service.save(document, offer.id, native);
  expect(result).toMatchObject({ cleanupFailed: false, offer: { state: 'saved', result: { disposition: 'overwritten', sha256: offer.manifest.file.sha256 } } });
  expect(native.chooseFolder).toHaveBeenCalledOnce(); expect(native.confirmOverwrite).toHaveBeenCalledExactlyOnceWith('sample.zip');
  expect(createHash('sha256').update(await fs.promises.readFile(path.join(target, 'sample.zip'))).digest('hex')).toBe(offer.manifest.file.sha256);
  expect(await fs.promises.readdir(roots.received)).toEqual([]); const requests = calls.length;
  await expect(service.save(document, offer.id, native)).rejects.toMatchObject({ code: 'refused' }); expect(calls).toHaveLength(requests); expect(native.chooseFolder).toHaveBeenCalledOnce();
});
it('independently refuses forged-source secret bytes and auth-config paths without echoing matched values', async () => {
  const bytes = Buffer.from('-----BEGIN PRIVATE KEY-----\nPRIVATE_RECEIVER_SENTINEL'); const { offer, authority } = receiver(bytes, 'secret.txt');
  await service.network(authority, { op: 'offer', offer }); const native = prompts();
  const error = await service.save(document, offer.id, native).catch(value => value);
  expect(error).toMatchObject({ code: 'secret_blocked' }); expect(JSON.stringify(error)).not.toContain('PRIVATE_RECEIVER_SENTINEL'); expect(native.chooseFolder).not.toHaveBeenCalled(); expect(await fs.promises.readdir(roots.received)).toEqual([]);
  const blocked = incoming(Buffer.from([0, 0xff]), '.npmrc'); const before = calls.length;
  await expect(service.network(authority, { op: 'offer', offer: blocked })).rejects.toMatchObject({ code: 'secret_blocked' }); expect(calls).toHaveLength(before);
});
it('refuses the original paired owner after renewal during a late chunk before native destination review', async () => {
  const { offer, authority } = receiver(), native = prompts(); await service.network(authority, { op: 'offer', offer }); const previous = remote;
  remote = async (route, body) => { const reply = await previous(route, body); if (body.op === 'read') owners.set(A, 'saved-repaired-source-owner'); return reply; };
  await expect(service.save(document, offer.id, native)).rejects.toMatchObject({ code: 'refused' }); expect(native.chooseFolder).not.toHaveBeenCalled(); expect(await fs.promises.readdir(roots.received)).toEqual([]);
  await expect(service.network({ ...authority, owner: owners.get(A)! }, { op: 'status', id: offer.id })).rejects.toMatchObject({ code: 'refused' });
});
it('honors acceptance withdrawal through actual native save review and still accepts withdrawal of the prior offer', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  const native = { ...prompts(), chooseFolder: async () => { accepting = false; return target; } };
  await expect(service.save(document, offer.id, native)).rejects.toMatchObject({ code: 'refused' }); expect(await fs.promises.readdir(target)).toEqual([]);
  expect(await service.network(authority, { op: 'cancel', offer })).toMatchObject({ state: 'cancelled' });
});
it('stops a source cancellation before native-save intent with no final file and no revival by a duplicate offer', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer }); const entered = barrier(), held = barrier();
  const work = service.save(document, offer.id, { ...prompts(), chooseFolder: async () => { entered.release(); await held.promise; return target; } });
  const refused = expect(work).rejects.toThrow();
  try { await entered.promise; expect(await service.network(authority, { op: 'cancel', offer })).toMatchObject({ state: 'cancelled' }); held.release(); await refused; }
  finally { held.release(); await Promise.allSettled([work]); }
  expect(await fs.promises.readdir(target)).toEqual([]); expect(await service.network(authority, { op: 'offer', offer })).toMatchObject({ state: 'cancelled' });
});
it('keeps a post-dispatch save ambiguous and refuses both replay and a false cancellation after reopen', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer }); await fs.promises.writeFile(path.join(target, 'sample.zip'), 'old');
  const rename = (await vi.importActual<typeof import('fs')>('fs')).renameSync;
  vi.mocked(fs.renameSync).mockImplementation((from, to) => { rename(from, to); throw new Error('ambiguous after real native replacement'); });
  await expect(service.save(document, offer.id, prompts())).rejects.toMatchObject({ code: 'outcome_unknown' });
  expect(createHash('sha256').update(await fs.promises.readFile(path.join(target, 'sample.zip'))).digest('hex')).toBe(offer.manifest.file.sha256);
  expect((await service.list(document))[0].offer.state).toBe('unknown'); const count = calls.length;
  service = new HumanArtifactService({ ...options, machine: B, store: new HandoffArtifactStore() });
  await expect(service.save(document, offer.id, prompts())).rejects.toMatchObject({ code: 'refused' }); expect(calls).toHaveLength(count);
  expect(await service.network(authority, { op: 'cancel', offer })).toMatchObject({ state: 'unknown' });
});
it('refuses source findings and oversized selection with zero transport requests', async () => {
  await fs.promises.writeFile(source, '-----BEGIN PRIVATE KEY-----\nSYNTHETIC_VALUE');
  await expect(pick()).rejects.toMatchObject({ code: 'secret_blocked' }); expect(calls).toEqual([]);
  // NTFS does not promise a sparse extension; model the size on the small real file.
  const original = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, statOptions?: { bigint?: boolean }) => {
    const stat = original(file, statOptions as { bigint: true });
    return file === source && statOptions?.bigint ? new Proxy(stat, { get(target, key) { return key === 'size' ? BigInt(HANDOFF_ARTIFACT_LIMITS.perFileBytes) + 1n : Reflect.get(target, key); } }) : stat;
  }) as typeof fs.lstatSync);
  await expect(pick()).rejects.toMatchObject({ code: 'bounds_exceeded' }); expect(calls).toEqual([]); expect(await fs.promises.readdir(roots.sent)).toEqual([]);
});
it.each(['disabled', 'old-host'] as const)('retires the consumed human draft and releases private quota after a %s capability refusal with no offer', async kind => {
  const selected = await pick(); remote = async () => kind === 'disabled' ? { status: 200, body: { ...cap, accepts: false } } : { status: 404, body: { error: 'not_found' } };
  await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ code: kind === 'old-host' ? 'incompatible_peer' : 'refused', indeterminate: false, cleanupFailed: false });
  expect(calls.map(value => value.body.op)).toEqual(['capabilities']); expect(await fs.promises.readdir(roots.sent)).toEqual([]);
  await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ code: 'refused' }); expect(calls).toHaveLength(1);
  expect((await pick()).reference).not.toBe(selected.reference);
});
it('restores a committed source for the same saved recipient without reoffering and refuses its replacement owner', async () => {
  const selected = await pick(), offered = await service.offer(document, selected.reference, B), count = calls.length;
  service = new HumanArtifactService({ ...options, store: new HandoffArtifactStore() });
  const authority = { machine: B, owner: owners.get(B)!, current() {} };
  const reply = await service.transfer(authority, { op: 'read', id: offered.id, file: 0, offset: 0 });
  expect((reply.body as { data: string }).data).toBe(handoffArtifactZip().subarray(0, HANDOFF_ARTIFACT_CHUNK_BYTES).toString('base64')); expect(calls).toHaveLength(count);
  owners.set(B, 'replacement'); expect(reply.current).toThrow('artifact_refused');
  await expect(service.transfer({ ...authority, owner: 'replacement' }, { op: 'manifest', id: offered.id })).rejects.toMatchObject({ code: 'refused' });
});
it('resumes verified private partials only on a fresh explicit save under the same saved source and asks for a native destination after full verification', async () => {
  const data = handoffArtifactZip(HANDOFF_ARTIFACT_CHUNK_BYTES + 128);
  const { offer, authority } = receiver(data); await service.network(authority, { op: 'offer', offer });
  const original = remote, native = prompts(); let interrupted = false;
  remote = async (route, body) => {
    if (body.op === 'read' && body.offset === HANDOFF_ARTIFACT_CHUNK_BYTES && !interrupted) { interrupted = true; return { status: 503, body: {} }; }
    return original(route, body);
  };
  await expect(service.save(document, offer.id, native)).rejects.toMatchObject({ code: 'interrupted' }); expect(native.chooseFolder).not.toHaveBeenCalled(); expect(await fs.promises.readdir(target)).toEqual([]);
  const before = calls.length; expect((await service.save(document, offer.id, native)).offer.state).toBe('saved');
  const resumed = calls.slice(before).filter(value => value.body.op === 'read'); expect(resumed[0].body.offset).toBe(HANDOFF_ARTIFACT_CHUNK_BYTES);
  expect(native.chooseFolder).toHaveBeenCalledOnce(); expect(await fs.promises.readFile(path.join(target, 'sample.zip'))).toEqual(data);
});
it('reconciles a lost source answer only by explicit status and never silently republishes its offer', async () => {
  const selected = await pick(); let published!: unknown;
  remote = async (_route, raw) => {
    if (raw.op === 'capabilities') return { status: 200, body: cap };
    if (raw.op === 'offer') { published = raw.offer; const error = new HandoffArtifactError('interrupted'); error.indeterminate = true; throw error; }
    expect(raw.op).toBe('status'); return { status: 200, body: published };
  };
  await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ indeterminate: true });
  const [unknown] = await service.list(document); expect(unknown.offer.state).toBe('unknown'); expect(calls.map(value => value.body.op)).toEqual(['capabilities', 'offer']);
  expect((await service.list(document, unknown.offer.id))[0].offer.state).toBe('offered');
  expect(calls.map(value => value.body.op)).toEqual(['capabilities', 'offer', 'status']);
});

it('declines a pending received offer idempotently and exposes it only to the original sender', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  expect(await service.decline(document, offer.id)).toMatchObject({ offer: { state: 'declined' }, cleanupFailed: false });
  expect(await service.decline(document, offer.id)).toMatchObject({ offer: { state: 'declined' }, cleanupFailed: false });
  expect(await service.network(authority, { op: 'status', id: offer.id })).toMatchObject({ state: 'declined' });
  await expect(service.network({ ...authority, owner: 'replacement-owner' }, { op: 'status', id: offer.id })).rejects.toMatchObject({ code: 'refused' });
  await expect(service.save(document, offer.id, prompts())).rejects.toMatchObject({ code: 'refused' }); expect(calls).toEqual([]);
});
it('refuses decline during an active save and preserves the completed save', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  const entered = barrier(), held = barrier();
  const work = service.save(document, offer.id, { ...prompts(), chooseFolder: async () => { entered.release(); await held.promise; return target; } });
  try {
    await entered.promise; await expect(service.decline(document, offer.id)).rejects.toMatchObject({ code: 'busy' });
    held.release(); await work;
    await expect(service.decline(document, offer.id)).rejects.toMatchObject({ code: 'refused' });
    expect(store.get(offer.id)?.offer.state).toBe('saved');
  } finally { held.release(); await Promise.allSettled([work]); }
});
it('keeps unsafe staging and reports cleanup failure, then safely retries cleanup on repeat decline', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  const stage = path.join(roots.received, offer.id); await fs.promises.symlink(target, stage, 'dir');
  expect(await service.decline(document, offer.id)).toMatchObject({ offer: { state: 'declined' }, cleanupFailed: true });
  expect((await fs.promises.lstat(stage)).isSymbolicLink()).toBe(true);
  await fs.promises.unlink(stage);
  expect(await service.decline(document, offer.id)).toMatchObject({ offer: { state: 'declined' }, cleanupFailed: false });
});
it('rechecks the original owner at the durable decline transition', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  const transact = store.transact.bind(store);
  vi.spyOn(store, 'transact').mockImplementationOnce((id, current, change) => { owners.set(A, 'replacement-source-owner'); return transact(id, current, change); });
  await expect(service.decline(document, offer.id)).rejects.toMatchObject({ code: 'refused' });
  expect(store.get(offer.id)?.offer.state).toBe('offered');
});
it('preserves an unknown received save when decline is requested', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  await store.transact(offer.id, () => {}, old => ({ ...old!, offer: { ...old!.offer, state: 'unknown' } }));
  await expect(service.decline(document, offer.id)).rejects.toMatchObject({ code: 'refused' });
  expect(store.get(offer.id)?.offer.state).toBe('unknown');
});
it('discovers receiver decline only through explicit sender status and releases the frozen source', async () => {
  const selected = await pick(), offered = await service.offer(document, selected.reference, B);
  remote = async (_route, raw) => { expect(raw).toEqual({ op: 'status', id: offered.id }); return { status: 200, body: { ...offered, state: 'declined' } }; };
  expect((await service.list(document, offered.id))[0].offer.state).toBe('declined');
  expect(await fs.promises.readdir(roots.sent)).toEqual([]);
  expect(await fs.promises.readFile(source)).toEqual(handoffArtifactZip());
  expect(calls.map(value => value.body.op)).toEqual(['capabilities', 'offer', 'status']);
  await expect(service.decline(document, offered.id)).rejects.toMatchObject({ code: 'refused' });
});
it('excludes a save while decline is waiting on durable publication', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  const entered = barrier(), held = barrier(), transact = store.transact.bind(store);
  vi.spyOn(store, 'transact').mockImplementationOnce(async (id, current, change) => { entered.release(); await held.promise; return transact(id, current, change); });
  const work = service.decline(document, offer.id);
  try {
    await entered.promise;
    await expect(service.save(document, offer.id, prompts())).rejects.toMatchObject({ code: 'busy' });
    held.release(); expect(await work).toMatchObject({ offer: { state: 'declined' } });
    expect(calls).toEqual([]);
  } finally { held.release(); await Promise.allSettled([work]); }
});
it('keeps the sender source when a decline reply changes the original offer', async () => {
  const selected = await pick(), offered = await service.offer(document, selected.reference, B);
  remote = async () => ({ status: 200, body: { ...offered, state: 'declined', to: { machine: A } } });
  await expect(service.list(document, offered.id)).rejects.toMatchObject({ code: 'outcome_unknown' });
  expect(store.get(offered.id)?.offer.state).toBe('offered');
  expect(await fs.promises.readdir(roots.sent)).toEqual([offered.id]);
});

it('offers an agent-owned frozen file through the same route/journal and refuses reads after restart', async () => {
  const authority = { actor: 'agent' as const, name: 'File agent', current() {}, authorizeSource: vi.fn(async (_source: string) => {}) };
  const offer = await service.offerAgentFile(authority, source, B);
  expect(offer.from.actor).toBe('agent'); expect(calls.map(c => c.body.op)).toEqual(['capabilities', 'offer']);
  expect(authority.authorizeSource).toHaveBeenCalledWith(source);
  const remote = { machine: B, owner: owners.get(B)!, current() {} };
  const read = await service.transfer(remote, { op: 'read', id: offer.id, file: 0, offset: 0 });
  expect(Buffer.from((read.body as { data: string }).data, 'base64')).toEqual(handoffArtifactZip().subarray(0, HANDOFF_ARTIFACT_CHUNK_BYTES));
  service = new HumanArtifactService({ ...options, store: new HandoffArtifactStore() });
  await expect(service.transfer(remote, { op: 'manifest', id: offer.id })).rejects.toMatchObject({ code: 'refused' });
  expect((await service.list(document))[0].offer.from.actor).toBe('agent');
});
it.each(['agent', 'dispatcher'] as const)('keeps %s receipt human-only until folder choice and explicit overwrite', async actor => {
  const { offer, authority } = receiver(); offer.from.actor = actor;
  await service.network(authority, { op: 'offer', offer });
  expect(calls).toEqual([]); expect(await fs.promises.readdir(target)).toEqual([]);
  await fs.promises.writeFile(path.join(target, 'sample.zip'), 'Original');
  const choices = prompts(); choices.confirmOverwrite.mockResolvedValue(false);
  await expect(service.save(document, offer.id, choices)).rejects.toMatchObject({ code: 'cancelled' });
  expect(choices.chooseFolder).toHaveBeenCalledOnce(); expect(choices.confirmOverwrite).toHaveBeenCalledOnce();
  expect(await fs.promises.readFile(path.join(target, 'sample.zip'), 'utf8')).toBe('Original');
  const saved = await service.save(document, offer.id, prompts()); expect(saved.offer.from.actor).toBe(actor);
  expect(saved.offer.result).toMatchObject({ disposition: 'overwritten', sha256: offer.manifest.file.sha256 });
  expect(await fs.promises.readFile(path.join(target, 'sample.zip'))).toEqual(handoffArtifactZip());
});
it('independently refuses agent-origin raw-byte secrets at the receiver before folder review', async () => {
  const { offer, authority } = receiver(Buffer.from('-----BEGIN PRIVATE KEY-----\nSYNTHETIC'), 'harmless.zip'); offer.from.actor = 'agent';
  await service.network(authority, { op: 'offer', offer }); const choices = prompts();
  await expect(service.save(document, offer.id, choices)).rejects.toMatchObject({ code: 'secret_blocked' });
  expect(choices.chooseFolder).not.toHaveBeenCalled(); expect(await fs.promises.readdir(target)).toEqual([]);
});

it.each([
  { v: 1, accepts: true, perFileBytes: 256 * 1024 ** 2 },
  { ...cap, transfer: undefined },
  { ...cap, transfer: { ...HANDOFF_ARTIFACT_TRANSFER, chunkBytes: 262144 } },
])('refuses an incompatible capability before publishing an offer %j', async capability => {
  const selected = await pick(); remote = async () => ({ status: 200, body: capability });
  await expect(service.offer(document, selected.reference, B)).rejects.toMatchObject({ code: 'incompatible_peer', indeterminate: false });
  expect(calls.map(c => c.body.op)).toEqual(['capabilities']); expect(await fs.promises.readdir(roots.sent)).toEqual([]);
});
it('advertises the same explicit protocol in capabilities and the source manifest', async () => {
  const authority = { machine: B, owner: owners.get(B)!, current() {} };
  expect(await service.network(authority, { op: 'capabilities' })).toEqual(cap);
  const selected = await pick(), offered = await service.offer(document, selected.reference, B);
  const reply = await service.transfer(authority, { op: 'manifest', id: offered.id });
  expect(reply.body).toEqual({ manifest: offered.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER });
});
it('counts sent reservations against the incoming 16 GiB staging budget before pulling bytes', async () => {
  const { offer, authority } = receiver(); await service.network(authority, { op: 'offer', offer });
  vi.spyOn(HandoffArtifactSelections.prototype, 'reservedBytes').mockReturnValue(HANDOFF_ARTIFACT_LIMITS.totalBytes);
  await expect(service.save(document, offer.id, prompts())).rejects.toMatchObject({ code: 'busy' });
  expect(calls).toEqual([]); expect(await fs.promises.readdir(roots.received)).toEqual([]);
});

it.each(['desktop', 'annex'] as const)('%s cancellation during the first payload stat cleans staging and releases the reservation', async kind => {
  const { Staging } = await import('./handoff-transfer-receiver');
  const { offer, authority } = receiver(Buffer.from([0x80]), 'fixture.bin');
  offer.manifest = sealArtifactManifest({ v: 1, kind: 'artifact', file: { ...offer.manifest.file, size: 8 * 1024 ** 3 },
    inspection: { detected: 'binary', archive: false, coverage: 'path-only' } });
  await service.network(authority, { op: 'offer', offer });
  const entered = barrier(), held = barrier(), open = Staging.prototype.open;
  vi.spyOn(Staging.prototype, 'open').mockImplementation(async function(name) {
    const file = await open.call(this, name);
    if (name === path.join(roots.received, offer.id, 'payload')) {
      const stat = file.stat.bind(file);
      vi.spyOn(file, 'stat').mockImplementationOnce(async (...args) => { entered.release(); await held.promise; return stat(...args); });
    }
    return file;
  });
  const outcome = service.save(document, offer.id, prompts()).catch(error => error);
  try {
    await entered.promise;
    if (kind === 'desktop') service.cancelSave(document, offer.id); else await service.network(authority, { op: 'cancel', offer });
  } finally { held.release(); }
  const failure = await outcome;
  const { received } = service as unknown as { received: Map<string, { offer: HandoffArtifactOffer }> };
  expect({ code: failure.code, staging: await fs.promises.readdir(roots.received), reserved: received.has(offer.id),
    reservedBytes: [...received.values()].reduce((sum, value) => sum + value.offer.manifest.file.size, 0),
  }).toEqual({ code: 'cancelled', staging: [], reserved: false, reservedBytes: 0 });
});

it('keeps phone preview reads GET-only until a human explicitly prepares a bounded stage', async () => {
  const { offer, authority } = receiver(Buffer.from('Hello, phone.\n'), 'hello.txt');
  await service.network(authority, { op: 'offer', offer });
  const authorityCurrent = service.previewPublicationCurrent(offer.id, () => document.current(), false);
  expect(() => authorityCurrent()).not.toThrow();
  await expect(service.readPreview(offer.id, () => document.current(), 'phone')).rejects.toThrow('artifact_not_ready');
  expect(calls).toEqual([]); expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false);
  const prepared = await service.preview(document, offer.id);
  expect(prepared).toMatchObject({ kind: 'preview', preview: { kind: 'text', text: 'Hello, phone.\n' } });
  const count = calls.length;
  expect(await service.readPreview(offer.id, () => document.current(), 'phone')).toMatchObject({ kind: 'text', text: 'Hello, phone.\n' });
  expect(calls).toHaveLength(count); expect(fs.readdirSync(target)).toEqual([]);
  expect((await service.listPreviews(() => document.current())).artifacts[0].previewAvailable).toBe(true);
  await service.decline(document, offer.id);
  expect(() => authorityCurrent()).toThrow();
  expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false);
});

it('reuses a verified preview for Save without another transfer or source connection', async () => {
  const data = handoffArtifactZip(), { offer, authority } = receiver(data);
  await service.network(authority, { op: 'offer', offer }); await service.preview(document, offer.id);
  calls.length = 0; remote = async () => { throw new Error('Cached Save must not download again'); };
  const result = await service.save(document, offer.id, prompts());
  expect(result.offer.state).toBe('saved'); expect(calls).toEqual([]);
  expect(await fs.promises.readFile(path.join(target, offer.manifest.file.name))).toEqual(data);
  expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false);
});

it('does not stage an offer over 64 MiB and returns clearly reported metadata only', async () => {
  const { offer, authority } = receiver();
  offer.manifest = sealArtifactManifest({ ...offer.manifest, file: { ...offer.manifest.file, size: 64 * 1024 * 1024 + 1 } });
  await service.network(authority, { op: 'offer', offer });
  expect(await service.preview(document, offer.id)).toMatchObject({ kind: 'preview', preview: { kind: 'other', tooLarge: true, previewUnavailableReason: 'preview_staging_limit' } });
  expect(calls).toEqual([]); expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false);
});

it.each(['owner', 'decline', 'expiry', 'cancel'] as const)('refuses later phone reads after preview %s retirement', async kind => {
  const { offer, authority } = receiver(Buffer.from('Private preview'), 'preview.txt');
  await service.network(authority, { op: 'offer', offer }); await service.preview(document, offer.id);
  if (kind === 'owner') owners.set(A, 'replacement-private-source-owner');
  if (kind === 'decline') await service.decline(document, offer.id);
  if (kind === 'expiry') { now = offer.expiresAt + 1; await service.listPreviews(() => document.current()); }
  if (kind === 'cancel') await service.network(authority, { op: 'cancel', offer });
  await expect(service.readPreview(offer.id, () => document.current(), 'phone')).rejects.toThrow();
  if (kind !== 'owner') expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false);
});

it('retires an in-flight preview on explicit cancellation without saving any destination', async () => {
  const { offer, authority } = receiver(), waiting = barrier(), original = remote;
  await service.network(authority, { op: 'offer', offer });
  remote = async (route, body) => { await waiting.promise; return original(route, body); };
  const pending = service.preview(document, offer.id), rejection = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(calls).toHaveLength(1)); service.cancelSave(document, offer.id); waiting.release(); await rejection;
  expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false); expect(fs.readdirSync(target)).toEqual([]);
});

it('never accepts a changed transfer hash merely to produce a preview', async () => {
  const { offer, authority } = receiver(Buffer.from('Original text'), 'preview.txt'), original = remote;
  await service.network(authority, { op: 'offer', offer });
  remote = async (route, body) => {
    const result = await original(route, body);
    return body.op === 'read' ? { ...result, body: { ...(result.body as object), data: Buffer.from('Changed bytes').toString('base64') } } : result;
  };
  await expect(service.preview(document, offer.id)).rejects.toThrow();
  expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false); expect(fs.readdirSync(target)).toEqual([]);
});

it('retires and deletes a completed preview stage on a late human cancel', async () => {
  const { offer, authority } = receiver(Buffer.from('Private preview'), 'preview.txt');
  await service.network(authority, { op: 'offer', offer }); await service.preview(document, offer.id);
  await service.cancelSave(document, offer.id);
  expect(fs.existsSync(path.join(roots.received, offer.id))).toBe(false);
  await expect(service.readPreview(offer.id, () => document.current(), 'phone')).rejects.toThrow();
});

it.each(['payload', 'directory'] as const)('refuses a replaced preview %s and never follows it during read or cleanup', async kind => {
  const { offer, authority } = receiver(Buffer.from('Original private bytes'), 'preview.txt');
  await service.network(authority, { op: 'offer', offer }); await service.preview(document, offer.id);
  const stage = path.join(roots.received, offer.id), payload = path.join(stage, 'payload');
  const sentinel = path.join(target, 'sentinel'); await fs.promises.writeFile(sentinel, 'Must remain');
  if (kind === 'payload') { await fs.promises.unlink(payload); await fs.promises.symlink(sentinel, payload); }
  else { await fs.promises.rename(stage, stage + '-original'); await fs.promises.symlink(target, stage, 'dir'); }
  const count = calls.length;
  await expect(service.readPreview(offer.id, () => document.current(), 'phone')).rejects.toThrow();
  const declined = await service.decline(document, offer.id);
  expect(declined.offer.state).toBe('declined'); expect(declined.cleanupFailed).toBe(kind === 'directory');
  expect(await fs.promises.readFile(sentinel, 'utf8')).toBe('Must remain'); expect(calls).toHaveLength(count);
});

it('keeps an authenticated malformed ZIP stage reusable by Save without extracting or downloading again', async () => {
  const data = Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0]), { offer, authority } = receiver(data, 'broken.zip');
  await service.network(authority, { op: 'offer', offer });
  expect(await service.preview(document, offer.id)).toMatchObject({ kind: 'unavailable', error: 'zip_preview_unavailable', reason: 'malformed' });
  const count = calls.length;
  await expect(service.readPreview(offer.id, () => document.current(), 'phone')).rejects.toThrow('zip_preview_unavailable');
  expect((await service.save(document, offer.id, prompts())).offer.state).toBe('saved');
  expect(await fs.promises.readFile(path.join(target, 'broken.zip'))).toEqual(data); expect(calls).toHaveLength(count);
  expect(await fs.promises.readdir(target)).toEqual(['broken.zip']);
});

it('binds a pending publication to its original verified stage even after an explicit cancel and new Preview', async () => {
  const { offer, authority } = receiver(Buffer.from('Same bytes, new stage'), 'preview.txt');
  await service.network(authority, { op: 'offer', offer }); await service.preview(document, offer.id);
  const publication = service.previewPublicationCurrent(offer.id, () => document.current());
  const view = await service.listPreviews(() => document.current()), inbox = service.inboxPublicationCurrent(view, () => document.current());
  await service.cancelSave(document, offer.id); await service.preview(document, offer.id);
  expect(() => publication()).toThrow(); expect(() => inbox()).toThrow();
});

it('keeps HTML-like received text Source-only in the actual staged desktop and phone reads', async () => {
  const text = '<table><tr><td>X</td></tr></table>\n\n# Report\n';
  const { offer, authority } = receiver(Buffer.from(text), 'report.html');
  await service.network(authority, { op: 'offer', offer });
  expect(await service.preview(document, offer.id)).toMatchObject({ kind: 'preview', preview: { kind: 'text', mimeType: 'text/html', text, previewUnavailableReason: 'html_preview_unavailable' } });
  const before = calls.length;
  expect(await service.readPreview(offer.id, () => document.current(), 'phone')).toMatchObject({ kind: 'text', mimeType: 'text/html', text });
  expect(calls).toHaveLength(before);
});
