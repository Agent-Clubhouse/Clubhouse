/** Main-only bounded primary reads. Original aliases are retained; no requested paths cross the wire. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
export function readTemplatePrimary(file: string, missing = false) {
  const directories: Array<[string, string]> = [], absent: string[] = [];
  const directory = (p: string) => { const a = fs.lstatSync(p, { bigint: true }), b = fs.statSync(p, { bigint: true }); if (!b.isDirectory()) throw new Error('template_source_unavailable'); return [a.dev, a.ino, a.birthtimeNs, a.isSymbolicLink() ? fs.readlinkSync(p) : '', b.dev, b.ino, b.birthtimeNs].join(':'); };
  for (let p = path.dirname(file); ; p = path.dirname(p)) {
    try { directories.push([p, directory(p)]); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; absent.push(p); }
    if (path.dirname(p) === p) break;
  }
  const namespaceCurrent = () => {
    for (const [p, stamp] of directories) if (directory(p) !== stamp) throw new Error('template_source_changed');
    for (const p of [...absent]) {
      try { const s = fs.lstatSync(p); if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('template_source_changed'); directories.push([p, directory(p)]); absent.splice(absent.indexOf(p), 1); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  };
  const stat = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(':');
  const read = () => {
    namespaceCurrent(); let fd: number | undefined;
    try {
      const leaf = fs.lstatSync(file, { bigint: true }), link = leaf.isSymbolicLink() ? fs.readlinkSync(file) : '';
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size > 4n * 1024n * 1024n) throw new Error('template_source_unavailable');
      const bytes = Buffer.alloc(Number(before.size) + 1); let size = 0;
      while (size < bytes.length) { const n = fs.readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
      if (size !== Number(before.size) || stat(before) !== stat(fs.fstatSync(fd, { bigint: true })) || stat(before) !== stat(fs.statSync(file, { bigint: true })) || stat(leaf) !== stat(fs.lstatSync(file, { bigint: true }))) throw new Error('template_source_changed');
      namespaceCurrent(); const body = bytes.subarray(0, size);
      return { signature: [stat(leaf), link, stat(before), createHash('sha256').update(body).digest('hex')].join(':'), size,
        value: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)) as unknown };
    } catch (error) { if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') return { signature: 'missing', value: null, size: 0 }; throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  };
  const original = read(), signature = original.signature;
  return { ...original, namespaceCurrent, current: () => { if (read().signature !== signature) throw new Error('template_source_changed'); } };
}
