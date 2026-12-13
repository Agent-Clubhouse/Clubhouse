import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { InstallationId, InstallationVersion } from '../../../shared/mcp-installation';
import {
  readHead, requireVault, slotDigest, vaultVersion, type VaultHead, type VaultWriter,
} from './rollback';
import { storage, VaultSlotStore } from './vault-slot-store';
import { VaultWriterLock } from './vault-writer-lock';

type DatabaseSync = import('node:sqlite').DatabaseSync;

function tagBytes(tag: string): Buffer {
  const bytes = Buffer.from(tag, 'base64url');
  requireVault(bytes.length === 32 && bytes.toString('base64url') === tag);
  return bytes;
}

function initialize(db: DatabaseSync, base: InstallationVersion): void {
  requireVault(base.revision === 1 && base.generation === 1 && Number.isSafeInteger(base.partRevision)
    && base.partRevision > 0);
  const initial: VaultHead = {
    ...vaultVersion({ ...base, vaultVersion: 0, family: null }), sequence: 1, digest: null, attempt: null,
    journal: 'clean', denial: null, refreshTag: null, refreshRejected: false,
  };
  const record = JSON.stringify(initial);
  db.exec(`
    CREATE TABLE witness (
      id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL, record TEXT NOT NULL,
      checksum TEXT NOT NULL, tag_count INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE spent (tag BLOB PRIMARY KEY CHECK(length(tag)=32)) STRICT, WITHOUT ROWID;
  `);
  db.prepare('INSERT INTO witness VALUES (1, 1, ?, ?, 0)').run(record, slotDigest(record));
}

function snapshot(db: DatabaseSync, id: InstallationId): VaultHead {
  const row = db.prepare('SELECT sequence, record, checksum FROM witness WHERE id=1').get();
  requireVault(typeof row?.record === 'string' && slotDigest(row.record) === row.checksum);
  const head: VaultHead = JSON.parse(row.record);
  requireVault(head.installationId === id && head.sequence === row.sequence
    && [head.hostInstance, head.projectRegistration, head.agentIncarnation, head.partId]
      .every(value => typeof value === 'string' && !!value));
  return head;
}

// Metadata-only writes cannot revive authority, exchange ciphertext or undo a fence.
function checkTransition(before: VaultHead, after: VaultHead, publishing: boolean): void {
  const next = { ...before, sequence: before.sequence + 1 };
  if (after.journal === 'intent') {
    requireVault((before.journal === 'clean' || (before.journal === 'complete' && after.denial?.kind === 'retire'))
      && before.denial?.kind !== 'retire'
      && isDeepStrictEqual(after, { ...next, journal: 'intent', denial: after.denial }));
    return;
  }
  requireVault(isDeepStrictEqual(before.denial, after.denial));
  if (before.journal === 'intent') {
    requireVault(isDeepStrictEqual(after, { ...next, journal: 'denied',
      generation: before.generation + 1, revision: before.revision + 1, attempt: null,
      family: null, digest: null, refreshTag: null, refreshRejected: false }));
  } else if (before.journal === 'denied') {
    requireVault(isDeepStrictEqual(after, { ...next, journal: 'complete' }));
  } else if (publishing) {
    const refresh = before.attempt !== null;
    const increment = refresh || (before.vaultVersion === 0 && before.journal === 'clean') ? 0 : 1;
    requireVault(before.denial?.kind !== 'retire' && after.journal === 'clean' && !after.refreshRejected
      && after.attempt === null && (before.family === after.family) === refresh
      && after.generation === before.generation + increment && after.revision === before.revision + increment);
  } else {
    requireVault(before.journal === 'clean' && !before.refreshRejected && before.digest !== null);
    if (before.attempt === null) {
      requireVault(!!after.attempt && isDeepStrictEqual(after, { ...next, attempt: after.attempt }));
    } else {
      requireVault(isDeepStrictEqual(after, { ...next, attempt: null, refreshRejected: true }));
    }
  }
}

/** Host must provision an independently protected local root outside profile
 * restore and sync. Distinct paths alone cannot attest independent continuity. */
export class VaultWitness {
  constructor(private readonly userData: string, private readonly witnessRoot: string) {
    requireVault(path.relative(userData, witnessRoot).startsWith('..' + path.sep)
      && path.relative(witnessRoot, userData).startsWith('..' + path.sep));
  }

  /** Only called for a newly issued registry identity. No create-on-open path. */
  provision(base: InstallationVersion): void {
    const id = base.installationId;
    requireVault(new VaultSlotStore(this.userData, id).read() === null);
    new VaultWriterLock(this.witnessRoot, id, db => initialize(db, base)).release(true);
  }

  acquire(id: InstallationId): VaultWriter {
    const slots = new VaultSlotStore(this.userData, id);
    const lock = new VaultWriterLock(this.witnessRoot, id);
    const writer: VaultWriter = {
      cleanStart: lock.cleanStart,
      current: () => lock.current(),
      release: clean => lock.release(clean),
      readSlots: () => lock.read(() => slots.read()),
      replaceSlots: value => slots.replace(value, () => lock.current()),
      readWitness: () => lock.read(db => snapshot(db, id)),
      spent: {
        get size() {
          return lock.read(db => Number(db.prepare('SELECT tag_count FROM witness WHERE id=1').get()?.tag_count));
        },
        has: tag => lock.read(db => !!db.prepare('SELECT 1 FROM spent WHERE tag=?').get(tagBytes(tag))),
      },
      advance(before, after, additions) {
        lock.transaction(db => {
          const current = snapshot(db, id);
          const publishing = after.vaultVersion === current.vaultVersion + 1;
          requireVault(isDeepStrictEqual(before, current) && after.sequence === current.sequence + 1
            && after.installationId === id && after.hostInstance === current.hostInstance
            && after.projectRegistration === current.projectRegistration && after.agentIncarnation === current.agentIncarnation
            && after.partId === current.partId && after.partRevision === current.partRevision
            && after.generation >= current.generation && after.revision >= current.revision
            && (publishing || after.vaultVersion === current.vaultVersion)
            && additions.length === (publishing ? 2 : 0));
          checkTransition(current, after, publishing);
          if (publishing) {
            const value = slots.read();
            requireVault(value !== null && slotDigest(value) === after.digest && additions[1] === after.refreshTag);
            const insert = db.prepare('INSERT INTO spent VALUES (?)');
            for (const tag of additions) insert.run(tagBytes(tag));
          }
          const record = JSON.stringify(after);
          const update = db.prepare(`UPDATE witness SET sequence=?, record=?, checksum=?, tag_count=tag_count+?
            WHERE id=1 AND sequence=?`);
          requireVault(update.run(after.sequence, record, slotDigest(record), additions.length, current.sequence).changes === 1);
          requireVault(isDeepStrictEqual(readHead(writer, id), after));
        });
        return true;
      },
    };
    return storage(() => {
      try {
        const head = readHead(writer, id);
        lock.read(db => requireVault(db.prepare('SELECT count(*) AS n FROM spent').get()?.n === 2 * head.vaultVersion));
        return writer;
      } catch {
        lock.release(false);
        throw new Error('vault unavailable');
      }
    });
  }
}
