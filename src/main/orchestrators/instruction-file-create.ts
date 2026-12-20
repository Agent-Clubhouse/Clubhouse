/** Existing local creation only. Remote instruction operations never enter this path. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { InstructionCreationPrecondition } from './types';

export class InstructionCreationError extends Error {
  constructor(readonly code: string, readonly directoryCreated: boolean | null, readonly fileWritten: false | null) { super(code); }
}

class InstructionsChangedError extends Error {
  constructor() {
    super('instructions_changed');
    this.name = 'InstructionsChangedError';
  }
}

/** Cleanup must never follow a replacement ancestor into somebody else's directory. */
export function captureInstructionParents(root: string, selectedFile: string): (() => boolean) & { readonly signature: string } {
  const anchor = fs.realpathSync(root), relative = path.relative(root, selectedFile), parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.some(part => !part || part === '.' || part === '..')) throw new Error('instructions_path_changed');
  const chain = new Map<string, fs.BigIntStats>();
  let member = anchor;
  for (const part of ['', ...parts.slice(0, -1)]) {
    if (part) member = path.join(member, part);
    const stat = fs.lstatSync(member, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('instructions_parent_changed');
    chain.set(member, stat);
  }
  const current = () => {
    try {
      if (fs.realpathSync(root) !== anchor) return false;
      return [...chain].every(([file, before]) => {
        const now = fs.lstatSync(file, { bigint: true });
        return now.isDirectory() && !now.isSymbolicLink() && now.dev === before.dev && now.ino === before.ino;
      });
    } catch {
      // telemetry-exempt: An unavailable or changed parent fails the identity guard, returned as false.
      return false;
    }
  };
  const signature = JSON.stringify([anchor, ...[...chain].map(([file, stat]) => [file, String(stat.dev), String(stat.ino)])]);
  return Object.defineProperty(current, 'signature', { value: signature }) as typeof current & { readonly signature: string };
}

export async function createInstructionsExclusively(root: string, selectedFile: string, content: string, guard: InstructionCreationPrecondition): Promise<void> {
  const relative = path.relative(root, selectedFile), segments = relative.split(path.sep);
  if (path.isAbsolute(relative) || segments.some(part => !part || part === '.' || part === '..')) throw new Error('instructions_path_changed');
  const anchor = fs.realpathSync(root), file = path.join(anchor, relative), dir = path.dirname(file);
  const original = new Map<string, fs.BigIntStats>();
  let member = anchor;
  for (const segment of ['', ...segments.slice(0, -1)]) {
    if (segment) member = path.join(member, segment);
    try {
      const stat = fs.lstatSync(member, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('instructions_parent_changed');
      original.set(member, stat);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
  }
  const current = (allowMissing: boolean) => {
    if (fs.realpathSync(root) !== anchor) throw new Error('instructions_root_changed');
    let member = anchor;
    for (const segment of ['', ...segments.slice(0, -1)]) {
      if (segment) member = path.join(member, segment);
      try {
        const stat = fs.lstatSync(member, { bigint: true }), before = original.get(member);
        if (!stat.isDirectory() || stat.isSymbolicLink() || before && (before.dev !== stat.dev || before.ino !== stat.ino)) throw new Error('instructions_parent_changed');
      } catch (error) { if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
    }
    try { fs.lstatSync(file); throw new InstructionsChangedError(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  };
  await guard.prepare(); current(true); guard.check('directory');
  let directoryCreated: boolean | null = null;
  try { directoryCreated = (await fsp.mkdir(dir, { recursive: true })) !== undefined; }
  catch { throw new InstructionCreationError('instructions_directory_outcome_unknown', null, false); }
  try {
    // No await between this authorization check and exclusive native creation.
    current(false); guard.check('create');
  } catch (error) {
    if (directoryCreated) throw new InstructionCreationError(error instanceof InstructionsChangedError ? 'instructions_changed' : 'instructions_directory_created_file_unwritten', true, false);
    throw error;
  }
  try { await fsp.writeFile(file, content, { encoding: 'utf8', flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new InstructionCreationError('instructions_changed', directoryCreated, false);
    // Exclusive creation can succeed before a write error. Never erase or retry that file.
    throw new InstructionCreationError('instructions_create_outcome_unknown', directoryCreated, null);
  }
}
