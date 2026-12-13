import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { InstallationId } from '../../../shared/mcp-installation';
import { requireVault } from './rollback';
import { installationName, ownedFile, sameFile, storage, VaultDirectory } from './vault-slot-store';

type DatabaseSync = import('node:sqlite').DatabaseSync;

/** Load only during acquisition. Some runtimes emit a warning on first load.
 * Limit filtering to that synchronous builtin lookup and forward all other warnings. */
function sqliteConstructor() {
  const original = process.emitWarning;
  try {
    process.emitWarning = new Proxy(original, {
      apply(target, receiver, args) {
        const [warning, options] = args;
        const type = warning?.name ?? options?.type ?? options;
        const message = warning?.message ?? warning;
        if (type === 'ExperimentalWarning' && typeof message === 'string' && /\bsqlite\b/i.test(message)) return;
        return Reflect.apply(target, receiver, args);
      },
    });
    const sqlite = process.getBuiltinModule('node:sqlite');
    requireVault(typeof sqlite?.DatabaseSync === 'function');
    return sqlite.DatabaseSync;
  } finally {
    process.emitWarning = original;
  }
}

function checkedSQLite() {
  const Database = sqliteConstructor();
  const probe = new Database(':memory:');
  try {
    // STRICT tables require SQLite 3.37.0. Check the actual feature as well.
    const version = probe.prepare('SELECT sqlite_version() AS version').get()?.version;
    requireVault(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version));
    const [major, minor] = version.split('.').map(Number);
    requireVault(major > 3 || (major === 3 && minor >= 37));
    probe.exec('CREATE TABLE capability (id INTEGER PRIMARY KEY) STRICT');
    requireVault(probe.prepare("SELECT strict FROM pragma_table_list WHERE name='capability'").get()?.strict === 1);
    return Database;
  } finally {
    probe.close();
  }
}

function checkFiles(file: string): void {
  ownedFile(file + '-journal');
  requireVault(!ownedFile(file + '-wal') && !ownedFile(file + '-shm'));
}

/**
 * One database per installation on a local filesystem. SQLite exclusive locking
 * retains the OS lock across commits until close. The OS releases a dead owner's
 * lock, leaving its durable marker behind. Never infer death from elapsed time.
 * Never fs.open/close the locked .sqlite file. Closing any descriptor for its
 * inode in this process can drop all POSIX fcntl locks. Use path metadata only.
 */
export class VaultWriterLock {
  readonly cleanStart: boolean;
  readonly #owner = randomUUID();
  readonly #check: () => void;
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(root: string, id: InstallationId, initialize?: (db: DatabaseSync) => void) {
    const dir = new VaultDirectory(root);
    const Database = storage(checkedSQLite);
    const file = path.join(dir.path, installationName(id) + '.sqlite');
    const original = storage(() => {
      dir.check();
      checkFiles(file);
      if (initialize) {
        const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
        fs.closeSync(fs.openSync(file, flags, 0o600));
        dir.sync();
      }
      const entry = ownedFile(file);
      requireVault(!!entry);
      return entry;
    });
    this.#check = () => {
      dir.check();
      requireVault(sameFile(original, ownedFile(file)));
      checkFiles(file);
    };
    this.#db = storage(() => new Database(file));
    this.cleanStart = storage(() => {
      const db = this.#db;
      try {
        this.#check();
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA fullfsync=ON; PRAGMA synchronous=EXTRA');
        requireVault(db.prepare('PRAGMA locking_mode=EXCLUSIVE').get()?.locking_mode === 'exclusive');
        requireVault(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode === 'delete');
        db.exec('BEGIN EXCLUSIVE');
        if (initialize) {
          db.exec('CREATE TABLE lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT) STRICT');
          db.exec('INSERT INTO lease VALUES (1, NULL)');
          initialize(db);
        }
        requireVault(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok');
        const previous = db.prepare('SELECT owner FROM lease WHERE id=1').get();
        requireVault(!!previous && (previous.owner === null || typeof previous.owner === 'string'));
        requireVault(db.prepare('UPDATE lease SET owner=? WHERE id=1').run(this.#owner).changes === 1);
        db.exec('COMMIT');
        dir.sync();
        this.#check();
        return previous.owner === null;
      } catch {
        db.close();
        throw new Error('vault unavailable');
      }
    });
  }

  current(): boolean {
    if (this.#closed) return false;
    try {
      this.#check();
      return this.#db.prepare('SELECT owner FROM lease WHERE id=1').get()?.owner === this.#owner;
    } catch { // telemetry-exempt: a failed ownership check must fence the writer
      return false;
    }
  }

  read<T>(action: (db: DatabaseSync) => T): T {
    return storage(() => {
      requireVault(this.current());
      const value = action(this.#db);
      requireVault(this.current());
      return value;
    });
  }

  transaction(action: (db: DatabaseSync) => void): void {
    this.read(db => {
      db.exec('BEGIN EXCLUSIVE');
      try {
        action(db);
        requireVault(this.current());
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
        throw new Error('vault unavailable');
      }
    });
  }

  release(clean: boolean): void {
    if (this.#closed) return;
    storage(() => {
      try {
        if (clean === true && this.cleanStart) {
          requireVault(this.current());
          const result = this.#db.prepare('UPDATE lease SET owner=NULL WHERE id=1 AND owner=?').run(this.#owner);
          requireVault(result.changes === 1);
        }
      } finally {
        this.#closed = true;
        this.#db.close();
      }
    });
  }
}
