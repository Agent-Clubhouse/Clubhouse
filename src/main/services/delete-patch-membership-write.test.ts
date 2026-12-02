/** Actual cache/config/primary staging, with all native Git, runtime, settings UI and removal effects forbidden. */
import * as fs from 'node:fs/promises';
import * as sync from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
const m = vi.hoisted(() => ({ root: '', native: vi.fn(() => { throw new Error('Native operation forbidden'); }),
  fileSync: undefined as undefined | (() => Promise<void>), parentSync: undefined as undefined | (() => Promise<void>), watched: undefined as undefined | (() => void),
  renameFailure: undefined as undefined | 'before' | 'after' }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual,
  renameSync: (...args: Parameters<typeof actual.renameSync>) => { if (m.renameFailure === 'before') throw new Error('injected rename failure'); actual.renameSync(...args); if (m.renameFailure === 'after') throw new Error('injected late rename failure'); },
  watch: vi.fn((_name: string, callback: (event: string, filename: string) => void) => {
  m.watched = () => callback('rename', 'agents.json'); return { on: vi.fn().mockReturnThis(), close: vi.fn() };
}) }; });
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args), name = String(args[0]), sync = handle.sync.bind(handle);
    handle.sync = async () => { await sync(); if (name.endsWith('.delete-patch-membership-stage/content')) await m.fileSync?.();
      if (name.endsWith('/.clubhouse')) await m.parentSync?.(); };
    return handle;
  } };
});
vi.mock('child_process', () => ({ exec: m.native, execSync: m.native, execFile: m.native, execFileSync: m.native, spawn: m.native }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: m.native }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: m.native, agentAccess: m.native, getPermissionMode: m.native }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./context-window', () => ({ contextWindowCheck: m.native }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
import { clearAgentConfigCache, commitPatchMembership, flushAllAgentConfigs, getDurableConfig, onAgentConfigChanged, peekCachedDurableConfigs, updateDurableConfig } from './agent-config';
import { capturePatchMembershipStorage, PATCH_MEMBERSHIP_STORAGE_LIMITS, PatchMembershipPublicationError } from './delete-patch-membership-storage';
const nativeIt = process.platform === 'win32' ? it.skip : it;
let project: string, primary: string, stage: string, allowed: boolean, original: DurableAgentConfig[], writers: Array<{ dispose(): void }>;
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
const disposeHelper = () => original.map(row => row.id === 'helper' ? { ...row, worktreePath: undefined, disposedAt: '2026-12-01T00:00:00.000Z' } : row);
const read = async () => JSON.parse(await fs.readFile(primary, 'utf8')) as DurableAgentConfig[];
const cache = () => { const value = peekCachedDurableConfigs(project); if (value.state !== 'loaded') throw new Error('expected_loaded'); return value.agents; };
async function warm() { await updateDurableConfig(project, 'not-present', {}); }
function capture() { const writer = commitPatchMembership(project, original, current); writers.push(writer); return writer; }
const approve = (before: readonly DurableAgentConfig[], after: readonly DurableAgentConfig[]) => { expect(before).toEqual(original); expect(JSON.parse(JSON.stringify(after))).toEqual(JSON.parse(JSON.stringify(disposeHelper()))); };
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); clearAgentConfigCache();
  m.root = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-member-commit-')); project = path.join(m.root, 'registered'); primary = path.join(project, '.clubhouse/agents.json');
  stage = path.join(project, '.clubhouse/.delete-patch-membership-stage'); allowed = true; writers = []; m.fileSync = m.parentSync = m.renameFailure = undefined; m.native.mockClear();
  original = [
    { id: 'root', name: 'Original', color: 'blue', createdAt: 'original-root', worktreePath: path.join(project, 'inert-root') },
    { id: 'helper', name: 'Helper', color: 'blue', createdAt: 'original-helper', parentAgentId: 'root', worktreePath: path.join(project, 'inert-helper'), helperTemplateId: 'original-template' },
    { id: 'other', name: 'Other', color: 'blue', createdAt: 'original-other' },
  ];
  await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.writeFile(primary, JSON.stringify(original), { mode: 0o600 });
});
afterEach(async () => { m.fileSync = m.parentSync = undefined; allowed = true; for (const writer of writers) writer.dispose(); await flushAllAgentConfigs(); clearAgentConfigCache(); vi.useRealTimers(); await fs.rm(m.root, { recursive: true, force: true }); });

nativeIt('observes disk publication separately before accepting the same cache revision and keeps normal host settings intact', async () => {
  await warm(); const writer = capture();
  m.parentSync = async () => { expect((await read()).find(row => row.id === 'helper')).toHaveProperty('disposedAt'); expect(cache().find(row => row.id === 'helper')).not.toHaveProperty('disposedAt'); };
  expect(await writer.commit(disposeHelper(), approve)).toEqual({ publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' });
  expect(cache()).toEqual(await read()); expect(cache().find(row => row.id === 'helper')?.helperTemplateId).toBe('original-template');
  writer.current(); expect(sync.existsSync(stage)).toBe(false); expect(m.native).not.toHaveBeenCalled();
});
nativeIt.each(['unloaded', 'dirty', 'flush'] as const)('refuses a %s cache before any staging or modeled destructive effect', async state => {
  if (state !== 'unloaded') { await warm(); await updateDurableConfig(project, 'helper', { helperTemplateId: 'new-template' }); }
  let flush: Promise<void> | undefined;
  if (state === 'flush') flush = flushAllAgentConfigs();
  let effects = 0; expect(() => { capture(); effects++; }).toThrow('pristine_cache_required');
  expect(effects).toBe(0); expect(sync.existsSync(stage)).toBe(false); await flush;
});
nativeIt('refuses before a modeled first effect when an actual updateDurableConfig races admission; its normal flush preserves H', async () => {
  await warm(); const writer = capture();
  await updateDurableConfig(project, 'helper', { helperTemplateId: 'human-template' }); const flushing = flushAllAgentConfigs();
  let effects = 0; expect(() => { writer.current(); effects++; }).toThrow('original_cache_changed'); expect(effects).toBe(0);
  writer.dispose(); await flushing;
  expect((await read()).find(row => row.id === 'helper')).toMatchObject({ helperTemplateId: 'human-template', worktreePath: original[1].worktreePath });
});
nativeIt.each(['authority', 'cache', 'primary'] as const)('refuses %s drift after stage sync and before rename without overwriting either writer', async kind => {
  await warm(); const writer = capture(); const before = await fs.readFile(primary);
  m.fileSync = async () => {
    if (kind === 'authority') allowed = false;
    if (kind === 'cache') await updateDurableConfig(project, 'helper', { helperTemplateId: 'racing-template' });
    if (kind === 'primary') await fs.writeFile(primary, JSON.stringify(original.map(row => row.id === 'other' ? { ...row, name: 'External name' } : row)));
  };
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error).toBeInstanceOf(PatchMembershipPublicationError); expect(error.receipt).toMatchObject({ publication: 'not_attempted', cache: 'not_accepted', stage: 'removed' });
  expect((await read()).find(row => row.id === 'helper')).not.toHaveProperty('disposedAt');
  if (kind !== 'primary') expect(await fs.readFile(primary)).toEqual(before);
  expect(sync.existsSync(stage)).toBe(false); expect(() => writer.current()).toThrow();
  if (kind === 'cache') { writer.dispose(); await flushAllAgentConfigs(); expect((await read()).find(row => row.id === 'helper')?.helperTemplateId).toBe('racing-template'); }
});
nativeIt('retains renamed disk truth and refuses cache acceptance on an actual H config race after rename; the ordinary merge preserves both', async () => {
  await warm(); const writer = capture();
  let flushing: Promise<void> | undefined;
  m.parentSync = async () => { await updateDurableConfig(project, 'helper', { helperTemplateId: 'racing-human-template' }); flushing = flushAllAgentConfigs(); };
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error.receipt).toEqual({ publication: 'renamed', disk: 'observed', cache: 'not_accepted', stage: 'removed' });
  expect(cache().find(row => row.id === 'helper')).toMatchObject({ helperTemplateId: 'racing-human-template', worktreePath: original[1].worktreePath });
  expect((await read()).find(row => row.id === 'helper')).toMatchObject({ helperTemplateId: 'original-template', disposedAt: '2026-12-01T00:00:00.000Z' });
  m.parentSync = undefined; writer.dispose(); await flushing;
  expect((await read()).find(row => row.id === 'helper')).toMatchObject({ helperTemplateId: 'racing-human-template', disposedAt: '2026-12-01T00:00:00.000Z' });
  expect((await read()).find(row => row.id === 'helper')).not.toHaveProperty('worktreePath');
  await expect(writer.commit(disposeHelper(), approve)).rejects.toThrow();
});
nativeIt.each(['authority', 'directory-sync'] as const)('keeps a post-rename %s failure distinct from a precommit refusal', async reason => {
  await warm(); const writer = capture();
  m.parentSync = async () => { if (reason === 'authority') allowed = false; else throw new Error('injected-directory-sync-failure'); };
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error.receipt).toMatchObject({ publication: 'renamed', disk: 'observed', cache: 'not_accepted' });
  expect((await read()).find(row => row.id === 'helper')).toHaveProperty('disposedAt'); expect(cache().find(row => row.id === 'helper')).not.toHaveProperty('disposedAt');
});
nativeIt('does not adopt equal-byte cache replacement', async () => {
  await warm(); const writer = capture(); clearAgentConfigCache(project); await warm();
  expect(() => writer.current()).toThrow('original_cache_changed'); expect(sync.existsSync(stage)).toBe(false);
});
nativeIt('refuses a replaced config namespace before publication without cleaning the unproven new namespace', async () => {
  await warm(); const writer = capture();
  m.fileSync = async () => { const folder = path.dirname(primary); await fs.rename(folder, folder + '-old'); await fs.mkdir(folder); await fs.writeFile(primary, JSON.stringify(original)); };
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error.receipt).toMatchObject({ publication: 'not_attempted', disk: 'original', cache: 'not_accepted', stage: 'retained' });
  expect(await read()).toEqual(original); expect(sync.existsSync(path.join(path.dirname(primary) + '-old', '.delete-patch-membership-stage/content'))).toBe(true);
});
nativeIt.each(['content', 'inode'] as const)('refuses changed stage %s without publishing unverified bytes', async kind => {
  await warm(); const writer = capture();
  m.fileSync = async () => { const content = path.join(stage, 'content'); if (kind === 'inode') { const bytes = await fs.readFile(content); await fs.unlink(content); await fs.writeFile(content, bytes); }
    else await fs.writeFile(content, 'changed staged fixture bytes'); };
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error.receipt).toMatchObject({ publication: 'not_attempted', disk: 'original', cache: 'not_accepted' }); expect(await read()).toEqual(original);
});
nativeIt('keeps publication unknown and cache unchanged when destination bytes change during the final directory fsync', async () => {
  await warm(); const writer = capture();
  m.parentSync = async () => { await fs.writeFile(primary, JSON.stringify(original.map(row => row.id === 'other' ? { ...row, name: 'new external bytes' } : row))); };
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error.receipt).toMatchObject({ publication: 'renamed', disk: 'unknown', cache: 'not_accepted' });
  expect(cache()).toEqual(original); expect((await read()).find(row => row.id === 'other')?.name).toBe('new external bytes');
});
nativeIt('never overwrites a synchronous ordinary cache listener and reports uncertain cache acceptance', async () => {
  await warm(); const writer = capture(); let changed = false;
  const stop = onAgentConfigChanged(() => { if (!changed) { changed = true; clearAgentConfigCache(project); } });
  try {
    const error = await writer.commit(disposeHelper(), approve).catch(error => error);
    expect(error.receipt).toMatchObject({ publication: 'renamed', disk: 'observed', cache: 'unknown' });
    expect(await getDurableConfig(project, 'helper')).toHaveProperty('disposedAt');
  } finally { stop(); }
});
nativeIt('keeps its in-flight cache during an ordinary watcher event, then accepts only its own known revision', async () => {
  await warm(); const writer = capture(); m.parentSync = async () => { m.watched?.(); };
  expect((await writer.commit(disposeHelper(), approve)).cache).toBe('accepted'); writer.current();
});
nativeIt('bounds a process-exit leftover by refusing the same fixed stage without cleanup or adoption', async () => {
  await warm(); await fs.mkdir(stage, { mode: 0o700 }); await fs.writeFile(path.join(stage, 'content'), 'inert stranded stage');
  expect(() => capture()).toThrow('staging_recovery_required'); expect(await fs.readFile(path.join(stage, 'content'), 'utf8')).toBe('inert stranded stage');
  await updateDurableConfig(project, 'helper', { helperTemplateId: 'ordinary-still-works' }); await flushAllAgentConfigs();
  expect((await read()).find(row => row.id === 'helper')?.helperTemplateId).toBe('ordinary-still-works');
});
nativeIt('expires its bounded reservation without extending ordinary flush barriers', async () => {
  await warm(); const writer = capture(); await updateDurableConfig(project, 'helper', { helperTemplateId: 'pending-human-setting' });
  const flushed = flushAllAgentConfigs(); await vi.advanceTimersByTimeAsync(5 * 60_000); await flushed;
  expect(() => writer.current()).toThrow(); expect((await read()).find(row => row.id === 'helper')?.helperTemplateId).toBe('pending-human-setting');
});
nativeIt('preserves original source mode and refuses linked primary files before staging', async () => {
  await warm(); await fs.chmod(primary, 0o640); const writer = capture();
  await writer.commit(disposeHelper(), approve); expect((await fs.stat(primary)).mode & 0o777).toBe(0o640); writer.dispose();
  const linked = path.join(m.root, 'linked'); await fs.link(primary, linked);
  expect(() => commitPatchMembership(project, awaitRows(), current)).toThrow();
  function awaitRows() { return [...cache()]; }
});
nativeIt('requires a synchronous exact transition approval and refuses oversized input before staging', async () => {
  await warm(); const writer = capture();
  await expect(writer.commit(disposeHelper(), async () => {})).rejects.toThrow(); expect(sync.existsSync(stage)).toBe(false);
  await expect(writer.commit([...original, { ...original[2], id: 'huge', name: 'x'.repeat(PATCH_MEMBERSHIP_STORAGE_LIMITS.bytes) }], approve)).rejects.toThrow();
  expect(sync.existsSync(stage)).toBe(false);
});
nativeIt.each(['before', 'after'] as const)('keeps rename failure %s the actual syscall uncertain instead of calling it precommit refusal', async phase => {
  await warm(); const writer = capture(); m.renameFailure = phase;
  const error = await writer.commit(disposeHelper(), approve).catch(error => error);
  expect(error.receipt).toMatchObject({ publication: 'unknown', disk: phase === 'after' ? 'observed' : 'unknown', cache: 'not_accepted', stage: 'removed' });
  expect(cache().find(row => row.id === 'helper')).not.toHaveProperty('disposedAt');
  expect((await read()).find(row => row.id === 'helper')?.disposedAt).toBe(phase === 'after' ? '2026-12-01T00:00:00.000Z' : undefined);
  await expect(writer.commit(disposeHelper(), approve)).rejects.toThrow();
});
nativeIt('accepts 5,000 rows, refuses 5,001 before serialization, and never returns partial row data', async () => {
  original = Array.from({ length: 5_000 }, (_, index) => ({ id: `row-${index}`, name: 'Fixture', color: 'blue', createdAt: 'original' }));
  await fs.writeFile(primary, JSON.stringify(original)); await warm(); const writer = capture();
  expect((await writer.commit(original.slice(1), () => {})).cache).toBe('accepted'); writer.dispose();
  const getter = vi.fn(() => { throw new Error('Must not serialize above cap'); });
  const over = Array.from({ length: 5_001 }, (_, index) => ({ id: `over-${index}`, name: 'Fixture', color: 'blue', createdAt: 'original' }));
  Object.defineProperty(over[0], 'name', { enumerable: true, get: getter });
  expect(() => commitPatchMembership(project, over, current)).toThrow('pristine_cache_required'); expect(getter).not.toHaveBeenCalled();
});
nativeIt('bounds repeated scope commits at eight and does not extend the reservation deadline', async () => {
  await warm(); const writer = capture();
  await expect(writer.commit(original, () => {})).rejects.toThrow(); expect(sync.existsSync(stage)).toBe(false);
  let next = disposeHelper();
  for (let index = 0; index < 8; index++) {
    next = next.map(row => row.id === 'other' ? { ...row, name: `owned fixture transition ${index}` } : row);
    expect((await writer.commit(next, () => {})).cache).toBe('accepted');
    if (index === 0) await vi.advanceTimersByTimeAsync(4 * 60_000);
  }
  await expect(writer.commit(next.map(row => ({ ...row, name: 'above operation bound' })), () => {})).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(60_000); expect(() => writer.current()).toThrow();
});
it.skipIf(process.platform !== 'win32')('refuses the unsupported native metadata publication platform', () => {
  expect(() => capturePatchMembershipStorage(project, original, current, { current, accept: () => {}, release: () => {} })).toThrow('platform_unsupported');
});

nativeIt('sameEntry retains only the original namespace while ordinary current still retires on content change', async () => {
  await warm(); const before = peekCachedDurableConfigs(project); expect(before.state).toBe('loaded'); if (before.state !== 'loaded') throw new Error('fixture');
  expect(before.sameEntry()).toBe(true); expect(before.current()).toBe(true);
  await updateDurableConfig(project, 'other', { helperTemplateId: 'human-edit' });
  expect(before.sameEntry()).toBe(true); expect(before.current()).toBe(false);
  expect(before.agents.find(row => row.id === 'other')).not.toHaveProperty('helperTemplateId');
  await flushAllAgentConfigs(); expect((await read()).find(row => row.id === 'other')?.helperTemplateId).toBe('human-edit');
});
nativeIt('sameEntry never revives after equal-byte clear/reload or after observing absence', async () => {
  await warm(); const before = peekCachedDurableConfigs(project); if (before.state !== 'loaded') throw new Error('fixture');
  clearAgentConfigCache(project); expect(before.sameEntry()).toBe(false); await warm();
  const after = peekCachedDurableConfigs(project); expect(after.state === 'loaded' && after.agents).toEqual(before.agents);
  expect(before.sameEntry()).toBe(false); expect(before.current()).toBe(false); expect(after.state === 'loaded' && after.sameEntry()).toBe(true);
  if (after.state !== 'loaded') throw new Error('fixture'); clearAgentConfigCache(project); await warm();
  expect(after.sameEntry()).toBe(false); // Replacement is refused even if absence was never sampled.
});
