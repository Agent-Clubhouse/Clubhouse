import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openRemoteFileWatch, type NativeWatchFactory, type WatchAuthority } from './remote-file-watch-source';
import { RemoteFileWatches, type RemoteWatchSink, type RemoteWatchSource } from './remote-file-watches';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT } from '../../shared/remote-file-watch';
import { devicesChanged, onDevicePresenceChanged } from './annex-device-signal';
vi.mock('./project-store', () => ({ list: vi.fn(async () => []) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import * as projectStore from './project-store';
import { appLog } from './log-service';
import * as sandbox from './path-sandbox';
let parent: string, root: string, outside: string, live: boolean;
let current: WatchAuthority & ReturnType<typeof vi.fn>, sink: RemoteWatchSink;
let callback: fs.WatchListener<string>, watcher: EventEmitter & { close: ReturnType<typeof vi.fn> }, factory: ReturnType<typeof vi.fn<NativeWatchFactory>>;
const sources: RemoteWatchSource[] = [];
const services: RemoteFileWatches[] = [];
async function until(condition: () => boolean) {
  const deadline = performance.now() + 3000;
  while (!condition()) { if (performance.now() >= deadline) throw new Error('fixture callback deadline'); await nextTurn(); }
}
async function settledEvent(type: fs.WatchEventType, name: string) {
  const before = current.mock.calls.length; callback(type, name);
  await until(() => current.mock.calls.length >= before + 2 || vi.mocked(sink.error).mock.calls.length > 0 || vi.mocked(sink.reset).mock.calls.length > 0);
  await nextTurn();
}
beforeEach(async () => {
  live = true; parent = await fsp.mkdtemp(path.join(os.tmpdir(), 'remote-watch-inert-')); root = path.join(parent, 'project'); outside = path.join(parent, 'outside');
  await fsp.mkdir(path.join(root, 'src'), { recursive: true }); await fsp.mkdir(outside);
  await fsp.writeFile(path.join(root, 'src', 'a.txt'), 'inert'); await fsp.writeFile(path.join(outside, 'private.txt'), 'outside inert fixture');
  vi.mocked(projectStore.list).mockResolvedValue([{ id: 'project', name: 'fixture', path: root }] as Awaited<ReturnType<typeof projectStore.list>>);
  const check = vi.fn(() => { if (!live) throw new Error('private authority detail'); });
  current = Object.assign(vi.fn(async () => { check(); }), { check });
  sink = { events: vi.fn(), reset: vi.fn(), error: vi.fn() };
  watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
  factory = vi.fn((_base, listener) => { callback = listener; watcher = Object.assign(new EventEmitter(), { close: vi.fn() }); return watcher as unknown as fs.FSWatcher; });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  for (const service of services.splice(0)) service.dispose();
  for (const source of sources.splice(0)) source.close();
  vi.useRealTimers(); vi.restoreAllMocks(); await fsp.rm(parent, { recursive: true, force: true });
});
async function open(glob = '**/*', base = root, output = sink, create = factory) {
  const source = await openRemoteFileWatch(base, glob, current, output, create); sources.push(source); return source;
}
it('batches at 200ms without postponing a batch for a steady stream; emits only relative paths', async () => {
  await open(); await settledEvent('change', 'src/a.txt'); await vi.advanceTimersByTimeAsync(100);
  await settledEvent('change', 'src/a.txt'); await vi.advanceTimersByTimeAsync(99); expect(sink.events).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); await until(() => vi.mocked(sink.events).mock.calls.length === 1);
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]);
  expect(JSON.stringify(vi.mocked(sink.events).mock.calls)).not.toContain(parent);
});
it.each(['change', 'rename'] as const)('stops a delayed %s callback after disposal without a late event or error', async type => {
  const source = await open(); let release!: () => void;
  current.mockImplementationOnce(async () => { current.check(); await new Promise<void>(resolve => { release = resolve; }); });
  callback(type, 'src/a.txt'); await until(() => typeof release === 'function'); source.close(); release();
  await nextTurn(); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs * 2); await nextTurn();
  callback('change', 'src/a.txt'); watcher.emit('error', new Error('/private/native secret'));
  expect(watcher.close).toHaveBeenCalledTimes(1); expect(sink.events).not.toHaveBeenCalled(); expect(sink.error).not.toHaveBeenCalled(); expect(sink.reset).not.toHaveBeenCalled();
});
it('stops a flush awaiting authority and cannot deliver into a replacement watcher', async () => {
  const oldSink = sink, old = await open(), oldCallback = callback;
  await settledEvent('change', 'src/a.txt'); let release!: () => void;
  current.mockImplementationOnce(async () => { current.check(); await new Promise<void>(resolve => { release = resolve; }); });
  await vi.advanceTimersByTimeAsync(LIMIT.debounceMs); await until(() => typeof release === 'function'); old.close();
  sink = { events: vi.fn(), reset: vi.fn(), error: vi.fn() }; await open(); release(); oldCallback('change', 'src/a.txt'); await nextTurn();
  expect(oldSink.events).not.toHaveBeenCalled(); expect(sink.events).not.toHaveBeenCalled();
  await settledEvent('change', 'src/a.txt'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs); await until(() => vi.mocked(sink.events).mock.calls.length === 1);
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]);
});
it('refuses an outside symlink watch base before constructing any native watcher', async () => {
  await fsp.symlink(outside, path.join(root, 'escape'), 'junction');
  await expect(open('escape/**/*')).rejects.toThrow('watch_path_denied'); expect(factory).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled();
});
it('skips an individually escaping symlink event while the same native watch continues safely', async () => {
  await fsp.symlink(outside, path.join(root, 'escape'), 'junction'); await open();
  const before = current.mock.calls.length; callback('change', 'escape/private.txt'); callback('change', 'src/a.txt');
  // Both the skipped leaf and valid sibling must finish their own asynchronous scope checks.
  await until(() => current.mock.calls.length >= before + 4 || vi.mocked(sink.error).mock.calls.length > 0); await nextTurn();
  expect(sink.error).not.toHaveBeenCalled(); expect(watcher.close).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs); await until(() => vi.mocked(sink.events).mock.calls.length === 1);
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]);
});
it('rechecks queued event containment at flush after a symlink changes target', async () => {
  const alias = path.join(root, 'alias'); await fsp.symlink(path.join(root, 'src'), alias, 'junction'); await open();
  await settledEvent('change', 'alias/a.txt'); await settledEvent('change', 'src/a.txt'); await fsp.unlink(alias); await fsp.symlink(outside, alias, 'junction');
  await vi.advanceTimersByTimeAsync(LIMIT.debounceMs); await until(() => vi.mocked(sink.events).mock.calls.length === 1);
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]); expect(sink.error).not.toHaveBeenCalled(); expect(watcher.close).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled();
});
it('retires an original root alias retargeted while the native handle still observes the old directory', async () => {
  const alias = path.join(parent, 'project-link'); await fsp.symlink(root, alias, 'junction');
  await open('**/*', alias); await fsp.unlink(alias); await fsp.symlink(outside, alias, 'junction'); callback('change', 'src/a.txt');
  await until(() => vi.mocked(sink.error).mock.calls.length > 0); expect(sink.events).not.toHaveBeenCalled(); expect(watcher.close).toHaveBeenCalledTimes(1);
});
it.each(['root', 'base'] as const)('retires an original %s replaced by an outside symlink before silently skipping a change', async selected => {
  await open('src/**/*');
  const directory = selected === 'root' ? root : path.join(root, 'src');
  await fsp.rename(directory, path.join(parent, 'retained-original')); await fsp.symlink(outside, directory, 'junction');
  callback('change', 'private.txt'); await until(() => vi.mocked(sink.error).mock.calls.length === 1);
  expect(sink.error).toHaveBeenCalledExactlyOnceWith('watch_failed'); expect(sink.events).not.toHaveBeenCalled(); expect(watcher.close).toHaveBeenCalledTimes(1); expect(appLog).not.toHaveBeenCalled();
});
it.each(['root', 'base'] as const)('rechecks original %s after a deleted location escapes during resolution, rather than silently skipping it', async selected => {
  await open('src/**/*'); await fsp.unlink(path.join(root, 'src', 'a.txt'));
  const original = sandbox.resolveLocation;
  vi.spyOn(sandbox, 'resolveLocation').mockImplementationOnce(async target => {
    const directory = selected === 'root' ? root : path.join(root, 'src');
    await fsp.rename(directory, path.join(parent, 'retained-original')); await fsp.symlink(outside, directory, 'junction');
    return original(target);
  });
  callback('rename', 'a.txt'); await until(() => vi.mocked(sink.error).mock.calls.length === 1);
  expect(sink.error).toHaveBeenCalledExactlyOnceWith('watch_failed'); expect(sink.events).not.toHaveBeenCalled(); expect(watcher.close).toHaveBeenCalledTimes(1); expect(appLog).not.toHaveBeenCalled();
});
it('preserves an admitted inside-root alias and deletion events as relative logical paths', async () => {
  await fsp.symlink(path.join(root, 'src'), path.join(root, 'alias'), 'junction'); await open('alias/**/*.txt');
  await settledEvent('change', 'a.txt'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs); await until(() => vi.mocked(sink.events).mock.calls.length === 1);
  expect(sink.events).toHaveBeenLastCalledWith([{ type: 'modified', path: 'alias/a.txt' }]);
  await fsp.unlink(path.join(root, 'src', 'a.txt')); await settledEvent('rename', 'a.txt'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  await until(() => vi.mocked(sink.events).mock.calls.length === 2); expect(sink.events).toHaveBeenLastCalledWith([{ type: 'deleted', path: 'alias/a.txt' }]);
});
it.each([null, '../private', '/private', 'C:\\private', 'C:private', 'bad\0name'])('resets and stops an ambiguous/escaping native name %s', async name => {
  await open(); callback('change', name); await until(() => vi.mocked(sink.reset).mock.calls.length === 1);
  expect(watcher.close).toHaveBeenCalledTimes(1); expect(sink.events).not.toHaveBeenCalled();
});
it('stops an active native error with only a sanitized failure and never delivers its later callbacks', async () => {
  await open(); watcher.emit('error', new Error(`/private/native/${parent}/secret`));
  expect(sink.error).toHaveBeenCalledExactlyOnceWith('watch_failed'); expect(watcher.close).toHaveBeenCalledTimes(1);
  callback('change', 'src/a.txt'); await nextTurn(); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  expect(sink.events).not.toHaveBeenCalled(); expect(JSON.stringify(vi.mocked(sink.error).mock.calls)).not.toContain(parent); expect(appLog).not.toHaveBeenCalled();
});
it('refuses a revoked native callback before doing another catalog/path lookup', async () => {
  await open(); const priorReads = vi.mocked(projectStore.list).mock.calls.length; live = false; callback('change', 'src/a.txt');
  expect(watcher.close).toHaveBeenCalledTimes(1); expect(sink.error).toHaveBeenCalledExactlyOnceWith('watch_failed');
  await nextTurn(); expect(projectStore.list).toHaveBeenCalledTimes(priorReads); expect(sink.events).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled();
});
it('resets bounded native backlog rather than replaying late callbacks', async () => {
  await open(); for (let i = 0; i <= LIMIT.pending; i++) callback('change', 'src/a.txt');
  expect(sink.reset).toHaveBeenCalledTimes(1); expect(watcher.close).toHaveBeenCalledTimes(1);
  await nextTurn(); expect(sink.events).not.toHaveBeenCalled();
});
it('closes a real temporary native handle on the actual owner-presence signal without any poll', async () => {
  vi.useRealTimers(); const close = vi.fn();
  const native: NativeWatchFactory = (base, listener) => { const handle = fs.watch(base, { recursive: true }, listener); const original = handle.close.bind(handle); vi.spyOn(handle, 'close').mockImplementation(() => { close(); original(); }); return handle; };
  const service = new RemoteFileWatches(onDevicePresenceChanged); services.push(service);
  await service.start('original-pair', 'window', { version: 1, target: { projectId: 'project' }, glob: '**/*' }, { current: current.check, open: next => openRemoteFileWatch(root, '**/*', current, next, native) });
  live = false; devicesChanged(); expect(close).toHaveBeenCalledTimes(1);
});
it('closes a real temporary native handle when its host lease expires, without another poll', async () => {
  const close = vi.fn(); let now = 0;
  const native: NativeWatchFactory = (base, listener) => { const handle = fs.watch(base, { recursive: true }, listener); const original = handle.close.bind(handle); vi.spyOn(handle, 'close').mockImplementation(() => { close(); original(); }); return handle; };
  const service = new RemoteFileWatches(onDevicePresenceChanged, () => now); services.push(service);
  await service.start('original-pair', 'window', { version: 1, target: { projectId: 'project' }, glob: '**/*' }, { current: current.check, open: next => openRemoteFileWatch(root, '**/*', current, next, native) });
  now = LIMIT.leaseMs; await vi.advanceTimersByTimeAsync(LIMIT.leaseMs); expect(close).toHaveBeenCalledTimes(1);
});

it.each(['arrival', 'flush'] as const)('skips an ELOOP leaf at %s and flushes valid siblings', async phase => {
  const alias = path.join(root, 'alias');
  await fsp.symlink(path.join(root, 'src'), alias, 'junction'); await open();
  if (phase === 'flush') await settledEvent('change', 'alias/a.txt');
  await fsp.unlink(alias); await fsp.symlink(alias, alias);
  await settledEvent('change', 'src/a.txt');
  if (phase === 'arrival') {
    const before = current.mock.calls.length; callback('change', 'alias/a.txt');
    await until(() => current.mock.calls.length >= before + 2 || vi.mocked(sink.error).mock.calls.length > 0);
    await nextTurn();
  }
  await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  await until(() => vi.mocked(sink.events).mock.calls.length === 1 || vi.mocked(sink.error).mock.calls.length > 0);
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]);
  expect(sink.error).not.toHaveBeenCalled(); expect(watcher.close).not.toHaveBeenCalled();
});
it('drops dependency and build churn before queueing, so an install cannot reset the stream (#1696)', async () => {
  await open();
  for (let i = 0; i <= LIMIT.pending; i++) callback('rename', `node_modules/pkg/file-${i}.js`);
  callback('change', 'dist/app.js');
  await settledEvent('change', 'src/a.txt'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  await until(() => vi.mocked(sink.events).mock.calls.length === 1 || vi.mocked(sink.reset).mock.calls.length > 0);
  expect(sink.reset).not.toHaveBeenCalled();
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]);
});
it('delivers events from a folder the glob names with braces, and still drops the others (#5594)', async () => {
  await fsp.mkdir(path.join(root, 'dist'), { recursive: true }); await fsp.writeFile(path.join(root, 'dist', 'app.js'), 'inert');
  await open('**/{dist,build}/**');
  callback('change', 'node_modules/pkg/index.js');
  await settledEvent('change', 'dist/app.js'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  await until(() => vi.mocked(sink.events).mock.calls.length === 1 || vi.mocked(sink.reset).mock.calls.length > 0);
  expect(sink.reset).not.toHaveBeenCalled();
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'dist/app.js' }]);
});
it('reports a change to a plain file named like an excluded folder, but not to a folder, without queueing the folder (#5594)', async () => {
  await fsp.writeFile(path.join(root, 'dist'), 'a file called dist');
  await fsp.mkdir(path.join(root, 'node_modules')); await fsp.mkdir(path.join(root, 'src', 'coverage'));
  await open();
  callback('change', 'node_modules'); callback('change', 'src/coverage');
  await settledEvent('change', 'dist'); await settledEvent('change', 'src/a.txt'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  await until(() => vi.mocked(sink.events).mock.calls.length === 1 || vi.mocked(sink.reset).mock.calls.length > 0);
  expect(sink.reset).not.toHaveBeenCalled();
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'dist' }, { type: 'modified', path: 'src/a.txt' }]);
});
it('drops a change to an excluded-looking entry that is gone, and a folder named in the middle of a path (#5594)', async () => {
  await fsp.mkdir(path.join(root, 'coverage')); await fsp.writeFile(path.join(root, 'coverage', 'lcov.info'), 'inert');
  await open();
  callback('change', 'dist'); callback('change', 'coverage/lcov.info');
  await settledEvent('change', 'src/a.txt'); await vi.advanceTimersByTimeAsync(LIMIT.debounceMs);
  await until(() => vi.mocked(sink.events).mock.calls.length === 1 || vi.mocked(sink.reset).mock.calls.length > 0);
  expect(sink.events).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: 'src/a.txt' }]);
});
