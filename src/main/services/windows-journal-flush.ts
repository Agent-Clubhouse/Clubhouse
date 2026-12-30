import { lstatSync, type BigIntStats } from 'node:fs';
import { PinnedWindowsPath } from './windows-staged-save-metadata';
import { nativeWindowsSyscalls, type NativeWindowsStat, type NativeWindowsSyscalls } from './windows-staged-file-io';

export type WindowsJournalFlush = (target: string, expected: BigIntStats) => void;

export function windowsJournalFlush(): WindowsJournalFlush | undefined {
  if (process.platform !== 'win32') return undefined;
  const sys = nativeWindowsSyscalls();
  return createWindowsJournalFlush(sys);
}

export function createWindowsJournalFlush(sys: NativeWindowsSyscalls | undefined): WindowsJournalFlush {
  if (!sys) throw new Error('Windows journal durability is unavailable');
  return (target, expected) => {
    const directory = expected.isDirectory();
    // FILE_WRITE_DATA is enough for the recovery flush. The stage write
    // access would also request permission to change the owner and ACL.
    const pinned = new PinnedWindowsPath(sys, target, directory ? 'directoryWrite' : 'writeCheck');
    try {
      const witness = () => {
        pinned.current();
        const stat = sys.stat(pinned.handle);
        assertJournalStat(stat, expected);
        return stat.witness;
      };

      const before = witness();
      if (directory) sys.flushDirectory(pinned.handle);
      else sys.flushFile(pinned.handle);
      if (witness() !== before) throw new Error('Windows journal flush target changed');
    } finally {
      pinned.close();
    }
  };
}

function assertJournalStat(stat: NativeWindowsStat, expected: BigIntStats) {
  const directory = expected.isDirectory();
  if (typeof stat.identity !== 'string' || !stat.identity || typeof stat.witness !== 'string' || !stat.witness
    || stat.kind !== (directory ? 'directory' : 'file')
    || BigInt(stat.nodeDev) !== expected.dev || BigInt(stat.nodeIno) !== expected.ino
    || (!directory && (stat.links !== 1 || BigInt(stat.size) !== expected.size))) {
    throw new Error('Windows journal flush target changed');
  }
  assertJournalAccess(stat);
}

function assertJournalAccess(stat: NativeWindowsStat) {
  if (stat.owned !== true || (stat.kind === 'directory' ? stat.safeParent !== true : stat.privateAccess !== true)) {
    throw new Error('Refusing unsafe Windows journal access');
  }
}

export function windowsJournalAccess() {
  if (process.platform !== 'win32') return undefined;
  return createWindowsJournalAccess(nativeWindowsSyscalls());
}

export function createWindowsJournalAccess(sys: NativeWindowsSyscalls | undefined) {
  if (!sys) throw new Error('Windows journal access verification is unavailable');
  return {
    inspect(target: string, expected: BigIntStats) {
      const pinned = new PinnedWindowsPath(sys, target);
      try {
        const stat = sys.stat(pinned.handle);
        assertJournalStat(stat, expected);
        return stat.witness;
      } finally { pinned.close(); }
    },
    read(target: string, expected: BigIntStats, witness: string | undefined) {
      const pinned = new PinnedWindowsPath(sys, target, 'read');
      try {
        const assertCurrent = () => {
          pinned.current();
          const stat = sys.stat(pinned.handle);
          assertJournalStat(stat, expected);
          if (stat.witness !== witness) throw new Error('Windows journal changed while reading');
        };
        assertCurrent();
        // Journal records are bounded below the native read limit.
        const bytes = sys.read(pinned.handle, 0, Number(expected.size) + 1);
        assertCurrent();
        if (BigInt(bytes.length) !== expected.size) throw new Error('Windows journal changed while reading');
        return bytes;
      } finally { pinned.close(); }
    },
    mkdir(target: string) {
      new PinnedWindowsPath(sys, target, 'directoryWrite', {
        createExclusive: true, directory: true, exclusive: false,
      }).close();
    },
    stage(target: string, payload: string, assertParent: () => void) {
      const pinned = new PinnedWindowsPath(sys, target, 'write', {
        createExclusive: true, directory: false, exclusive: true,
      });
      let staged: NativeWindowsStat | undefined;
      try {
        staged = sys.stat(pinned.handle);
        assertJournalAccess(staged);
        assertParent();
        const bytes = Buffer.from(payload, 'utf8');
        for (let offset = 0; offset < bytes.length;) {
          const chunk = bytes.subarray(offset, offset + 262144);
          const written = sys.write(pinned.handle, offset, chunk);
          if (!Number.isSafeInteger(written) || written <= 0 || written > chunk.length) {
            throw new Error('Could not write Windows journal stage');
          }
          offset += written;
        }
        pinned.current();
        const written = sys.stat(pinned.handle);
        if (written.identity !== staged.identity || written.size !== bytes.length) {
          throw new Error('Windows journal stage changed');
        }
        assertJournalAccess(written);
        staged = written;
      } catch (error) {
        if (staged?.owned === true) {
          try { sys.unlink(pinned.handle, staged.identity, false); } catch {
            // telemetry-exempt: cleanup must preserve the first stage failure.
          }
        }
        throw error;
      } finally { pinned.close(); }
      // NTFS can finalize the write timestamp when the exclusive handle closes.
      const expected = lstatSync(target, { bigint: true });
      if (!staged) throw new Error('Windows journal stage was not witnessed');
      assertJournalStat(staged, expected);
      return expected;
    },
  };
}

export type WindowsJournalAccess = NonNullable<ReturnType<typeof windowsJournalAccess>>;
