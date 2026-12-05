import { assertRemoteManagementAuthority } from '../services/remote-management-authority';
/** Main-only regular-file writer. Caller owns path selection and original-read fences. */
import { constants, openSync, closeSync, fstatSync, fchmodSync, lstatSync } from 'fs';
import * as fsp from 'fs/promises';
import { randomUUID } from 'crypto';
import type { InstructionReplacementPrecondition } from './types';
import { sameExactFileIdentity } from '../util/exact-file-identity';

export async function replaceInstructionFileIfUnchanged(filePath: string, expected: string, content: string,
  precondition?: InstructionReplacementPrecondition,
  parentsCurrent?: () => boolean, sourceCurrent?: () => boolean, bounded = !!precondition): Promise<boolean> {
  const before = await fsp.lstat(filePath, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) return false;
  if (bounded && before.size > BigInt(2 * 1024 * 1024)) throw new Error('instructions_too_large');
  const file = await fsp.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let current: string;
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameExactFileIdentity(opened, before)) return false;
    if (bounded) {
      const bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
      let size = 0;
      while (size < bytes.length) { const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; }
      if (size > 2 * 1024 * 1024) throw new Error('instructions_too_large');
      current = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
    } else current = await file.readFile('utf-8');
  } finally { await file.close(); }
  if (current !== expected) return false;

  const temp = `${filePath}.${precondition ? randomUUID() : `${process.pid}.${Date.now()}`}.tmp`;
  const cleanup = async () => {
    if (!parentsCurrent || parentsCurrent()) await fsp.rm(temp, { force: true });
  };
  const authorize = (stage: 'temporary-write' | 'replace') => {
    assertRemoteManagementAuthority();
    if (!precondition) return;
    if (sourceCurrent && !sourceCurrent()) throw new Error('instructions_changed');
    precondition.check(stage);
  };
  try {
    if (precondition) await precondition.prepare();
    authorize('temporary-write');
    await fsp.writeFile(temp, content, { encoding: 'utf-8', flag: 'wx', mode: precondition ? 0o600 : Number(before.mode & 0o777n) });
    const ownedTemp = precondition && lstatSync(temp, { bigint: true });
    // Changed or swapped while the new text was being written: leave it.
    const after = await fsp.lstat(filePath, { bigint: true });
    if (!after.isFile() || after.isSymbolicLink() || !sameExactFileIdentity(after, before)
      || after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
      await cleanup();
      return false;
    }
    if (precondition) await precondition.prepare();
    if (sourceCurrent && !sourceCurrent()) throw new Error('instructions_changed');
    if (ownedTemp) {
      // Keep an uncommitted draft private, including an orphan in a moved directory.
      // Restore the original mode in the same turn as the final rename invocation.
      const fd = openSync(temp, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const current = fstatSync(fd, { bigint: true });
        if (!current.isFile() || !sameExactFileIdentity(current, ownedTemp) || current.size !== ownedTemp.size
          || current.mtimeNs !== ownedTemp.mtimeNs || current.ctimeNs !== ownedTemp.ctimeNs) throw new Error('instructions_temp_changed');
        // Observed staged-file drift has not touched the primary. Only mark
        // replacement started after this check, before restoring mode/rename.
        authorize('replace');
        fchmodSync(fd, Number(before.mode & 0o777n));
      } finally { closeSync(fd); }
    }
    assertRemoteManagementAuthority();
    await fsp.rename(temp, filePath);
    return true;
  } catch (err) {
    await cleanup().catch((): void => undefined);
    throw err;
  }
}
