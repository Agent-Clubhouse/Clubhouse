import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = (s: fs.Stats) => [s.dev, s.ino, s.birthtimeMs, s.size, s.mtimeMs, s.ctimeMs, s.mode, s.uid, s.gid];
export const pluginPayloadDigest = (files: Array<[string, string]>) => hash(files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
/** Bounded, non-executing identity of an inspected install, including executable bytes and directory identity. */
export function inspectPluginInstall(root: string) {
  const records: unknown[] = []; const payload: Array<[string, string]> = []; let bytes = 0; let entries = 0;
  const walk = (directory: string) => {
    const before = fs.lstatSync(directory);
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('unsupported_plugin_installation_layout');
    records.push([path.relative(root, directory), stamp(before)]);
    const names = fs.readdirSync(directory).sort();
    for (const name of names) {
      if (++entries > 4096) throw new Error('plugin_inspection_budget');
      const full = path.join(directory, name); const stat = fs.lstatSync(full);
      if (stat.isDirectory() && !stat.isSymbolicLink()) { walk(full); continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o7000) || (bytes += stat.size) > 64 * 1024 * 1024) throw new Error('unsupported_plugin_installation_layout');
      const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const original = fs.fstatSync(fd); if (hash(stamp(original)) !== hash(stamp(stat))) throw new Error('plugin_installation_changed');
        const digest = createHash('sha256'); const buffer = Buffer.alloc(256 * 1024); let offset = 0;
        while (offset < original.size) { const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, original.size - offset), offset); if (!n) throw new Error('plugin_installation_changed'); digest.update(buffer.subarray(0, n)); offset += n; }
        if (hash(stamp(fs.fstatSync(fd))) !== hash(stamp(original)) || hash(stamp(fs.lstatSync(full))) !== hash(stamp(original))) throw new Error('plugin_installation_changed');
        const relative = path.relative(root, full).split(path.sep).join('/'); const content = digest.digest('hex');
        records.push([relative, stamp(original), content]); payload.push([relative, content]);
      } finally { fs.closeSync(fd); }
    }
    if (hash(stamp(fs.lstatSync(directory))) !== hash(stamp(before))) throw new Error('plugin_installation_changed');
  };
  const rootStat = fs.lstatSync(root); walk(root);
  return { identity: hash(records), rootIdentity: hash([rootStat.dev, rootStat.ino, rootStat.birthtimeMs]), payloadDigest: pluginPayloadDigest(payload) };
}
