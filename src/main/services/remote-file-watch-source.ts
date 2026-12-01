import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT, type RemoteFileWatchEvent } from '../../shared/remote-file-watch';
import { assertAllowedPath, isPathAllowed, resolveLocation, resolveRealPath } from './path-sandbox';
import { compileWatchGlob, extractBaseDir } from './file-watch-service';
import { RemoteFileWatchError, type RemoteWatchSink, type RemoteWatchSource } from './remote-file-watches';

export type NativeWatchFactory = (base: string, listener: fs.WatchListener<string>) => fs.FSWatcher;
const nativeWatch: NativeWatchFactory = (base, listener) => fs.watch(base, { recursive: true }, listener);
export interface WatchAuthority { (): Promise<void>; check(): void }
const identity = (s: fs.Stats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const fail = (code: string): never => { throw new RemoteFileWatchError(code); };
/** The same canonical containment and OS/path policy as projectFileOperation's file reads. */
export async function openRemoteFileWatch(root: string, glob: string, current: WatchAuthority, sink: RemoteWatchSink, createWatcher: NativeWatchFactory = nativeWatch): Promise<RemoteWatchSource> {
  if (!glob || Buffer.byteLength(glob) > LIMIT.pathBytes || glob.includes('\0') || path.isAbsolute(glob) || path.win32.isAbsolute(glob)
    || glob.split(/[\\/]/).includes('..')) return fail('watch_invalid');
  await current();
  const canonicalRoot = await resolveRealPath(root);
  const rootStat = await fsp.stat(canonicalRoot); if (!rootStat.isDirectory()) return fail('watch_scope_changed');
  const rootIdentity = identity(rootStat);
  let logicalBase = extractBaseDir(glob);
  let baseInput = `${root}${path.sep}${logicalBase}`;
  let base = await resolveRealPath(baseInput);
  if (!isPathAllowed(base, [canonicalRoot])) return fail('watch_path_denied');
  await assertAllowedPath(baseInput); await current();
  let baseStat = await fsp.stat(base);
  if (baseStat.isFile()) { logicalBase = path.dirname(logicalBase); baseInput = `${root}${path.sep}${logicalBase}`; base = path.dirname(base); baseStat = await fsp.stat(base); }
  if (!baseStat.isDirectory()) return fail('watch_scope_changed');
  const baseIdentity = identity(baseStat), matches = compileWatchGlob(`${canonicalRoot}${path.sep}${glob}`);
  const scope = async () => {
    await current();
    const [rootNow, baseNow] = await Promise.all([fsp.stat(canonicalRoot), fsp.stat(base)]);
    if (!rootNow.isDirectory() || !baseNow.isDirectory() || identity(rootNow) !== rootIdentity || identity(baseNow) !== baseIdentity
      || await resolveRealPath(root) !== canonicalRoot || await resolveRealPath(baseInput) !== base) return fail('watch_scope_changed');
    await current(); current.check();
  };
  await scope();
  let live = true, watcher: fs.FSWatcher | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let queued = 0, tail: Promise<void> = Promise.resolve();
  const pending = new Map<string, RemoteFileWatchEvent['type']>();
  const close = () => { if (!live) return; live = false; clearTimeout(timer); pending.clear(); try { watcher?.close(); } catch { /* A closed watcher never delivers another event from this generation. */ } };
  const stop = (reset = false) => { if (!live) return; close(); if (reset) sink.reset(); else sink.error('watch_failed'); };
  const flush = async () => {
    clearTimeout(timer); timer = undefined;
    if (!live || !pending.size) return;
    const events = [...pending].map(([filePath, type]) => ({ path: filePath, type })); pending.clear();
    try { await scope(); if (live) { current.check(); sink.events(events); } } catch { stop(); }
  };
  const event = async (nativeType: string, filename: string | Buffer | null) => {
    if (!live) return;
    if (filename === null || filename.toString() === '') { stop(true); return; }
    const name = filename.toString();
    if (Buffer.byteLength(name) > LIMIT.pathBytes || path.isAbsolute(name) || name.includes('\0') || name.split(/[\\/]/).includes('..')) { stop(true); return; }
    const full = path.join(canonicalRoot, logicalBase, name);
    if (!matches(full)) return;
    const real = await resolveRealPath(full);
    if (!isPathAllowed(real, [canonicalRoot])) return fail('watch_path_denied');
    let type: RemoteFileWatchEvent['type'] = 'modified';
    if (nativeType === 'rename') {
      try { await fsp.lstat(full); type = 'created'; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; type = 'deleted'; }
    }
    const checked = type === 'deleted' ? await resolveLocation(full) : real;
    if (!isPathAllowed(checked, [canonicalRoot])) return fail('watch_path_denied');
    await assertAllowedPath(full, { linkItself: type === 'deleted' }); await scope();
    if (!live) return; current.check();
    const relative = path.relative(canonicalRoot, full).split(path.sep).join('/');
    if (!relative || Buffer.byteLength(relative) > LIMIT.pathBytes || relative.startsWith('../')) { stop(true); return; }
    pending.set(relative, type);
    if (pending.size >= LIMIT.pending) { await flush(); return; }
    clearTimeout(timer); timer = setTimeout(() => { void flush(); }, LIMIT.debounceMs); timer.unref?.();
  };
  current.check();
  try {
    watcher = createWatcher(base, (nativeType, filename) => {
      if (!live) return;
      if (queued >= LIMIT.pending) { stop(true); return; }
      queued++;
      tail = tail.then(() => event(nativeType, filename)).catch(() => { stop(); }).finally(() => { queued--; });
    });
    watcher.on('error', () => stop());
    current.check();
    return { close };
  } catch { close(); return fail('watch_failed'); }
}
