/** Bounded immutable revision bytes. Only native catalog paths enter this main-only reader. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { MANAGED_PAYLOAD_LIMITS } from '../../shared/remote-managed-payloads';
import { HostOperationError } from './annex-host-operations';
type Fail = (reason: string) => never;
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(':');
function witness(fail: Fail, file: string, namespaceCurrent: () => void, leaf: string, link: string, target: string) {
  return () => {
    namespaceCurrent(); const now = fs.lstatSync(file, { bigint: true });
    if (stamp(now) !== leaf || (now.isSymbolicLink() ? fs.readlinkSync(file) : '') !== link || stamp(fs.statSync(file, { bigint: true })) !== target) return fail('stale');
  };
}
function reader(fail: Fail, file: string, oversize: string) {
  const directory = (p: string) => { const a = fs.lstatSync(p, { bigint: true }), b = fs.statSync(p, { bigint: true }); if (!b.isDirectory()) return fail('stale'); return [a.dev, a.ino, a.birthtimeNs, a.isSymbolicLink() ? fs.readlinkSync(p) : '', b.dev, b.ino, b.birthtimeNs].join(':'); };
  const directories: Array<[string, string]> = [];
  for (let p = path.dirname(file); ; p = path.dirname(p)) { directories.push([p, directory(p)]); if (path.dirname(p) === p) break; }
  const namespaceCurrent = () => { for (const [p, original] of directories) if (directory(p) !== original) return fail('stale'); };
  return () => {
    namespaceCurrent(); let fd: number | undefined;
    try {
      const leaf = fs.lstatSync(file, { bigint: true }), link = leaf.isSymbolicLink() ? fs.readlinkSync(file) : '';
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile()) return fail('stale');
      if (before.size > BigInt(MANAGED_PAYLOAD_LIMITS.payloadBytes)) return fail(oversize);
      const bytes = Buffer.alloc(Number(before.size) + 1); let size = 0;
      while (size < bytes.length) { const n = fs.readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
      if (size !== Number(before.size) || stamp(before) !== stamp(fs.fstatSync(fd, { bigint: true })) || stamp(before) !== stamp(fs.statSync(file, { bigint: true })) || stamp(leaf) !== stamp(fs.lstatSync(file, { bigint: true }))) return fail('stale');
      namespaceCurrent(); const body = bytes.subarray(0, size);
      return { signature: [stamp(leaf), link, stamp(before), createHash('sha256').update(body).digest('hex')].join(':'), body,
        current: witness(fail, file, namespaceCurrent, stamp(leaf), link, stamp(before)) };
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  };
}
export function readManagedPayloadPrimary<Revision>(kind: { prefix: string; oversize?: string; parseRevision(bytes: Buffer, builtin: boolean): Revision }, file: string, builtin: boolean) {
  const fail: Fail = reason => { throw new HostOperationError(`${kind.prefix}_${reason}`); };
  const source = reader(fail, file, kind.oversize ?? 'stale')();
  return { signature: source.signature, value: kind.parseRevision(source.body, builtin), current: source.current };
}
