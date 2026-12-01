import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileWatchTarget } from './annex-file-watch-target';
import { AnnexStreamScopes } from './annex-stream-scope';
import { RemoteFileWatches } from './remote-file-watches';
import { devicesChanged, onDevicePresenceChanged } from './annex-device-signal';
vi.mock('./project-store', () => ({ list: vi.fn(async () => []) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import * as projectStore from './project-store';
import { appLog } from './log-service';
let root: string, live: boolean, ownerChanged: () => void, service: RemoteFileWatches;
let scopes: AnnexStreamScopes<EventEmitter>, ws: EventEmitter, closes: ReturnType<typeof vi.spyOn>[];
beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'watch-scope-native-')); await fsp.writeFile(path.join(root, 'inert.txt'), 'inert');
  vi.mocked(projectStore.list).mockResolvedValue([{ id: 'p', name: 'p', path: root }] as never);
  scopes = new AnnexStreamScopes(); ws = new EventEmitter(); live = true; closes = []; ownerChanged = () => {};
  service = new RemoteFileWatches(listener => { ownerChanged = listener; const off = onDevicePresenceChanged(() => { scopes.revalidate(); listener(); }); return off; });
});
afterEach(async () => { service.dispose(); scopes.clear(); vi.useRealTimers(); vi.restoreAllMocks(); await fsp.rm(root, { recursive: true, force: true }); });
function target(owner = 'original-pair-direct', socket = ws) {
  const check = () => { if (!live) throw new Error('/private/authority details'); };
  const scope = scopes.capture(scopes.issue(socket, owner, check), owner);
  const authority = Object.assign(async () => { scope.current(); check(); }, { check: () => { scope.current(); check(); } });
  return fileWatchTarget(root, '**/*', authority, listener => scope.onRetired(listener), (base, listener) => {
    const native = fs.watch(base, { recursive: true }, listener); closes.push(vi.spyOn(native, 'close')); return native;
  });
}
it.each(['socket', 'pairing', 'host'])('tears down the actual native host watch immediately on %s retirement without a new poll', async kind => {
  const ticket = await service.start('owner', 'window', { version: 1, target: { projectId: 'p' }, glob: '**/*' }, target());
  expect(closes).toHaveLength(1); expect(closes[0]).not.toHaveBeenCalled();
  if (kind === 'socket') ws.emit('close');
  else if (kind === 'pairing') { live = false; devicesChanged(); }
  else service.dispose();
  expect(closes[0]).toHaveBeenCalledTimes(1);
  if (kind !== 'host') await expect(service.poll('owner', 'window', ticket, 0, new AbortController().signal)).rejects.toThrow('watch_authorization_revoked');
  expect(appLog).not.toHaveBeenCalled();
});
it('host lease expiry closes the actual native watcher on its timer without a new poll', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  await service.start('owner', 'window', { version: 1, target: { projectId: 'p' }, glob: '**/*' }, target());
  await vi.advanceTimersByTimeAsync(59999); expect(closes[0]).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(closes[0]).toHaveBeenCalledTimes(1);
});
it('project owner invalidation closes the native watch without exposing its registered root', async () => {
  const ticket = await service.start('owner', 'window', { version: 1, target: { projectId: 'p' }, glob: '**/*' }, target());
  live = false; ownerChanged(); expect(closes[0]).toHaveBeenCalledTimes(1);
  await expect(service.poll('owner', 'window', ticket, 0, new AbortController().signal)).rejects.toThrow('watch_authorization_revoked');
  expect(appLog).not.toHaveBeenCalled();
});
it('the original scope token cannot be captured for another principal or transport and a replacement cannot inherit it', () => {
  const token = scopes.issue(ws, 'pair-direct', () => {});
  expect(() => scopes.capture(token, 'pair-reverse')).toThrow('annex_stream_scope_retired');
  expect(() => scopes.capture(token, 'other-pair-direct')).toThrow('annex_stream_scope_retired');
  scopes.issue(new EventEmitter(), 'pair-direct', () => {}); ws.emit('close');
  expect(() => scopes.capture(token, 'pair-direct')).toThrow('annex_stream_scope_retired'); expect(closes).toHaveLength(0);
});

it('retirement while initial authority awaits prevents any native construction and closes the reserved lease', async () => {
  const token = scopes.issue(ws, 'owner', () => {}), scope = scopes.capture(token, 'owner');
  let release!: () => void;
  const authority = Object.assign(async () => { await new Promise<void>(resolve => { release = resolve; }); scope.current(); }, { check: scope.current });
  const factory = vi.fn((base: string, listener: fs.WatchListener<string>) => fs.watch(base, { recursive: true }, listener));
  const work = service.start('owner', 'window', { version: 1, target: { projectId: 'p' }, glob: '**/*' }, fileWatchTarget(root, '**/*', authority, listener => scope.onRetired(listener), factory));
  const refused = expect(work).rejects.toThrow('watch_failed'); ws.emit('close'); release(); await refused;
  expect(factory).not.toHaveBeenCalled(); expect(closes).toHaveLength(0);
});
