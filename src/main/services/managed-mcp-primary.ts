/** Bounded immutable revision bytes. Only native catalog paths enter this main-only reader. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { MANAGED_PAYLOAD_LIMITS } from '../../shared/remote-managed-payloads';
import { HostOperationError } from './annex-host-operations';
import { parseManagedMcpRevision } from './managed-mcp-payload';
const fail = (): never => { throw new HostOperationError('managed_mcps_stale'); };
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(':');
function witness(file: string, namespaceCurrent: () => void, leaf: string, link: string, target: string) {
  return () => {
    namespaceCurrent(); const now = fs.lstatSync(file, { bigint: true });
    if (stamp(now) !== leaf || (now.isSymbolicLink() ? fs.readlinkSync(file) : '') !== link || stamp(fs.statSync(file, { bigint: true })) !== target) return fail();
  };
}
function reader(file: string) {
  const directory = (p: string) => { const a = fs.lstatSync(p, { bigint: true }), b = fs.statSync(p, { bigint: true }); if (!b.isDirectory()) return fail(); return [a.dev, a.ino, a.birthtimeNs, a.isSymbolicLink() ? fs.readlinkSync(p) : '', b.dev, b.ino, b.birthtimeNs].join(':'); };
  const directories: Array<[string, string]> = [];
  for (let p = path.dirname(file); ; p = path.dirname(p)) { directories.push([p, directory(p)]); if (path.dirname(p) === p) break; }
  const namespaceCurrent = () => { for (const [p, original] of directories) if (directory(p) !== original) return fail(); };
  return () => {
    namespaceCurrent(); let fd: number | undefined;
    try {
      const leaf = fs.lstatSync(file, { bigint: true }), link = leaf.isSymbolicLink() ? fs.readlinkSync(file) : '';
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile()) return fail();
      if (before.size > BigInt(MANAGED_PAYLOAD_LIMITS.payloadBytes)) throw new HostOperationError('managed_mcps_staging_busy');
      const bytes = Buffer.alloc(Number(before.size) + 1); let size = 0;
      while (size < bytes.length) { const n = fs.readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
      if (size !== Number(before.size) || stamp(before) !== stamp(fs.fstatSync(fd, { bigint: true })) || stamp(before) !== stamp(fs.statSync(file, { bigint: true })) || stamp(leaf) !== stamp(fs.lstatSync(file, { bigint: true }))) return fail();
      namespaceCurrent(); const body = bytes.subarray(0, size);
      return { signature: [stamp(leaf), link, stamp(before), createHash('sha256').update(body).digest('hex')].join(':'), body,
        current: witness(file, namespaceCurrent, stamp(leaf), link, stamp(before)) };
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  };
}
export function readManagedMcpPrimary(file: string, builtin: boolean) {
  const read = reader(file), source = read();
  return { signature: source.signature, value: parseManagedMcpRevision(source.body, builtin), current: source.current };
}
