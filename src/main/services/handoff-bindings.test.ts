import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));

import { HandoffStore, handoffPeers } from './handoff-store';
import { HandoffService } from './handoff-service';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { _resetPairingBindingsForTesting, capturePairing, configurePairingBindings, recordActive, retireEndedPairings } from './pairing-bindings';

const SELF = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');
const actor = { agentId: 'sender', machine: SELF };
const offer = { to: { agentId: 'receiver', machine: OTHER }, task: { title: 'Task', brief: 'Brief' }, mode: 'worktree' as const };
let peers: AnnexPeer[] = [];
let failWrites = false;
const studio = () => freshSavedPairing({ fingerprint: OTHER.toUpperCase(), publicKey: 'k', alias: 'Studio', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
const pairAgain = () => { const next = [studio()]; retireEndedPairings(peers, next); peers = next; };

beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bindings-'));
  peers = [studio()]; failWrites = false;
  configurePairingBindings({
    peer: (fingerprint) => peers.find((p) => p.fingerprint.toLowerCase() === fingerprint),
    approved: () => true, self: () => SELF,
    file: () => { if (failWrites) throw new Error('disk full'); return path.join(state.dir, 'pairing-bindings.json'); },
  });
});
afterEach(() => { _resetPairingBindingsForTesting(); removeTestTempDirSync(state.dir); });

describe('handoffs with another computer', () => {
  it('are bound to the pairing they were made under and stay, admitting nothing, after it ends', async () => {
    const store = new HandoffStore();
    const record = await new HandoffService({ machine: SELF, store, authorize: async () => true, isDispatcher: () => false }).offer(offer, actor);
    expect(handoffPeers(record)).toEqual([OTHER]);
    expect(recordActive('handoff', record.id, handoffPeers(record))).toBe(true);
    pairAgain();
    expect(recordActive('handoff', record.id, handoffPeers(record))).toBe(false);
    expect(new HandoffStore().get(record.id)).toEqual(record);
  });

  it('are not saved when their binding cannot be recorded', async () => {
    failWrites = true;
    const store = new HandoffStore();
    await expect(new HandoffService({ machine: SELF, store, authorize: async () => true, isDispatcher: () => false }).offer(offer, actor)).rejects.toThrow('disk full');
    expect(new HandoffStore().list()).toEqual([]);
  });
});

describe('work admitted under a pairing', () => {
  it('stops counting as current once that pairing is replaced, even by an approved new one', () => {
    const current = capturePairing(OTHER);
    expect(current()).toBe(true);
    pairAgain();
    expect(current()).toBe(false);
    expect(capturePairing(OTHER)()).toBe(true);
    expect(capturePairing(SELF)()).toBe(true);
  });

  it('is never current for a computer with no pairing', () => {
    peers = [];
    expect(capturePairing(OTHER)()).toBe(false);
  });
});
