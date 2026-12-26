import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { HANDOFF_LIMITS, type Handoff, type HandoffTransition, transitionHandoff } from '../../shared/handoffs';
import type { AnnexPeer } from '../../shared/types';
import { _setRenameSleepForTesting } from '../util/atomic-file';

const realSetTimeout = globalThis.setTimeout;

const env = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => env.dir } }));
vi.mock('../telemetry/persist', () => ({
  persist: {
    recovery: vi.fn(),
    timed: (_area: string, work: () => Promise<void>) => work(),
  },
}));

import { freshSavedPairing } from './annex-pairing-incarnation';
import { withHandoffControlAuthority } from './handoff-control-authority';
import { assertHandoffExtension, handoffPeers, HandoffStore, inspectHandoffRecords } from './handoff-store';
import { _resetPairingBindingsForTesting, configurePairingBindings, recordActive, recordBound, retireEndedPairings } from './pairing-bindings';
import { resetAllSettingsStoresForTests } from './settings-store';

const SELF = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');

function makeOffer(overrides: Partial<Handoff> = {}): Handoff {
  const id = overrides.id ?? randomUUID();
  const createdAt = overrides.createdAt ?? 1_700_000_000_000;
  const from = overrides.from ?? { agentId: 'sender-1', machine: SELF };
  const to = overrides.to ?? { agentId: 'receiver-1', machine: OTHER };
  const first: HandoffTransition = {
    operationId: randomUUID(),
    at: createdAt,
    by: { kind: 'agent', address: from },
    state: 'offered',
  };
  return {
    schemaVersion: 1,
    id,
    createdAt,
    updatedAt: createdAt,
    version: 1,
    from,
    to,
    task: { title: 'Implement feature', brief: 'Clean implementation brief' },
    mode: 'worktree',
    state: 'offered',
    history: [first],
    ...overrides,
  };
}

function declineOffer(record: Handoff, at = record.updatedAt + 1000): Handoff {
  const toAgent = 'agentId' in record.to ? record.to : { agentId: 'disp', machine: record.to.machine };
  return transitionHandoff(
    record,
    { operationId: randomUUID(), at, by: { kind: 'agent', address: toAgent }, state: 'declined' },
    record.version,
  );
}

describe('handoff-store', () => {
  let restoreRenameSleep: (() => void) | undefined;

  beforeEach(() => {
    env.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-store-')));
    resetAllSettingsStoresForTests();
    _resetPairingBindingsForTesting();
    restoreRenameSleep = _setRenameSleepForTesting((ms) => new Promise((r) => { realSetTimeout(r, ms); }));
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreRenameSleep?.();
    restoreRenameSleep = undefined;
    resetAllSettingsStoresForTests();
    _resetPairingBindingsForTesting();
    removeTestTempDirSync(env.dir);
  });

  describe('assertHandoffExtension', () => {
    it('accepts identical records and valid history extensions', () => {
      const base = makeOffer();
      const declined = declineOffer(base);
      expect(() => assertHandoffExtension(base, structuredClone(base))).not.toThrow();
      expect(() => assertHandoffExtension(base, declined)).not.toThrow();
    });

    it('rejects mutated offer fields (including recipient, sender, manifest, id, createdAt), version regression, or rewritten history prefix', () => {
      const manifest = { fileCount: 2, totalBytes: 100, sha256: 'a'.repeat(64) };
      const base = makeOffer({ senderName: 'Alpha', manifest });
      const declined = declineOffer(base);

      expect(() => assertHandoffExtension(base, { ...declined, task: { ...declined.task, title: 'Tampered' } })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, senderName: 'Beta' })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, mode: 'branch' })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, to: { agentId: 'receiver-hijacked', machine: OTHER } })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, from: { agentId: 'sender-hijacked', machine: SELF } })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, manifest: { ...manifest, fileCount: 3 } })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, id: randomUUID() })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(base, { ...declined, createdAt: base.createdAt + 1 })).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(declined, base)).toThrow('Conflicting handoff history.');
      expect(() => assertHandoffExtension(declined, { ...declined, version: 1 })).toThrow('Conflicting handoff history.');

      const rewrittenPrefix: Handoff = {
        ...declined,
        history: [{ ...declined.history[0], at: declined.createdAt + 1 }, declined.history[1]],
      };
      expect(() => assertHandoffExtension(base, rewrittenPrefix)).toThrow('Conflicting handoff history.');
    });
  });

  describe('inspectHandoffRecords & handoffPeers', () => {
    it('returns empty array when missing and reads valid committed records passively', () => {
      expect(inspectHandoffRecords()).toEqual([]);
      const record = makeOffer();
      fs.writeFileSync(path.join(env.dir, 'handoffs.json'), JSON.stringify({ schemaVersion: 1, records: [record] }), 'utf8');
      expect(inspectHandoffRecords()).toEqual([record]);
    });

    it('rejects every invalid file shape, over-limit record count, duplicate IDs, and secret-bearing metadata', () => {
      const file = path.join(env.dir, 'handoffs.json');

      for (const bad of [
        null,
        'not-an-object',
        [],
        { records: [] },
        { schemaVersion: 2, records: [] },
        { schemaVersion: 1 },
        { schemaVersion: 1, records: 'not-an-array' },
        { schemaVersion: 1, records: [], extra: true },
      ]) {
        fs.writeFileSync(file, JSON.stringify(bad), 'utf8');
        expect(() => inspectHandoffRecords()).toThrow('Invalid handoff store.');
      }

      const overLimit = Array.from({ length: HANDOFF_LIMITS.records + 1 }, () => makeOffer());
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, records: overLimit }), 'utf8');
      expect(() => inspectHandoffRecords()).toThrow('Invalid handoff store.');

      const dup = makeOffer();
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, records: [dup, dup] }), 'utf8');
      expect(() => inspectHandoffRecords()).toThrow('Invalid handoff store.');

      const secret = makeOffer({ task: { title: 'Leak', brief: 'token ghp_1234567890abcdef1234567890' } });
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, records: [secret] }), 'utf8');
      expect(() => inspectHandoffRecords()).toThrow('Handoff metadata is blocked by secret rules.');
    });

    it('extracts remote peers excluding self', () => {
      configurePairingBindings({
        peer: () => undefined,
        approved: () => true,
        self: () => SELF,
        file: () => undefined,
      });
      const cross = makeOffer();
      const local = makeOffer({ to: { agentId: 'receiver-2', machine: SELF } });
      expect(handoffPeers(cross)).toEqual([OTHER]);
      expect(handoffPeers(local)).toEqual([]);
    });
  });

  describe('HandoffStore persistence, isolation & corruption recovery', () => {
    it('persists transactions atomically, returns detached clones, hides in-flight optimistic writes, and skips disk write on no-op', async () => {
      const store = new HandoffStore();
      const offer = makeOffer();

      const saved = await store.transact(offer.id, () => offer);
      expect(saved).toEqual(offer);

      // Mutating returned values from transact(), get(), list(), or current arg inside a failing change must not affect committed snapshot
      saved.task.title = 'Mutated';
      const fetched = store.get(offer.id)!;
      expect(fetched.task.title).toBe('Implement feature');
      fetched.task.title = 'Mutated Again';
      const listed = store.list();
      expect(listed[0].task.title).toBe('Implement feature');
      listed[0].task.title = 'Mutated Via List';
      listed.pop();
      expect(store.list()).toHaveLength(1);
      expect(store.list()[0].task.title).toBe('Implement feature');

      await expect(
        store.transact(offer.id, (cur) => {
          cur!.task.title = 'Dirty mutation before throw';
          throw new Error('abort change');
        }),
      ).rejects.toThrow('abort change');
      expect(store.get(offer.id)!.task.title).toBe('Implement feature');

      // Reads while disk.save is in-flight must expose only the last committed snapshot, never optimistic cache
      let observedDuringSave: string | undefined;
      const origOpen = fs.promises.open;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((...args) => {
        if (String(args[0]).includes('handoffs.json')) {
          observedDuringSave = store.get(offer.id)?.state;
        }
        return origOpen.apply(fs.promises, args);
      });
      try {
        await store.transact(offer.id, (cur) => declineOffer(cur!));
      } finally {
        openSpy.mockRestore();
      }
      expect(observedDuringSave).toBe('offered');
      expect(store.get(offer.id)?.state).toBe('declined');

      // No-op transact returns committed copy without touching disk
      const handoffsFile = path.join(env.dir, 'handoffs.json');
      const mtimeBefore = fs.statSync(handoffsFile).mtimeMs;
      const noop = await store.transact(offer.id, (cur) => cur!);
      expect(noop.state).toBe('declined');
      expect(fs.statSync(handoffsFile).mtimeMs).toBe(mtimeBefore);

      // Fresh store reads from disk
      expect(new HandoffStore().get(offer.id)?.state).toBe('declined');
    });

    it('refuses reads and writes without overwriting an unreadable handoffs.json', async () => {
      const file = path.join(env.dir, 'handoffs.json');
      fs.writeFileSync(file, '{corrupt json', 'utf8');

      const store = new HandoffStore();
      expect(() => store.list()).toThrow('Handoff store is unreadable; it has not been overwritten.');
      expect(() => store.get('missing')).toThrow('Handoff store is unreadable; it has not been overwritten.');
      await expect(store.transact(randomUUID(), () => makeOffer())).rejects.toThrow(
        'Handoff store is unreadable; it has not been overwritten.',
      );
      expect(fs.readFileSync(file, 'utf8')).toBe('{corrupt json');
    });

    it('rejects conflicting id, conflicting history extension, secret metadata, and capacity overflow while allowing updates at capacity', async () => {
      const store = new HandoffStore();
      const offer = makeOffer();
      await store.transact(offer.id, () => offer);

      await expect(store.transact(randomUUID(), () => offer)).rejects.toThrow('Conflicting handoff id.');

      // Valid parsed record with same id but tampered task must fail assertHandoffExtension
      const tampered = makeOffer({ id: offer.id, task: { title: 'Tampered title', brief: 'Tampered' } });
      await expect(store.transact(offer.id, () => tampered)).rejects.toThrow('Conflicting handoff history.');

      const secret = makeOffer({ task: { title: 'Key', brief: 'AKIAIOSFODNN7EXAMPLE' } });
      await expect(store.transact(secret.id, () => secret)).rejects.toThrow('Handoff metadata is blocked by secret rules.');

      // Seed disk to full capacity (HANDOFF_LIMITS.records)
      const fullRecords = Array.from({ length: HANDOFF_LIMITS.records }, () => makeOffer());
      fs.writeFileSync(path.join(env.dir, 'handoffs.json'), JSON.stringify({ schemaVersion: 1, records: fullRecords }), 'utf8');
      resetAllSettingsStoresForTests();
      const fullStore = new HandoffStore();

      const extra = makeOffer();
      await expect(fullStore.transact(extra.id, () => extra)).rejects.toThrow('Handoff store is full.');

      // Updating an existing record at capacity succeeds
      const target = fullRecords[0];
      const updated = await fullStore.transact(target.id, (cur) => declineOffer(cur!));
      expect(updated.state).toBe('declined');
    });

    it('records terminalAt receipts with 0o600 mode only for cross-machine newly terminal transitions, rebuilds cleanly, and rolls back failed receipt saves', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_700_000_050_000);

      const store = new HandoffStore();
      const cross1 = makeOffer();
      const open1 = makeOffer();
      const local = makeOffer({ to: { agentId: 'r2', machine: SELF } });

      await store.transact(cross1.id, () => cross1);
      await store.transact(open1.id, () => open1);
      await store.transact(local.id, () => local);

      // Local terminal does not write a receipt
      const localDone = await store.transact(local.id, (cur) => declineOffer(cur!));
      expect(store.terminalAt(localDone)).toBeUndefined();

      // Cross-machine newly terminal records receipt at current time with 0o600 mode
      const cross1Done = await store.transact(cross1.id, (cur) => declineOffer(cur!));
      expect(store.terminalAt(cross1Done)).toBe(1_700_000_050_000);
      const receiptsPath = path.join(env.dir, 'handoff-receipts.json');
      if (process.platform !== 'win32') {
        expect(fs.statSync(receiptsPath).mode & 0o777).toBe(0o600);
      }

      // Clock rollback makes future receipt invalid; zero/negative/float receipts are also rejected
      vi.setSystemTime(1_700_000_049_999);
      expect(store.terminalAt(cross1Done)).toBeUndefined();
      vi.setSystemTime(1_700_000_060_000);

      // Inject a stray receipt for non-terminal open1 and a zero receipt; rebuild on next terminal must keep cross1 and drop open1/local
      const cross1Key = `${cross1Done.id}:${cross1Done.history[cross1Done.history.length - 1].operationId}`;
      const open1Key = `${open1.id}:${open1.history[0].operationId}`;
      fs.writeFileSync(receiptsPath, JSON.stringify({ [cross1Key]: 1_700_000_050_000, [open1Key]: 1_700_000_050_000, stale: 0 }), 'utf8');
      resetAllSettingsStoresForTests();
      const reloaded = new HandoffStore();
      expect(reloaded.terminalAt(cross1Done)).toBe(1_700_000_050_000);

      // Creating a brand-new record directly in terminal state also records its receipt and rebuilds cleanly
      const directTerminal = declineOffer(makeOffer());
      const savedDirect = await reloaded.transact(directTerminal.id, () => directTerminal);
      expect(reloaded.terminalAt(savedDirect)).toBe(1_700_000_060_000);

      const directKey = `${savedDirect.id}:${savedDirect.history[savedDirect.history.length - 1].operationId}`;
      const rebuilt = JSON.parse(fs.readFileSync(receiptsPath, 'utf8')) as Record<string, number>;
      expect(rebuilt).toEqual({
        [cross1Key]: 1_700_000_050_000,
        [directKey]: 1_700_000_060_000,
      });

      // Zero timestamp in receipts file must be treated as invalid (at > 0)
      fs.writeFileSync(receiptsPath, JSON.stringify({ [directKey]: 0 }), 'utf8');
      resetAllSettingsStoresForTests();
      expect(new HandoffStore().terminalAt(savedDirect)).toBeUndefined();

      // If receipts.save fails (e.g. target path is a directory), handoffs.json still saves and failed receipts cache rolls back
      fs.rmSync(receiptsPath, { force: true });
      fs.mkdirSync(receiptsPath);
      resetAllSettingsStoresForTests();
      const fallbackStore = new HandoffStore();
      const crossFailReceipt = makeOffer();
      await fallbackStore.transact(crossFailReceipt.id, () => crossFailReceipt);
      const declined = await fallbackStore.transact(crossFailReceipt.id, (cur) => declineOffer(cur!));
      expect(declined.state).toBe('declined');
      expect(fallbackStore.get(crossFailReceipt.id)?.state).toBe('declined');
      expect(fallbackStore.terminalAt(declined)).toBeUndefined();
    });

    it('prunes matching records and skips disk write when no IDs match', async () => {
      const store = new HandoffStore();
      const first = makeOffer();
      const second = makeOffer();
      await store.transact(first.id, () => first);
      await store.transact(second.id, () => second);

      const file = path.join(env.dir, 'handoffs.json');
      const beforeMtime = fs.statSync(file).mtimeMs;
      await store.prune(new Set([randomUUID()]));
      expect(fs.statSync(file).mtimeMs).toBe(beforeMtime);

      await store.prune(new Set([first.id]));
      expect(store.list().map((r) => r.id)).toEqual([second.id]);
      expect(inspectHandoffRecords().map((r) => r.id)).toEqual([second.id]);
    });

    it('serializes concurrent transactions, binds only newly created records, and enforces handoff control authority before and after change', async () => {
      let peers: AnnexPeer[] = [freshSavedPairing({
        fingerprint: OTHER,
        publicKey: 'pk',
        alias: 'Peer',
        pairedAt: '2026-01-01T00:00:00.000Z',
        role: 'member',
        kind: 'desktop',
        tlsCertificateFingerprint: 'tls',
      } as AnnexPeer)];
      configurePairingBindings({
        peer: (fp) => peers.find((p) => p.fingerprint.toLowerCase() === fp),
        approved: () => true,
        self: () => SELF,
        file: () => path.join(env.dir, 'pairing-bindings.json'),
      });

      const store = new HandoffStore();
      const offer = makeOffer();

      // Seed an existing terminal record so any premature receipt rebuild would touch handoff-receipts.json
      const priorTerminal = declineOffer(makeOffer());
      await store.transact(priorTerminal.id, () => priorTerminal);

      // Authority already revoked before transact must not invoke change()
      const changeSpy = vi.fn(() => offer);
      await expect(
        withHandoffControlAuthority(
          () => { throw new Error('already revoked'); },
          () => store.transact(offer.id, changeSpy),
        ),
      ).rejects.toThrow('already revoked');
      expect(changeSpy).not.toHaveBeenCalled();

      // Authority revoked mid-change aborts before touching receipts or saving
      const corruptReceipts = path.join(env.dir, 'handoff-receipts.json');
      fs.writeFileSync(corruptReceipts, '{corrupt', 'utf8');
      resetAllSettingsStoresForTests();
      const authStore = new HandoffStore();
      let authorized = true;
      await expect(
        withHandoffControlAuthority(
          () => { if (!authorized) throw new Error('authority revoked'); },
          () => authStore.transact(offer.id, async () => {
            authorized = false;
            return declineOffer(offer);
          }),
        ),
      ).rejects.toThrow('authority revoked');
      expect(authStore.get(offer.id)).toBeUndefined();
      // Receipts file must never have been loaded/backed up because authority failed at L128 first
      expect(fs.existsSync(`${corruptReceipts}.unreadable`)).toBe(false);
      fs.rmSync(corruptReceipts, { force: true });

      // Authorized creation of a brand-new, explicitly unbound non-terminal offer binds it; rotating pairing and updating must NOT re-bind
      const freshOffer = makeOffer();
      expect(recordBound('handoff', freshOffer.id, [OTHER])).toBe(false);
      const created = await authStore.transact(freshOffer.id, () => freshOffer);
      expect(created.state).toBe('offered');
      expect(recordBound('handoff', freshOffer.id, [OTHER])).toBe(true);
      expect(recordActive('handoff', freshOffer.id, [OTHER])).toBe(true);

      const rotated = [freshSavedPairing({
        fingerprint: OTHER,
        publicKey: 'pk',
        alias: 'Peer',
        pairedAt: '2026-01-02T00:00:00.000Z',
        role: 'member',
        kind: 'desktop',
        tlsCertificateFingerprint: 'tls-2',
      } as AnnexPeer)];
      retireEndedPairings(peers, rotated);
      peers = rotated;
      expect(recordActive('handoff', freshOffer.id, [OTHER])).toBe(false);

      const [declined, noop] = await Promise.all([
        authStore.transact(freshOffer.id, (cur) => declineOffer(cur!)),
        authStore.transact(freshOffer.id, (cur) => cur!),
      ]);
      expect(declined.state).toBe('declined');
      expect(noop.state).toBe('declined');
      expect(recordActive('handoff', freshOffer.id, [OTHER])).toBe(false);
    });

    it('enforces disk.save control precondition during atomic write independently for both transact and prune', async () => {
      const store = new HandoffStore();
      const first = makeOffer();
      const second = makeOffer();
      await store.transact(first.id, () => first);
      await store.transact(second.id, () => second);

      const origOpen = fs.promises.open;

      // Revoke control authority while transact's disk.save is staging handoffs.json (after L128, before atomic rename)
      let transactAuth = true;
      const transactSpy = vi.spyOn(fs.promises, 'open').mockImplementation((...args) => {
        if (String(args[0]).includes('handoffs.json')) transactAuth = false;
        return origOpen.apply(fs.promises, args);
      });
      try {
        await expect(
          withHandoffControlAuthority(
            () => { if (!transactAuth) throw new Error('transact disk precondition revoked'); },
            () => store.transact(first.id, (cur) => declineOffer(cur!)),
          ),
        ).rejects.toThrow('transact disk precondition revoked');
      } finally {
        transactSpy.mockRestore();
      }
      expect(store.get(first.id)?.state).toBe('offered');
      expect(inspectHandoffRecords().find((r) => r.id === first.id)?.state).toBe('offered');

      // Revoke control authority while prune's disk.save is staging handoffs.json (before atomic rename)
      let pruneAuth = true;
      const pruneSpy = vi.spyOn(fs.promises, 'open').mockImplementation((...args) => {
        if (String(args[0]).includes('handoffs.json')) pruneAuth = false;
        return origOpen.apply(fs.promises, args);
      });
      try {
        await expect(
          withHandoffControlAuthority(
            () => { if (!pruneAuth) throw new Error('prune disk precondition revoked'); },
            () => store.prune(new Set([second.id])),
          ),
        ).rejects.toThrow('prune disk precondition revoked');
      } finally {
        pruneSpy.mockRestore();
      }
      expect(store.get(second.id)?.id).toBe(second.id);
      expect(inspectHandoffRecords().map((r) => r.id)).toEqual([first.id, second.id]);
    });
  });
});
