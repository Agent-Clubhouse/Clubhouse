import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { createSettingsStore } from './settings-store';
import { assertRemoteManagementAuthority, captureRemoteManagementAuthority, withRemoteManagementAuthority, withRemoteManagementContinuation } from './remote-management-authority';
beforeEach(() => { state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-management-')); });
afterEach(() => { removeTestTempDirSync(state.dir); });

it('refuses at native settings rename after fsync and preserves the primary and cache', async () => {
  const store = createSettingsStore('settings.json', { value: 'original' }, undefined, { atomic: true });
  await store.save({ value: 'original' });
  let live = true;
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args), sync = handle.sync.bind(handle);
    vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
    return handle;
  });
  const rename = vi.spyOn(fs.promises, 'rename');
  await expect(withRemoteManagementAuthority(() => { if (!live) throw new Error('revoked'); },
    () => store.save({ value: 'remote' }))).rejects.toThrow('revoked');
  expect(rename).not.toHaveBeenCalled();
  expect(JSON.parse(fs.readFileSync(path.join(state.dir, 'settings.json'), 'utf8'))).toEqual({ value: 'original' });
  expect(store.get()).toEqual({ value: 'original' });
  await store.save({ value: 'local' });
  expect(store.get()).toEqual({ value: 'local' });
});

it('keeps only an explicitly owned continuation alive beyond the tool response', async () => {
  let release!: () => void, finish!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { finish = resolve; });
  let root: (() => void) | undefined, child: (() => void) | undefined, work: Promise<void> | undefined;
  let live = true;
  await withRemoteManagementAuthority(() => { if (!live) throw new Error('revoked'); }, async () => {
    root = captureRemoteManagementAuthority();
    work = withRemoteManagementContinuation(async () => { child = captureRemoteManagementAuthority(); await wait; assertRemoteManagementAuthority(); finish(); });
  });
  expect(() => root!()).toThrow('No further management effect');
  expect(() => child!()).not.toThrow();
  release(); await done; await work;
  expect(() => child!()).toThrow('No further management effect');
  live = false;
  expect(() => assertRemoteManagementAuthority()).not.toThrow();
});

it('refuses a revoked owned continuation instead of inheriting the local Dispatcher authority', async () => {
  let release!: () => void, work: Promise<unknown> | undefined;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let live = true;
  await withRemoteManagementAuthority(() => { if (!live) throw new Error('revoked'); }, async () => {
    work = withRemoteManagementContinuation(async () => { await wait; assertRemoteManagementAuthority(); });
  });
  live = false; release();
  await expect(work).rejects.toThrow('revoked');
});

it('keeps admission subscriptions only until the last owned continuation finishes', async () => {
  let release!: () => void, work: Promise<void> | undefined;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const dispose = vi.fn();
  await withRemoteManagementAuthority(() => {}, async () => {
    work = withRemoteManagementContinuation(async () => { await wait; assertRemoteManagementAuthority(); });
  }, dispose);
  expect(dispose).not.toHaveBeenCalled();
  release(); await work;
  expect(dispose).toHaveBeenCalledTimes(1);
});
it('checks settings authority after each Windows native rename retry wait', async () => {
  const store = createSettingsStore('settings.json', { value: 'original' });
  await store.save({ value: 'original' });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  let live = true;
  const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
    live = false; throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  });
  try {
    await expect(withRemoteManagementAuthority(() => { if (!live) throw new Error('revoked'); },
      () => store.update(() => ({ value: 'remote' })))).rejects.toThrow('revoked');
    expect(rename).toHaveBeenCalledTimes(1);
    expect(store.get()).toEqual({ value: 'original' });
  } finally { Object.defineProperty(process, 'platform', platform); }
});
