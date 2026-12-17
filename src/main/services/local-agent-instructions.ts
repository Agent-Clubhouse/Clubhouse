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
export class LocalInstructionsStaleError extends Error {
  constructor() {
    super('local_instructions_stale');
    this.name = 'LocalInstructionsStaleError';
  }
}

const stale = (): never => { throw new LocalInstructionsStaleError(); };

interface WalkIo { lstat(file: string): fs.BigIntStats; readlink(file: string): string }
const nativeWalkIo: WalkIo = {
  lstat: file => fs.lstatSync(file, { bigint: true }),
  readlink: file => fs.readlinkSync(file),
};
/** Resolve components before '..', including links in parents and inside link expansions.
 * The path/fs seam lets every host exercise drive and UNC paths without a Windows disk.
 */
export function walkLocalInstructions(primary: string, paths: typeof path.win32 = path, io: WalkIo = nativeWalkIo): Walk {
  const windows = paths.sep === '\\';
  const components = (value: string) => {
    const root = paths.parse(value).root;
    // Strip the entire drive/UNC root before splitting; it is never a child component.
    const tail = value.slice(root.length);
    return { root, parts: (windows ? tail.replace(/\//g, '\\') : tail).split(paths.sep).filter(Boolean) };
  };
  const selected = components(primary);
  if (!paths.isAbsolute(primary) || windows && selected.root.length === 1) throw new Error('local_instructions_invalid_selection');
  let pending = selected.parts.map(part => ({ part, required: false }));
  let current = selected.root, links = 0;
  const rows: Row[] = [];
  const witnessRoot = () => {
    const stat = io.lstat(current);
    if (!stat.isDirectory()) throw new Error('local_instructions_invalid_root');
    rows.push({ path: current, kind: 'directory', identity: identity(stat) });
  };
  witnessRoot();
  while (pending.length) {
    const { part, required } = pending.shift()!;
    if (part === '.') continue;
    if (part === '..') { current = paths.dirname(current); continue; }
    const next = paths.join(current, part);
    let stat: fs.BigIntStats;
    try { stat = io.lstat(next); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || required || pending.some(p => p.required || p.part === '..')) throw error;
      return { rows, file: paths.join(next, ...pending.map(p => p.part)), missing: true };
    }
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw new Error('local_instructions_link_loop');
      const link = io.readlink(next), target = components(link);
      rows.push({ path: next, kind: 'link', identity: version(stat), link });
      // Drive-relative links depend on an ambient per-drive working directory.
      if (windows && /^[a-z]:/i.test(link) && !paths.isAbsolute(link)) throw new Error('local_instructions_invalid_link');
      if (windows ? /[\\/]$/.test(link) : link.endsWith(paths.sep)) target.parts.push('.');
      pending = [...target.parts.map(part => ({ part, required: true })), ...pending];
      if (target.root) {
        // A root-relative Windows link stays on the containing link's volume.
        current = windows && target.root.length === 1 ? paths.parse(current).root : target.root;
        witnessRoot();
      }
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
  const original = walkLocalInstructions(primary), source = original.missing ? undefined : readRegular(original.file);
  const current = (createdParents = false) => {
    const now = walkLocalInstructions(primary);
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
        const now = walkLocalInstructions(primary);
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
          return { status: error instanceof LocalInstructionsStaleError ? 'stale' : 'not_applied' };
        }
      });
    } catch {
      // telemetry-exempt: transition admission failed before the operation callback.
      return { status: 'not_applied' };
    }
  }
  return { read, save };
}
