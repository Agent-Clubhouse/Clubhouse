/** Main-owned local read/save pairs. Local links (including outside-root links) remain supported. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { replaceInstructionFileIfUnchanged } from '../orchestrators/instruction-file-replace';
import { createInstructionsExclusively, InstructionCreationError } from '../orchestrators/instruction-file-create';
import type { LocalInstructionsSave, LocalInstructionsView } from '../../shared/local-agent-instructions';

interface Row { path: string; kind: 'directory' | 'link'; identity: string; link?: string }
interface Walk { rows: Row[]; file: string; missing: boolean }
const identity = (s: fs.BigIntStats) => `${s.dev}:${s.ino}`;
const version = (s: fs.BigIntStats) => `${identity(s)}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const stale = (): never => { throw new Error('local_instructions_stale'); };

/** Resolve components before '..', including links in parents and inside link expansions. */
function walk(primary: string): Walk {
  if (!path.isAbsolute(primary)) throw new Error('local_instructions_invalid_selection');
  let pending = primary.split(path.sep).filter(Boolean).map(part => ({ part, required: false }));
  let current = path.parse(primary).root, links = 0;
  const rows: Row[] = [{ path: current, kind: 'directory', identity: identity(fs.lstatSync(current, { bigint: true })) }];
  while (pending.length) {
    const { part, required } = pending.shift()!;
    if (part === '.') continue;
    if (part === '..') { current = path.dirname(current); continue; }
    const next = path.join(current, part);
    let stat: fs.BigIntStats;
    try { stat = fs.lstatSync(next, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || required || pending.some(p => p.required || p.part === '..')) throw error;
      return { rows, file: path.join(next, ...pending.map(p => p.part)), missing: true };
    }
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw new Error('local_instructions_link_loop');
      const link = fs.readlinkSync(next);
      rows.push({ path: next, kind: 'link', identity: version(stat), link });
      const targetParts = link.split(path.sep).filter(Boolean);
      if (link.endsWith(path.sep)) targetParts.push('.');
      pending = [...targetParts.map(part => ({ part, required: true })), ...pending];
      if (path.isAbsolute(link)) current = path.parse(link).root;
      continue;
    }
    current = next;
    if (pending.length) {
      if (!stat.isDirectory()) throw new Error('local_instructions_not_directory');
      rows.push({ path: current, kind: 'directory', identity: identity(stat) });
    } else if (!stat.isFile()) throw new Error('local_instructions_not_regular');
  }
  return { rows, file: current, missing: false };
}
function readRegular(file: string) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) return stale();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (version(before) !== version(opened)) return stale();
    const bytes = fs.readFileSync(fd);
    if (version(opened) !== version(fs.fstatSync(fd, { bigint: true })) || BigInt(bytes.length) !== opened.size) return stale();
    return { version: version(opened), digest: digest(bytes), text: bytes.toString('utf8') };
  } finally { fs.closeSync(fd); }
}
export function captureLocalInstructions(primary: string) {
  const original = walk(primary), source = original.missing ? undefined : readRegular(original.file);
  const current = (createdParents = false) => {
    const now = walk(primary);
    if (now.file !== original.file || now.missing !== original.missing) return stale();
    const oldRows = JSON.stringify(original.rows);
    if (createdParents && original.missing) {
      if (JSON.stringify(now.rows.slice(0, original.rows.length)) !== oldRows
        || now.rows.slice(original.rows.length).some(row => row.kind !== 'directory')) return stale();
    } else if (JSON.stringify(now.rows) !== oldRows) return stale();
    if (source) {
      const latest = readRegular(now.file);
      if (latest.version !== source.version || latest.digest !== source.digest) return stale();
    }
  };
  current();
  // A traversal may visit 'dir/..'; use an actual target ancestor for wx creation.
  const creationRoot = original.rows.filter(row => {
    const relative = path.relative(row.path, original.file);
    return row.kind === 'directory' && relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
  }).sort((a, b) => b.path.length - a.path.length)[0]?.path;
  return { ...original, creationRoot, text: source?.text ?? '', current,
    parentsCurrent: () => {
      try {
        // Cleanup is permitted only in the originally selected directory namespace.
        const now = walk(primary);
        return now.file === original.file && JSON.stringify(now.rows) === JSON.stringify(original.rows);
      } catch {
        // telemetry-exempt: a failed namespace witness only withholds temp cleanup.
        return false;
      }
    } };
}
export interface LocalInstructionsSelection { key: string; file: string; root: string; current?(): void }
type Resolve = () => Promise<LocalInstructionsSelection>;
interface Entry { owner: object; selection: LocalInstructionsSelection; source: ReturnType<typeof captureLocalInstructions>; resolve: Resolve; serialize<T>(run: () => Promise<T>): Promise<T>; audit(): Promise<void> }

/** Bounded, main-only receipt store. Document owner retirement is supplied by IPC. */
export function createLocalInstructionsEditor() {
  const entries = new Map<string, Entry>();
  const publish = (entry: Entry): LocalInstructionsView => {
    const token = randomBytes(32).toString('hex');
    entries.set(token, entry);
    if (entries.size > 128) entries.delete(entries.keys().next().value!);
    return { text: entry.source.text, token };
  };
  async function read(owner: object, resolve: Resolve, serialize: Entry['serialize'], audit: Entry['audit']) {
    const selection = await resolve(), source = captureLocalInstructions(selection.file);
    if (JSON.stringify(await resolve()) !== JSON.stringify(selection)) return stale();
    selection.current?.(); source.current();
    return publish({ owner, selection, source, resolve, serialize, audit });
  }
  async function save(owner: object, token: string, content: string): Promise<LocalInstructionsSave> {
    const entry = entries.get(token);
    if (!entry || entry.owner !== owner) return { status: 'read_retired' };
    entries.delete(token); // An attempted effect never replays, including an unknown result.
    try {
      return await entry.serialize(async () => {
        let effectStarted = false;
        const prepare = async () => {
          if (JSON.stringify(await entry.resolve()) !== JSON.stringify(entry.selection)) return stale();
          entry.selection.current?.(); entry.source.current();
        };
        try {
          await prepare(); await entry.audit(); await prepare();
          if (entry.source.missing) {
            await createInstructionsExclusively(entry.source.creationRoot!, entry.source.file, content, {
              prepare,
              check: stage => { entry.selection.current?.(); entry.source.current(stage === 'create'); },
            });
          } else {
            // Pathname checks are not fd-relative CAS: an ancestor/parent swap after
            // the last synchronous check and before threadpool rename remains possible.
            const changed = await replaceInstructionFileIfUnchanged(entry.source.file, entry.source.text, content, {
              prepare,
              check: stage => { entry.selection.current?.(); entry.source.current(); if (stage === 'replace') effectStarted = true; },
            }, entry.source.parentsCurrent, undefined, false);
            if (!changed) return { status: 'stale' };
          }
          // A post-effect read/selection failure cannot be reported as a failed write.
          effectStarted = true;
          const view = await read(owner, entry.resolve, entry.serialize, entry.audit);
          if (view.text !== content) return { status: 'unknown' };
          return { status: 'saved', view };
        } catch (error) {
          // telemetry-exempt: return a bounded result without exposing instruction text or native paths.
          if (error instanceof InstructionCreationError) {
            if (error.fileWritten === null || error.directoryCreated === null) return { status: 'unknown' };
            if (error.directoryCreated) return { status: 'directory_created' };
          }
          if (effectStarted) return { status: 'unknown' };
          return { status: error instanceof Error && error.message === 'local_instructions_stale' ? 'stale' : 'not_applied' };
        }
      });
    } catch {
      // telemetry-exempt: transition admission failed before the operation callback.
      return { status: 'not_applied' };
    }
  }
  return { read, save };
}
