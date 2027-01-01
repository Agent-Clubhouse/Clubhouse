import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT, type RemoteFileWatchEvent } from '../../shared/remote-file-watch';
import { getAllowedRoots, isPathAllowed, resolveLocation, resolveRealPath } from './path-sandbox';
import { compileWatchGlob, compileWatchNoiseClassifier, extractBaseDir, isPlainFileEntry } from './file-watch-service';
import { RemoteFileWatchError, type RemoteWatchSink, type RemoteWatchSource } from './remote-file-watches';

export type NativeWatchFactory = (base: string, listener: fs.WatchListener<string>) => fs.FSWatcher;
const nativeWatch: NativeWatchFactory = (base, listener) => fs.watch(base, { recursive: true }, listener);
export interface WatchAuthority { (): Promise<void>; check(): void }
const identity = (s: fs.Stats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const fail = (code: string): never => { throw new RemoteFileWatchError(code); };
/** Same registered/canonical root policy as file reads, without logging a private watch path on refusal. */
async function allowedPath(target: string, linkItself = false): Promise<void> {
  const given = await getAllowedRoots();
  const roots = [...given, ...(await Promise.all(given.map(root => resolveRealPath(root))))];
  const resolved = await (linkItself ? resolveLocation(target) : resolveRealPath(target));
  if (!isPathAllowed(resolved, roots)) fail('watch_path_denied');
}
/** Same canonical containment and OS/path policy as file reads. root is the admitted original project/worktree root, never a caller-selected subroot. */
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
  await allowedPath(baseInput); await current();
  let baseStat = await fsp.stat(base);
  if (baseStat.isFile()) { logicalBase = path.dirname(logicalBase); baseInput = `${root}${path.sep}${logicalBase}`; base = path.dirname(base); baseStat = await fsp.stat(base); }
  if (!baseStat.isDirectory()) return fail('watch_scope_changed');
  const baseIdentity = identity(baseStat), matches = compileWatchGlob(`${canonicalRoot}${path.sep}${glob}`);
  const classifyNoise = compileWatchNoiseClassifier(glob);
  let live = true, watcher: fs.FSWatcher | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => { if (!live) fail('watch_retired'); current.check(); };
  const scope = async () => {
    check(); await current(); check();
    const [rootNow, baseNow] = await Promise.all([fsp.stat(canonicalRoot), fsp.stat(base)]);
    check();
    if (!rootNow.isDirectory() || !baseNow.isDirectory() || identity(rootNow) !== rootIdentity || identity(baseNow) !== baseIdentity) return fail('watch_scope_changed');
    const rootPath = await resolveRealPath(root); check();
    const basePath = await resolveRealPath(baseInput); check();
    if (rootPath !== canonicalRoot || basePath !== base) return fail('watch_scope_changed');
    await current(); check();
  };
  await scope();
  let queued = 0, tail: Promise<void> = Promise.resolve();
  const pending = new Map<string, RemoteFileWatchEvent['type']>();
  const close = () => { if (!live) return; live = false; clearTimeout(timer); pending.clear(); try { watcher?.close(); } catch { /* telemetry-exempt: a closed watcher never delivers another event from this generation. */ } };
  const stop = (reset = false) => { if (!live) return; close(); if (reset) sink.reset(); else sink.error('watch_failed'); };
  const flush = async () => {
    clearTimeout(timer); timer = undefined;
    if (!live || !pending.size) return;
    const events = [...pending].map(([filePath, type]) => ({ path: filePath, type })); pending.clear();
    try {
      await scope();
      const contained: RemoteFileWatchEvent[] = [];
      for (const event of events) {
        check();
        const full = path.join(canonicalRoot, event.path);
        let location: string;
        try { location = await (event.type === 'deleted' ? resolveLocation(full) : resolveRealPath(full)); }
        catch {
          // telemetry-exempt: an unresolvable leaf (including a link loop) cannot poison its siblings.
          // The final scope check still retires an invalid root or native base.
          continue;
        }
        check();
        if (!isPathAllowed(location, [canonicalRoot])) continue;
        contained.push(event);
      }
      await scope(); check(); if (contained.length) sink.events(contained);
    } catch { /* telemetry-exempt: the watch is stopped and the sink is told watch_failed */ stop(); }
  };
  const event = async (nativeType: string, filename: string | Buffer | null) => {
    if (!live) return; check();
    if (nativeType !== 'change' && nativeType !== 'rename') { stop(true); return; }
    if (filename === null || filename.toString() === '') { stop(true); return; }
    const name = filename.toString();
    if (Buffer.byteLength(name) > LIMIT.pathBytes || path.isAbsolute(name) || path.win32.isAbsolute(name) || /^[a-z]:/i.test(name) || name.includes('\0') || name.split(/[\\/]/).includes('..')) { stop(true); return; }
    const full = path.join(canonicalRoot, logicalBase, name);
    if (!matches(full)) return;
    let real: string;
    try { real = await resolveRealPath(full); }
    catch {
      // telemetry-exempt: refuse this leaf; a root/base resolution failure must still retire the watch.
      await scope(); return;
    }
    if (!live) return; check();
    // Skipping one leaf must not mask retirement of the admitted root or native base.
    if (!isPathAllowed(real, [canonicalRoot])) { await scope(); return; }
    let type: RemoteFileWatchEvent['type'] = 'modified';
    if (nativeType === 'rename') {
      try { await fsp.lstat(full); type = 'created'; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; type = 'deleted'; }
    }
    if (!live) return; check();
    const checked = type === 'deleted' ? await resolveLocation(full) : real;
    if (!live) return; check();
    if (!isPathAllowed(checked, [canonicalRoot])) { await scope(); return; }
    await allowedPath(full, type === 'deleted'); if (!live) return; check(); await scope();
    if (!live) return; current.check();
    const relative = path.relative(canonicalRoot, full).split(path.sep).join('/');
    if (!relative || Buffer.byteLength(relative) > LIMIT.pathBytes || relative.startsWith('../')) { stop(true); return; }
    pending.set(relative, type);
    if (pending.size >= LIMIT.pending) { await flush(); return; }
    if (!timer) { timer = setTimeout(() => { enqueue(flush); }, LIMIT.debounceMs); timer.unref?.(); }
  };
  const enqueue = (work: () => Promise<void>) => {
    if (!live) return;
    try { check(); } catch { /* telemetry-exempt: the watch is stopped and the sink is told watch_failed */ stop(); return; }
    if (queued >= LIMIT.pending) { stop(true); return; }
    queued++;
    tail = tail.then(() => { if (live) { check(); return work(); } }).catch(() => { stop(); }).finally(() => { queued--; });
  };
  check();
  try {
    watcher = createWatcher(base, (nativeType, filename) => {
      // Dropped before queueing: an install could otherwise fill the queue and reset the stream.
      const name = filename ? filename.toString() : '';
      const noise = name ? classifyNoise(nativeType, name) : 'keep';
      if (noise === 'drop') return;
      if (noise === 'drop-unless-file') {
        // Named like a churn folder: its own 'change' is churn, a plain file's is not.
        // Looked at before queueing too, for the same reason.
        void isPlainFileEntry(path.join(base, name)).then(isFile => { if (isFile) enqueue(() => event(nativeType, filename)); });
        return;
      }
      enqueue(() => event(nativeType, filename));
    });
    watcher.on('error', () => stop());
    current.check();
    return { close };
  } catch { /* telemetry-exempt: the watch is refused as watch_failed */ close(); return fail('watch_failed'); }
}
