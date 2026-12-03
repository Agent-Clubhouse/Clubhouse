import * as fs from 'fs';

const version = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const unavailable = () => new Error('The reviewed retirement storage changed or cannot be verified. No provenance downgrade is authorized.');

/** A bounded, no-follow, exact-byte witness for retirement's synchronous native commit fence. */
export function retirementFileWitness(file: string, maxBytes: number): { bytes: Buffer; check: () => void } {
  const read = () => {
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maxBytes)) throw unavailable();
    const signature = version(before);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || version(opened) !== signature) throw unavailable();
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let total = 0;
      while (total < buffer.length) {
        const bytes = fs.readSync(fd, buffer, total, buffer.length - total, total);
        if (!bytes) break;
        total += bytes;
      }
      const atPath = fs.lstatSync(file, { bigint: true });
      if (total !== Number(before.size) || !atPath.isFile() || atPath.isSymbolicLink()
        || version(fs.fstatSync(fd, { bigint: true })) !== signature || version(atPath) !== signature) throw unavailable();
      return { signature, bytes: buffer.subarray(0, total) };
    } finally { fs.closeSync(fd); }
  };
  const original = read();
  return { bytes: original.bytes, check: () => {
    const current = read();
    if (current.signature !== original.signature || !current.bytes.equals(original.bytes)) throw unavailable();
  } };
}
