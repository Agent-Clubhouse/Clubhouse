import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';

/** Passive bounded primary read. Never invokes settings recovery, backup, temp cleanup or cache loads. */
export function readHandoffMetadata(filename: 'handoffs.json' | 'handoff-commands.json' | 'handoff-transfer-settings.json' | 'handoff-secret-settings.json', maxBytes: number): unknown {
  let fd: number;
  let selected: fs.BigIntStats;
  try {
    const file = path.join(app.getPath('userData'), filename);
    selected = fs.lstatSync(file, { bigint: true });
    if (!selected.isFile()) throw new Error('Handoff metadata unavailable.');
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new Error('Handoff metadata unavailable.'); }
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.dev !== selected.dev || before.ino !== selected.ino || before.size > BigInt(maxBytes)) throw new Error('Handoff metadata unavailable.');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw new Error('Handoff metadata changed.');
      offset += read;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('Handoff metadata changed.');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { fs.closeSync(fd); }
}
