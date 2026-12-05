/** Portable synthetic identities; no native filesystem precision claim. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import { syntheticFileIdentity, syntheticFileStat, type IdentityDifference } from '../../../test/synthetic-file-identity';

const f = vi.hoisted(() => ({ root: '', target: '', trigger: '', boundary: 'open', changed: false, change: false, observed: false,
  difference: 'ino' as IdentityDifference, authorityArmed: false }));
vi.mock('electron', async original => {
  const actual = await original<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, getPath: () => f.root }, shell: { openExternal: vi.fn(async () => {}) } };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./handoff-quarantine-windows', () => ({ verifyWindowsQuarantineRoot: vi.fn(async () => {}) }));
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  const held = new Map<number, ReturnType<typeof syntheticFileIdentity>>();
  const lstatSync = new Proxy(actual.lstatSync, {
    apply(target, receiver, args) {
      const stat = Reflect.apply(target, receiver, args);
      if (args[0] !== f.target || !stat) return stat;
      if (f.boundary === 'authority' && args[1]?.throwIfNoEntry !== false) f.authorityArmed = f.observed = true;
      return syntheticFileStat(stat, syntheticFileIdentity(f.difference, f.changed));
    },
  });
  return { ...actual, lstatSync,
    openSync: new Proxy(actual.openSync, { apply(target, receiver, args) {
      if (args[0] === f.target && f.boundary === 'open') { f.observed = true; f.changed = f.change; }
      const fd = Reflect.apply(target, receiver, args);
      if (args[0] === f.target) held.set(fd, syntheticFileIdentity(f.difference, f.changed));
      return fd;
    } }),
    fstatSync: new Proxy(actual.fstatSync, { apply(target, receiver, args) {
      const stat = Reflect.apply(target, receiver, args), identity = held.get(args[0]);
      return identity ? syntheticFileStat(stat, identity) : stat;
    } }),
    closeSync: new Proxy(actual.closeSync, { apply(target, receiver, args) { held.delete(args[0]); return Reflect.apply(target, receiver, args); } }),
  };
});
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  const flip = (boundary: string, name: unknown) => {
    if (boundary === f.boundary && name === (f.trigger || f.target)) { f.observed = true; f.changed = f.change; }
  };
  return { ...actual,
    lstat: new Proxy(actual.lstat, { async apply(target, receiver, args) {
      const stat = await Reflect.apply(target, receiver, args);
      return args[0] === f.target ? syntheticFileStat(stat, syntheticFileIdentity(f.difference, f.changed)) : stat;
    } }),
    open: new Proxy(actual.open, { async apply(target, receiver, args) {
      flip('open', args[0]);
      const handle: import('fs/promises').FileHandle = await Reflect.apply(target, receiver, args);
      if (args[0] === f.target) {
        const id = syntheticFileIdentity(f.difference, f.changed);
        handle.stat = new Proxy(handle.stat, { async apply(stat, statReceiver, options) {
          return syntheticFileStat(await Reflect.apply(stat, statReceiver, options), id);
        } });
      }
      return handle;
    } }),
    readFile: new Proxy(actual.readFile, { async apply(target, receiver, args) {
      const result = await Reflect.apply(target, receiver, args); flip('readFile', args[0]); return result;
    } }),
    writeFile: new Proxy(actual.writeFile, { async apply(target, receiver, args) {
      const result = await Reflect.apply(target, receiver, args);
      if (f.boundary === 'stage-write' && String(args[0]).startsWith(`${f.target}.`)) { f.observed = true; f.changed = f.change; }
      return result;
    } }),
    readdir: new Proxy(actual.readdir, { async apply(target, receiver, args) {
      const result = await Reflect.apply(target, receiver, args); flip('readdir', args[0]); return result;
    } }),
  };
});

import { replaceInstructionFileIfUnchanged } from '../orchestrators/instruction-file-replace';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { inspectInstructions, type InspectorContext } from './dispatcher/dispatcher-inspector';
import { ensureGitignore, beginDurableCreation, withDurableCreationGit, flushAllAgentConfigs, clearAgentConfigCache } from './agent-config';
import { cleanupMessageFiles, MESSAGE_FILE_RETENTION_MS } from './clubhouse-mcp/tools/message-file-store';
import { openHtmlFullView, sweepHtmlFullViews } from './html-preview-full-view';
import { NoticePageIndex } from './group-project-notice-ledger/pages';
import { shell } from 'electron';
import { fileURLToPath } from 'node:url';

beforeEach(() => {
  // Native and async realpath expand Windows 8.3 temp aliases; use the same
  // spelling for path-selected stat hooks and the imported-parent path fence.
  f.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'exact-consumers-')));
  f.target = f.trigger = ''; f.boundary = 'open'; f.changed = f.change = f.observed = f.authorityArmed = false; f.difference = 'ino';
});
afterEach(async () => { await flushAllAgentConfigs(); clearAgentConfigCache(); await removeTestTempDir(f.root); });

describe.each(['dev', 'ino'] as const)('synthetic exact %s at consumers', difference => {
  beforeEach(() => { f.difference = difference; });
  it('uses the canonical path spelling at both consumer boundaries', async () => {
    expect(await fs.promises.realpath(f.root)).toBe(f.root);
    expect(fs.realpathSync.native(f.root)).toBe(f.root);
  });
  it.each([false, true])('guards instruction replacement (changed=%s)', async changed => {
    const file = path.join(f.root, 'AGENTS.md'); fs.writeFileSync(file, 'original');
    f.target = file; f.change = changed;
    expect(await replaceInstructionFileIfUnchanged(file, 'original', 'reviewed')).toBe(!changed);
    expect(f.observed).toBe(true); expect(fs.readFileSync(file, 'utf8')).toBe(changed ? 'original' : 'reviewed');
  });
  it.each([false, true])('rechecks the original after staging, before replacement authorization (changed=%s)', async changed => {
    const file = path.join(f.root, 'AGENTS.md'); fs.writeFileSync(file, 'original');
    f.target = file; f.boundary = 'stage-write'; f.change = changed; const authorized: string[] = [];
    const result = await replaceInstructionFileIfUnchanged(file, 'original', 'reviewed', { prepare: async () => {}, check: stage => { authorized.push(stage); } });
    expect(result).toBe(!changed); expect(f.observed).toBe(true);
    expect(authorized).toEqual(changed ? ['temporary-write'] : ['temporary-write', 'replace']);
    expect(fs.readFileSync(file, 'utf8')).toBe(changed ? 'original' : 'reviewed');
  });
  it.each([false, true])('guards provider instruction inspection (changed=%s)', async changed => {
    const provider = new CodexCliProvider(), file = provider.instructionsPathOf(f.root); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'original');
    f.target = file; f.change = changed;
    if (changed) await expect(provider.inspectInstructions(f.root)).rejects.toThrow('instructions_changed');
    else expect(await provider.inspectInstructions(f.root)).toBe('original');
    expect(f.observed).toBe(true); expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });
  it.each([false, true])('guards the inspector response (changed=%s)', async changed => {
    const file = path.join(f.root, 'AGENTS.md'); fs.writeFileSync(file, 'original'); f.target = file; f.change = changed;
    const provider = { id: 'codex-cli', instructionsPathOf: () => file } as unknown as InspectorContext['providers'][number];
    const ctx: InspectorContext = { folders: { work: f.root, chat: f.root }, memoryRoot: f.root, providers: [provider],
      session: () => ({ saved: 'codex-cli', running: null, startedAt: null }) };
    const result = await inspectInstructions(ctx), row = result.files.find(row => row.role === 'work')!;
    expect(row).toMatchObject(changed ? { error: 'changed' } : { content: 'original', size: 8 });
    if (changed) expect(row).not.toHaveProperty('content');
    expect(() => JSON.stringify(result)).not.toThrow(); expect(f.observed).toBe(true); expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });
  it.each([false, true])('guards the import gitignore write (changed=%s)', async changed => {
    const file = path.join(f.root, '.gitignore'); fs.writeFileSync(file, 'original\n'); f.target = file; f.change = changed;
    if (changed) await expect(ensureGitignore(f.root, () => {})).rejects.toThrow('preserved');
    else expect(await ensureGitignore(f.root, () => {})).toBe(true);
    expect(f.observed).toBe(true); const result = fs.readFileSync(file, 'utf8');
    if (changed) expect(result).toBe('original\n'); else { expect(result.startsWith('original\n')).toBe(true); expect(result).toContain('.clubhouse'); }
  });
  it.each([false, true])('rechecks the import gitignore before appending (changed=%s)', async changed => {
    const file = path.join(f.root, '.gitignore'); fs.writeFileSync(file, 'original\n'); f.target = file; f.boundary = 'read';
    let checks = 0; const current = () => { if (++checks === 3) { f.observed = true; f.changed = changed; } };
    if (changed) await expect(ensureGitignore(f.root, current)).rejects.toThrow('preserved'); else expect(await ensureGitignore(f.root, current)).toBe(true);
    expect(f.observed).toBe(true); const body = fs.readFileSync(file, 'utf8');
    if (changed) expect(body).toBe('original\n'); else expect(body.startsWith('original\n')).toBe(true);
  });
  it.each([false, true])('guards delivery retirement (changed=%s)', async changed => {
    const directory = path.join(f.root, 'clubhouse-a2a-0-fixture'), file = path.join(directory, `${randomUUID()}.md`);
    fs.mkdirSync(directory); fs.writeFileSync(file, 'original'); f.target = f.root; f.boundary = 'readdir'; f.change = changed;
    if (changed) await expect(cleanupMessageFiles(f.root, MESSAGE_FILE_RETENTION_MS + 1)).rejects.toThrow('Delivery storage changed');
    else await cleanupMessageFiles(f.root, MESSAGE_FILE_RETENTION_MS + 1);
    expect(f.observed).toBe(true);
    if (changed) expect(fs.readFileSync(file, 'utf8')).toBe('original'); else expect(fs.existsSync(file)).toBe(false);
  });
  it.each(['file', 'marker', 'parent'] as const)('guards HTML %s retirement', async component => {
    await openHtmlFullView('original'); const file = fileURLToPath(vi.mocked(shell.openExternal).mock.lastCall![0]), marker = path.join(path.dirname(file), '.owner.json');
    const owner = JSON.parse(fs.readFileSync(marker, 'utf8')); owner.createdAt = 0; fs.writeFileSync(marker, JSON.stringify(owner));
    f.target = component === 'file' ? file : component === 'marker' ? marker : path.dirname(file); f.trigger = file; f.boundary = 'readFile'; f.change = true;
    await sweepHtmlFullViews(); expect(f.observed).toBe(true); expect(fs.readFileSync(file, 'utf8')).toBe('original'); expect(fs.existsSync(marker)).toBe(true);
  });
  it('keeps the unchanged HTML retirement control', async () => {
    await openHtmlFullView('original'); const file = fileURLToPath(vi.mocked(shell.openExternal).mock.lastCall![0]), marker = path.join(path.dirname(file), '.owner.json');
    const owner = JSON.parse(fs.readFileSync(marker, 'utf8')); owner.createdAt = 0; fs.writeFileSync(marker, JSON.stringify(owner));
    f.target = file; f.trigger = file; f.boundary = 'readFile'; await sweepHtmlFullViews(); expect(f.observed).toBe(true); expect(fs.existsSync(file)).toBe(false);
  });
  it.each([false, true])('guards notice page reads (changed=%s)', async changed => {
    const directory = path.join(f.root, 'pages'), index = await NoticePageIndex.open(directory), root = (await index.build([{ key: 'key', value: 'original' }]))!;
    const file = path.join(directory, root.digest.slice(0, 2), `${root.digest}.json`), body = fs.readFileSync(file); index.clearCache();
    f.target = file; f.change = changed;
    if (changed) await expect(index.get(root, 'key')).rejects.toThrow('changed while opening');
    else expect(await index.get(root, 'key')).toBe('original');
    expect(f.observed).toBe(true); expect(fs.readFileSync(file)).toEqual(body);
  });
  it.each([false, true])('guards the imported parent before folder creation (changed=%s)', async changed => {
    const storage = path.join(f.root, '.clubhouse'), parent = path.join(storage, 'agents'); fs.mkdirSync(parent, { recursive: true });
    const original = path.join(parent, 'original.txt'); fs.writeFileSync(original, 'original'); f.target = parent; f.boundary = 'authority'; f.change = changed;
    let worktreeAdds = 0, destination = '';
    await withDurableCreationGit({ assertCurrent: async () => { if (f.authorityArmed) f.changed = f.change; }, assertConsent: () => {}, assertFilesystem: () => {},
      operation: { importId: 'fixture', requestId: 'fixture', key: 'creation', state: 'completed' }, preserveOnFailure: true,
      run: async args => { if (args[0] === 'rev-parse') return args.includes('--is-inside-work-tree') ? 'true' : 'a'.repeat(40);
        if (args[0] === 'worktree' && args[1] === 'add') { worktreeAdds++; destination = args[3]; throw new Error('fixture reached worktree boundary'); } return ''; },
    }, async () => {
      const handle = await beginDurableCreation(f.root, { name: 'fixture', color: 'blue' });
      await expect(handle.done).rejects.toThrow(changed ? 'parent changed' : 'fixture reached worktree boundary');
    });
    expect(f.observed).toBe(true); expect(worktreeAdds).toBe(changed ? 0 : 1);
    if (!changed) expect(fs.statSync(destination).isDirectory()).toBe(true);
    expect(fs.readFileSync(original, 'utf8')).toBe('original');
  });
});
