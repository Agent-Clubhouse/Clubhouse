/** The folders hand-offs keep their files in: open to this account alone, and never reached through a link. */
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

/** Answers whether it made the folder: false when something by that name is there already. */
export async function makePrivateFolder(name: string): Promise<boolean> {
  try { await fs.promises.mkdir(name, { mode: 0o700 }); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; return false; }
}

/** What is at an absolute path, when that is a folder and no part of the path is a link. */
export async function realFolder(name: string): Promise<fs.BigIntStats | null> {
  const stat = await fs.promises.lstat(name, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !path.isAbsolute(name) || path.relative(name, await fs.promises.realpath(name)) !== '') return null;
  return stat;
}

/** One of the folders under Clubhouse's own data, made when missing. `refusal` is the error when it can't be trusted. */
export async function handoffDataFolder(name: 'prepared' | 'received', refusal: string): Promise<string> {
  let folder = await fs.promises.realpath(app.getPath('userData'));
  for (const part of ['handoff-data', name]) {
    folder = path.join(folder, part);
    await makePrivateFolder(folder);
    if (!await realFolder(folder)) throw new Error(refusal);
  }
  return folder;
}
