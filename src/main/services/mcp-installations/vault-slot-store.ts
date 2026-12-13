import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { InstallationId } from '../../../shared/mcp-installation';
import { requireVault } from './rollback';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;

/** Keep filesystem, provider and database diagnostics inside the adapter. */
export function storage<T>(operation: () => T): T {
  try {
    return operation();
  } catch {
    throw new Error('vault unavailable');
  }
}

export function installationName(id: InstallationId): string {
  requireVault(typeof id === 'string' && id.length > 0);
  return createHash('sha256').update(JSON.stringify(id)).digest('hex');
}

function directory(name: string, root = false): fs.Stats {
  // POSIX ownership and mode checks cannot certify a Windows ACL.
  requireVault(process.platform !== 'win32' && path.isAbsolute(name) && fs.realpathSync.native(name) === name);
  const entry = fs.lstatSync(name);
  requireVault(entry.isDirectory() && entry.uid === process.getuid()
    && (root ? (entry.mode & 0o022) === 0 : (entry.mode & 0o7777) === 0o700));
  return entry;
}

export function sameFile(a: fs.Stats | undefined, b: fs.Stats | undefined): boolean {
  return a === b || (!!a && !!b && a.dev === b.dev && a.ino === b.ino);
}

export function ownedFile(name: string): fs.Stats | undefined {
  const entry = fs.lstatSync(name, { throwIfNoEntry: false });
  if (entry) requireVault(entry.isFile() && entry.nlink === 1 && entry.uid === process.getuid()
    && (entry.mode & 0o7777) === 0o600);
  return entry;
}

// On macOS fsyncSync uses libuv's F_FULLFSYNC path where supported. Node
// exposes no way to require it or detect fallback. If only the witness survives
// a power loss, the slot digest mismatch quarantines the installation at boot.
function flush(fd: number): void {
  fs.fsyncSync(fd);
}

function barrier(name: string): void {
  const fd = fs.openSync(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    flush(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The supplied root must already exist and be canonical. Pin both private directories. */
export class VaultDirectory {
  readonly path: string;
  readonly #parents: [string, fs.Stats][] = [];

  constructor(root: string) {
    this.path = storage(() => {
      this.#parents.push([root, directory(root, true)]);
      let parent = root;
      for (const part of ['mcp-installations', 'v1']) {
        const name = path.join(parent, part);
        if (!fs.lstatSync(name, { throwIfNoEntry: false })) {
          fs.mkdirSync(name, { mode: 0o700 });
          barrier(parent);
        }
        this.#parents.push([name, directory(name)]);
        parent = name;
      }
      return parent;
    });
  }

  check(): void {
    for (const [index, [name, entry]] of this.#parents.entries()) {
      requireVault(sameFile(entry, directory(name, index === 0)));
    }
  }

  sync(): void {
    this.check();
    barrier(this.path);
  }
}

/** Only wrapped keys and authenticated ciphertext may cross this boundary. */
export class VaultSlotStore {
  readonly #directory: VaultDirectory;
  readonly #name: string;

  constructor(userData: string, id: InstallationId, private readonly kind: 'slots' | 'key' = 'slots') {
    this.#directory = new VaultDirectory(userData);
    this.#name = path.join(this.#directory.path, installationName(id) + '.' + kind);
  }

  read(): string | null {
    return storage(() => {
      this.#directory.check();
      const before = ownedFile(this.#name);
      if (!before) return null;
      const fd = fs.openSync(this.#name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        requireVault(sameFile(before, fs.fstatSync(fd)));
        const value = fs.readFileSync(fd, 'utf8');
        this.#directory.check();
        requireVault(!!value && sameFile(before, ownedFile(this.#name)));
        return value;
      } finally {
        fs.closeSync(fd);
      }
    });
  }

  replace(value: string | null, current: () => boolean): boolean {
    return storage(() => {
      requireVault(current());
      this.#directory.check();
      const before = ownedFile(this.#name);
      if (this.kind === 'key') requireVault(!before && value !== null);
      if (value === null) {
        if (before) fs.unlinkSync(this.#name);
      } else {
        requireVault(typeof value === 'string' && value.length > 0);
        const temp = path.join(this.#directory.path, randomUUID() + '.tmp');
        const fd = fs.openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
        let published = false;
        let created: fs.Stats;
        try {
          try {
            created = fs.fstatSync(fd);
            fs.writeFileSync(fd, value, 'utf8');
            flush(fd);
          } finally {
            fs.closeSync(fd);
          }
          requireVault(current());
          this.#directory.check();
          requireVault(sameFile(created, ownedFile(temp)));
          requireVault(sameFile(before, ownedFile(this.#name)));
          if (this.kind === 'key') {
            // Exclusive publication prevents a racing provision from overwriting a stable key.
            fs.linkSync(temp, this.#name);
            fs.unlinkSync(temp);
          } else {
            fs.renameSync(temp, this.#name);
          }
          published = true;
        } finally {
          if (!published && created) {
            this.#directory.check();
            if (sameFile(created, ownedFile(temp))) fs.unlinkSync(temp);
          }
        }
      }
      this.#directory.sync();
      requireVault(current());
      return true;
    });
  }
}
