import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { handoffProjectsLinked, _resetHandoffProjectLinksForTesting } from './handoff-project-links';
const machine = Array(16).fill('ab').join(':');
/** The file an older build saved; nothing writes it now. */
const save = (groups: string[][]) => fs.writeFileSync(path.join(state.root, 'handoff-project-links.json'), JSON.stringify({ groups }));
beforeEach(() => { state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-project-links-')); _resetHandoffProjectLinksForTesting(); });
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(state.root); });
it('uses only person-owned project groups and pins remote identities to their computer', () => {
  save([['local', `remote||${machine}||remote-project`]]);
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
  expect(handoffProjectsLinked('local', Array(16).fill('cd').join(':'), 'remote-project')).toBe(false);
});
it('does not let a remote peer claim a linked local project id', () => {
  save([['local', 'another-local-project']]);
  expect(handoffProjectsLinked('local', machine, 'another-local-project')).toBe(false);
  expect(handoffProjectsLinked('local', machine, 'another-local-project', true)).toBe(true);
});
it('fails closed on corrupt routing hints and does not overwrite them', () => {
  const file = path.join(state.root, 'handoff-project-links.json'); fs.writeFileSync(file, '{broken');
  expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
});
it('keeps a legacy group working for a computer only until it is removed or paired again', async () => {
  const { freshSavedPairing } = await import('./annex-pairing-incarnation');
  const { configurePairingBindings, retireEndedPairings, _resetPairingBindingsForTesting } = await import('./pairing-bindings');
  const { inspectHandoffProjectsLinked } = await import('./handoff-project-links');
  const studio = () => freshSavedPairing({ fingerprint: machine, publicKey: 'k', alias: 'Studio', pairedAt: '', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as import('../../shared/types').AnnexPeer);
  let peers = [studio()];
  configurePairingBindings({
    peer: (fingerprint) => peers.find((p) => p.fingerprint.toLowerCase() === fingerprint), approved: () => true,
    self: () => Array(16).fill('ee').join(':'), file: () => path.join(state.root, 'pairing-bindings.json'),
  });
  try {
    save([['local', `remote||${machine}||remote-project`]]);
    expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
    expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(true);
    const next = [studio()]; retireEndedPairings(peers, next); peers = next;
    expect(handoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
    expect(inspectHandoffProjectsLinked('local', machine, 'remote-project')).toBe(false);
    // The group itself is kept; only its authority is off.
    expect(JSON.parse(fs.readFileSync(path.join(state.root, 'handoff-project-links.json'), 'utf8')).groups).toEqual([['local', `remote||${machine}||remote-project`]]);
    expect(handoffProjectsLinked('local', machine, 'remote-project', false)).toBe(false);
  } finally { _resetPairingBindingsForTesting(); }
});
