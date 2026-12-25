import { removeTestTempDirSync } from '../../../test/temp-dir';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { handoffProjectsLinked, inspectHandoffProjectsLinked, _resetHandoffProjectLinksForTesting } from './handoff-project-links';
import * as projectLinksStore from './project-links-store';
const machine = Array(16).fill('ab').join(':');
const remoteId = (peer = machine, project = 'remote-project') => `remote||${peer}||${project}`;
/** The file an older build saved; nothing writes it now. */
const saveRaw = (raw: unknown) => fs.writeFileSync(path.join(state.root, 'handoff-project-links.json'), typeof raw === 'string' ? raw : JSON.stringify(raw));
const save = (groups: unknown) => saveRaw({ groups });
beforeEach(() => { state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-project-links-')); _resetHandoffProjectLinksForTesting(); });
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(state.root); });
it('uses only person-owned project groups and pins remote identities to their computer', () => {
  save([['local', remoteId()]]);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
  expect(handoffProjectsLinked('local', Array(16).fill('cd').join(':'), 'remote-project')).toBe(false);
});
it('does not let a remote peer claim a linked local project id', () => {
  save([['local', 'another-local-project']]);
  expect(handoffProjectsLinked('local', machine, 'another-local-project')).toBe(false);
  expect(handoffProjectsLinked('local', machine, 'another-local-project', true)).toBe(true);
});
it('fails closed on corrupt or missing routing hints without overwriting them', () => {
  expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  const file = path.join(state.root, 'handoff-project-links.json');
  fs.writeFileSync(file, '{broken');
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
});

it('rejects malformed legacy group structures, invalid IDs, control chars, and duplicate IDs', () => {
  const validGroup = ['local', remoteId()];
  const invalidPayloads: unknown[] = [
    'not-an-array',
    [validGroup, 'ab'],
    [validGroup, ['singleton']],
    [validGroup, [123, 'other']],
    [validGroup, [['x', 'y'], 'other']],
    [validGroup, ['', 'other']],
    [validGroup, ['other', 'bad\x1fid']],
    [validGroup, ['other', 'bad\x7fid']],
    [validGroup, ['local', 'other']],
    [['local', remoteId(), 'local']],
  ];
  for (const groups of invalidPayloads) {
    _resetHandoffProjectLinksForTesting();
    save(groups);
    expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
    expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  }
});

it('enforces exact legacy bounds for group count, group size, ID length, control chars, total IDs, and byte caps', () => {
  // Exact group count: 200 accepted, 201 rejected
  const makeGroups = (count: number) => [
    ['local', remoteId()],
    ...Array.from({ length: count - 1 }, (_, i) => [`g${i}a`, `g${i}b`]),
  ];
  save(makeGroups(200));
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
  _resetHandoffProjectLinksForTesting();
  save(makeGroups(201));
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);

  // Exact group size: 200 accepted, 201 rejected
  const makeGroup = (size: number) => ['local', remoteId(), ...Array.from({ length: size - 2 }, (_, i) => `m${i}`)];
  _resetHandoffProjectLinksForTesting();
  save([makeGroup(200)]);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
  _resetHandoffProjectLinksForTesting();
  save([makeGroup(201)]);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);

  // Exact ID length: 512 accepted, 513 rejected; printable/extended boundary chars (32, 126, 128) accepted
  const okId = ` ~\x80${'a'.repeat(509)}`;
  expect(okId.length).toBe(512);
  _resetHandoffProjectLinksForTesting();
  save([[okId, remoteId()]]);
  expect(handoffProjectsLinked(okId, machine, 'remote-project')).toBe(true);
  const tooLongId = `${okId}z`;
  expect(tooLongId.length).toBe(513);
  _resetHandoffProjectLinksForTesting();
  save([[tooLongId, remoteId()]]);
  expect(handoffProjectsLinked(tooLongId, machine, 'remote-project')).toBe(false);

  // Exact total unique IDs: 2000 accepted (10 groups of 200), 2001 rejected (9*200 + 199 + 2)
  const tenGroups = Array.from({ length: 10 }, (_, g) =>
    Array.from({ length: 200 }, (_, i) => (g === 0 && i === 0 ? 'local' : g === 0 && i === 1 ? remoteId() : `u${g}_${i}`)),
  );
  _resetHandoffProjectLinksForTesting();
  save(tenGroups);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
  _resetHandoffProjectLinksForTesting();
  save([...tenGroups.slice(0, 9), tenGroups[9].slice(0, 199), ['extra1', 'extra2']]);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);

  // Exact 128 KiB serialized groups JSON limit: 128*1024 accepted, 128*1024+1 rejected
  const baseGroups: string[][] = [['local', remoteId()]];
  let idx = 0;
  while (Buffer.byteLength(JSON.stringify(baseGroups)) < 128 * 1024 - 1100) {
    const chunk = `b${idx++}_`;
    baseGroups.push([chunk + 'x'.repeat(500 - chunk.length), chunk + 'y'.repeat(500 - chunk.length)]);
  }
  while (128 * 1024 - Buffer.byteLength(JSON.stringify(baseGroups)) > 522) {
    const chunk = `c${idx++}_`;
    baseGroups.push([chunk + 'a', chunk + 'b'.repeat(400)]);
  }
  const remaining = 128 * 1024 - Buffer.byteLength(JSON.stringify(baseGroups));
  // Adding ,["a","<pad>"] adds 9 + padLen bytes; guaranteed padLen in [1, 512]
  const padLen = remaining - 9;
  const exactByteGroups = [...baseGroups, ['a', 'p'.repeat(padLen)]];
  expect(Buffer.byteLength(JSON.stringify(exactByteGroups))).toBe(128 * 1024);
  _resetHandoffProjectLinksForTesting();
  save(exactByteGroups);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);

  const overByteGroups = [...baseGroups, ['ab', 'p'.repeat(padLen)]];
  expect(Buffer.byteLength(JSON.stringify(overByteGroups))).toBe(128 * 1024 + 1);
  _resetHandoffProjectLinksForTesting();
  save(overByteGroups);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);

  // Exact 1 MiB file size limit for passive inspectHandoffProjectsLinked (via whitespace padding)
  const payload = JSON.stringify({ groups: [['local', remoteId()]] });
  saveRaw(' '.repeat(1024 * 1024 - Buffer.byteLength(payload)) + payload);
  expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
  saveRaw(' '.repeat(1024 * 1024 + 1 - Buffer.byteLength(payload)) + payload);
  expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
});

it('defers to shared project links when ready and fails closed if shared lookup throws', () => {
  save([['local', remoteId()]]);

  const sharedSpy = vi.spyOn(projectLinksStore, 'sharedHandoffProjectsLinked');
  const inspectSpy = vi.spyOn(projectLinksStore, 'inspectSharedHandoffProjectsLinked');

  sharedSpy.mockReturnValueOnce(false);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  sharedSpy.mockReturnValueOnce(true);
  expect(handoffProjectsLinked('unlisted', machine, 'other')).toBe(true);
  sharedSpy.mockImplementationOnce(() => { throw new Error('unreadable shared store'); });
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);

  inspectSpy.mockReturnValueOnce(false);
  expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  inspectSpy.mockReturnValueOnce(true);
  expect(inspectHandoffProjectsLinked('unlisted', machine, 'other')).toBe(true);
  inspectSpy.mockImplementationOnce(() => { throw new Error('unreadable shared store'); });
  expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
});

it('keeps a legacy group working for a computer only until it is removed or paired again, normalizes machine case, and keeps localSource active', async () => {
  const { freshSavedPairing } = await import('./annex-pairing-incarnation');
  const { configurePairingBindings, retireEndedPairings, _resetPairingBindingsForTesting } = await import('./pairing-bindings');
  const studio = () => freshSavedPairing({ fingerprint: machine, publicKey: 'k', alias: 'Studio', pairedAt: '', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as import('../../shared/types').AnnexPeer);
  let peers = [studio()];
  const bindingsFile = path.join(state.root, 'pairing-bindings.json');
  configurePairingBindings({
    peer: (fingerprint) => peers.find((p) => p.fingerprint.toLowerCase() === fingerprint), approved: () => true,
    self: () => Array(16).fill('ee').join(':'), file: () => bindingsFile,
  });
  try {
    save([['local', remoteId()], ['local-a', 'local-b']]);
    expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
    expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
    const next = [studio()]; retireEndedPairings(peers, next); peers = next;
    expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
    expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
    // Local-to-local links stay active even after a remote pairing ends.
    expect(handoffProjectsLinked('local-a', machine, 'local-b', true)).toBe(true);
    expect(inspectHandoffProjectsLinked('local-a', machine, 'local-b', true)).toBe(true);
    // The group itself is kept; only its authority is off.
    expect(JSON.parse(fs.readFileSync(path.join(state.root, 'handoff-project-links.json'), 'utf8')).groups).toEqual([['local', remoteId()], ['local-a', 'local-b']]);
    expect(handoffProjectsLinked('local', machine, 'remote-project', false)).toBe(false);

    // Uppercase sourceMachine normalizes to lowercase when checking pairing-binding keys.
    const upper = machine.toUpperCase();
    const freshPeer = studio();
    peers = [freshPeer];
    const keyHash = createHash('sha256')
      .update(`project-link\u0000legacy\u0000local\u0000${machine}\u0000remote-project\u0000${machine}`)
      .digest('hex');
    fs.writeFileSync(bindingsFile, JSON.stringify({
      version: 1,
      bindings: { [keyHash]: '-' },
      retired: {},
    }));
    configurePairingBindings({
      peer: (fingerprint) => peers.find((p) => p.fingerprint.toLowerCase() === fingerprint), approved: () => true,
      self: () => Array(16).fill('ee').join(':'), file: () => bindingsFile,
    });
    _resetHandoffProjectLinksForTesting();
    save([['local', remoteId(upper)]]);
    expect(handoffProjectsLinked('local', upper, 'remote-project')).toBe(false);
    expect(inspectHandoffProjectsLinked('local', upper, 'remote-project')).toBe(false);
  } finally { _resetPairingBindingsForTesting(); }
});
