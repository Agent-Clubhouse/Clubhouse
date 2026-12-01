import { createFilesAPI } from './plugin-api-files';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { remoteFiles, rebindRemoteFiles } from './remote-files';
import { useRemoteWatchStatus, copyRemoteWatchCapability, remoteWatchCapability } from './remote-file-watch';
import { useAnnexClientStore } from '../stores/annexClientStore';
import type { RemoteFileWatchUpdate } from '../../shared/remote-file-watch';
const callbacks = new Set<(value: RemoteFileWatchUpdate) => void>();
const disposables: Array<{ dispose(): void }> = [];
let start: ReturnType<typeof vi.fn>, stop: ReturnType<typeof vi.fn>;
beforeEach(() => {
  callbacks.clear(); start = vi.fn(async () => {}); stop = vi.fn(async () => {});
  window.clubhouse.annexClient.fileWatchStart = start; window.clubhouse.annexClient.fileWatchStop = stop;
  window.clubhouse.annexClient.onFileWatchEvent = vi.fn(callback => { callbacks.add(callback); return () => { callbacks.delete(callback); }; });
  useAnnexClientStore.setState({ satellites: [{ id: 'host', fingerprint: 'pin', state: 'connected', connectionGeneration: 1 }] as never });
});
afterEach(() => { for (const disposable of disposables.splice(0)) disposable.dispose(); });
const emit = (value: RemoteFileWatchUpdate) => act(() => { for (const callback of callbacks) callback(value); });
it('the actual remote plugin API retains a no-op Disposable for missing files.watch permission before any IPC, and permits an admitted manifest', async () => {
  const context = { pluginId: 'watch-fixture', pluginPath: '/unused', scope: 'project', projectId: 'remote||host||project', projectPath: '__remote__', subscriptions: [], settings: {} };
  const denied = createFilesAPI(context as never, { permissions: [] } as never);
  const callback = vi.fn(), disposable = denied.watch('**/*', callback); disposable.dispose();
  expect(callback).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
  const admitted = createFilesAPI(context as never, { permissions: ['files.watch'] } as never);
  disposables.push(admitted.watch('**/*', vi.fn())); expect(start).toHaveBeenCalledTimes(1); await act(async () => {});
});
it('retains public Disposable and passes only the intended root, agent and relative glob', async () => {
  const callback = vi.fn(), permission = vi.fn(), api = remoteFiles('host', 'project', '/host/worktree', 'agent', permission);
  disposables.push(api.watch('src/**/*', callback)); await act(async () => {});
  const id = start.mock.calls[0][1]; expect(permission).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledExactlyOnceWith('host', id, { version: 1, target: { projectId: 'project', root: '/host/worktree', agentId: 'agent' }, glob: 'src/**/*' });
  emit({ watch: 'other-window-watch', state: 'active', events: [{ type: 'modified', path: 'src/a.txt' }] }); expect(callback).not.toHaveBeenCalled();
  emit({ watch: id, state: 'active', events: [{ type: 'modified', path: 'src/a.txt' }] }); expect(callback).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: '/host/worktree/src/a.txt' }]);
  expect(Object.keys(disposables[0])).toEqual(['dispose']);
});
it('keeps capability non-enumerable and preserves its permission only through trusted copying/rebinding', () => {
  const permission = vi.fn(() => { throw new Error('files.watch denied'); });
  const source = remoteFiles('host', 'project', '/host/root', undefined, permission);
  const spread = { ...source }; expect(remoteWatchCapability(spread)).toBeUndefined();
  const symbol = Object.getOwnPropertySymbols(source).find(key => Reflect.get(source, key) === remoteWatchCapability(source))!;
  expect(Object.getOwnPropertyDescriptor(source, symbol)?.enumerable).toBe(false);
  const original = copyRemoteWatchCapability(source, spread);
  expect(Object.getOwnPropertyDescriptor(original, symbol)?.enumerable).toBe(false);
  const rebound = rebindRemoteFiles(original, 'host', 'project', '/host/worktree', 'agent');
  expect(() => rebound.watch('**/*', vi.fn())).toThrow('files.watch denied'); expect(permission).toHaveBeenCalledOnce(); expect(start).not.toHaveBeenCalled();
});
it('an API without an admitted permission factory pauses honestly and never attempts host admission', () => {
  const api = remoteFiles('host', 'project'), { result } = renderHook(() => useRemoteWatchStatus(api));
  act(() => { disposables.push(api.watch('**/*', vi.fn())); }); expect(result.current.paused).toBe(true); expect(start).not.toHaveBeenCalled();
});
it('reset invokes only a coarse root change, stops events and requires explicit retry to start again', async () => {
  const api = remoteFiles('host', 'project', '/host/root', undefined, () => {}), callback = vi.fn(), { result } = renderHook(() => useRemoteWatchStatus(api));
  disposables.push(api.watch('**/*', callback)); const id = start.mock.calls[0][1];
  emit({ watch: id, state: 'reset', events: [] }); expect(callback).toHaveBeenCalledExactlyOnceWith([{ type: 'modified', path: '/host/root' }]);
  expect(result.current.paused).toBe(true); expect(start).toHaveBeenCalledTimes(1); expect(stop).toHaveBeenCalledWith(id); expect(callbacks.size).toBe(0);
  act(() => result.current.retry?.()); expect(result.current.paused).toBe(false); expect(result.current.revision).toBe(1);
  disposables.push(api.watch('**/*', callback)); expect(start).toHaveBeenCalledTimes(2); expect(start.mock.calls[1][1]).not.toBe(id); await act(async () => {});
});
it('fatal failure pauses with no plugin events or automatic POST retry', async () => {
  start.mockRejectedValue(new Error('watch_not_supported')); const callback = vi.fn(), api = remoteFiles('host', 'project', undefined, undefined, () => {}), { result } = renderHook(() => useRemoteWatchStatus(api));
  disposables.push(api.watch('**/*', callback)); await act(async () => {});
  expect(result.current.paused).toBe(true); expect(callback).not.toHaveBeenCalled(); expect(start).toHaveBeenCalledTimes(1); expect(callbacks.size).toBe(0);
});
it.each(['disconnect', 'replace', 'pair'])('retires the original renderer recipient on %s with no late delivery', async kind => {
  const api = remoteFiles('host', 'project', undefined, undefined, () => {}), callback = vi.fn(); disposables.push(api.watch('**/*', callback));
  const id = start.mock.calls[0][1], stale = [...callbacks][0];
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'host', fingerprint: kind === 'pair' ? 'replacement-pin' : 'pin', state: kind === 'disconnect' ? 'disconnected' : 'connected', connectionGeneration: kind === 'replace' ? 2 : 1 }] as never }));
  stale({ watch: id, state: 'active', events: [{ type: 'modified', path: 'secret.txt' }] }); expect(callback).not.toHaveBeenCalled(); expect(callbacks.size).toBe(0); expect(stop).toHaveBeenCalledWith(id); await act(async () => {});
});
it('disposed begin resolving late is stopped again and cannot deliver to a remount with a new id', async () => {
  let finish!: () => void; start.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const api = remoteFiles('host', 'project', undefined, undefined, () => {}), oldCallback = vi.fn(), nextCallback = vi.fn();
  const old = api.watch('**/*', oldCallback), stale = [...callbacks][0], id = start.mock.calls[0][1]; old.dispose(); disposables.push(api.watch('**/*', nextCallback));
  stale({ watch: id, state: 'active', events: [{ type: 'modified', path: 'old.txt' }] }); await act(async () => finish());
  expect(oldCallback).not.toHaveBeenCalled(); expect(nextCallback).not.toHaveBeenCalled(); expect(stop.mock.calls.filter(call => call[0] === id)).toHaveLength(2); expect(callbacks.size).toBe(1);
});

it('preserves the admitted manifest capability on the actual dataDir API wrapper and scope rebinding', async () => {
  const context = { pluginId: 'watch-fixture', pluginPath: '/unused', scope: 'project', projectId: 'remote||host||project', projectPath: '__remote__', subscriptions: [], settings: {} };
  const api = createFilesAPI(context as never, { permissions: ['files.watch'] } as never);
  expect(remoteWatchCapability(api)).toBeDefined(); expect(remoteWatchCapability({ ...api })).toBeUndefined();
  const rebound = rebindRemoteFiles(api, 'host', 'project', '/host/worktree', 'agent');
  disposables.push(rebound.watch('**/*', vi.fn())); expect(start).toHaveBeenCalledWith('host', expect.any(String), expect.objectContaining({ target: { projectId: 'project', agentId: 'agent', root: '/host/worktree' } })); await act(async () => {});
});
