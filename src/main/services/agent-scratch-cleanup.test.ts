import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { existingScratchDirectory, type ScratchDirectory } from './agent-scratch';
import { cleanAgentScratch, scratchInUse } from './agent-scratch-cleanup';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { RemoteManagementAuthorityError, withRemoteManagementAuthority } from './remote-management-authority';
import { appLog } from './log-service';

const state = vi.hoisted(() => ({
  base: '',
  runs: new Map<string, { projectPath: string; cwd?: string }>(),
  projects: new Map<string, { agentsById: Map<string, { disposedAt?: string }> }>(),
  listed: vi.fn<(dir: string, inspecting: boolean) => void>(),
  observed: vi.fn<(file: string, stat: fs.Stats | fs.BigIntStats) => void>(),
  unlinking: vi.fn<(file: string) => void>(),
}));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.base }));
vi.mock('./agent-config-cache', () => ({ configCache: state.projects }));
vi.mock('./agent-registry', () => ({
  agentRegistry: { getAllRegistrations: () => state.runs, get: (id: string) => state.runs.get(id) },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

// Pause real reads at the point where a concurrent writer could change the tree.
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return {
    ...actual,
    async readdir(dir: string, options?: { withFileTypes: true }) {
      const entries = await actual.readdir(dir, options);
      state.listed(dir, !!options?.withFileTypes);
      return entries;
    },
    async lstat(file: string, options?: { bigint: true }) {
      const stat = await actual.lstat(file, options);
      state.observed(file, stat);
      return stat;
    },
    async unlink(file: string) {
      state.unlinking(file);
      return actual.unlink(file);
    },
  };
});

const id = 'durable_alpha';
const before = Date.UTC(2025, 0, 1);
const sweep = { before, stillOrphan: () => true };
let scratch: ScratchDirectory, dir: string;
function age(...entries: string[]) {
  const old = new Date(before - 60_000);
  for (const file of entries) fs.utimesSync(file, old, old);
}
function write(folder = dir) {
  const file = path.join(folder, 'trace');
  fs.writeFileSync(file, 'data');
  return file;
}
beforeEach(async () => {
  state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-cleanup-'));
  dir = path.join(state.base, 'scratch', id);
  fs.mkdirSync(dir, { recursive: true });
  scratch = (await existingScratchDirectory(id))!;
});
afterEach(() => {
  state.runs.clear();
  state.projects.clear();
  removeTestTempDirSync(state.base);
  // Cleanup catches I/O errors. A failed fixture swap must still fail its test.
  for (const result of [...state.listed.mock.results, ...state.observed.mock.results]) {
    if (result.type === 'throw') throw result.value;
  }
});

describe('scratch ownership', () => {
  it('recognizes an id regardless of case, a nested project, and an independent working directory', () => {
    const sibling = dir + '-other';
    state.runs.set(id.toUpperCase(), { projectPath: sibling });
    expect(scratchInUse(scratch)).toBe(true);
    state.runs.clear();
    state.runs.set('other', { projectPath: sibling });
    expect(scratchInUse(scratch)).toBe(false);
    state.runs.set('other', { projectPath: path.join(dir, 'repo') });
    expect(scratchInUse(scratch)).toBe(true);
    state.runs.set('other', { projectPath: sibling, cwd: dir });
    expect(scratchInUse(scratch)).toBe(true);
  });

  it('retains scratch for a project with a missing tail under an alias and cleans up once it is released', async () => {
    const keep = write();
    const alias = path.join(state.base, 'scratch-alias');
    fs.symlinkSync(dir, alias, 'junction');
    state.runs.set('other', { projectPath: path.join(alias, 'unavailable') });

    const sibling = `${dir}-other`;
    const siblingAlias = path.join(state.base, 'sibling-alias');
    fs.mkdirSync(sibling);
    const siblingFile = write(sibling);
    fs.symlinkSync(sibling, siblingAlias, 'junction');
    state.runs.set('sibling', { projectPath: siblingAlias });

    await cleanAgentScratch(scratch);
    expect(state.unlinking).not.toHaveBeenCalled();
    expect(fs.readFileSync(keep, 'utf8')).toBe('data');

    state.runs.delete('other');
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(siblingFile, 'utf8')).toBe('data');
  });

  it('exempts the disposing project and tombstones, but protects a live copy elsewhere', async () => {
    state.projects.set('first', { agentsById: new Map([[id, {}]]) });
    state.projects.set('second', { agentsById: new Map([[id, { disposedAt: 'yesterday' }]]) });
    expect(scratchInUse(scratch, 'first')).toBe(false);
    state.projects.set('second', { agentsById: new Map([[id, {}]]) });
    expect(scratchInUse(scratch, 'first')).toBe(true);
    await cleanAgentScratch(scratch);
    expect(state.listed).not.toHaveBeenCalled();
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('does not inspect a different directory at the admitted path', async () => {
    fs.renameSync(dir, path.join(state.base, 'old'));
    fs.mkdirSync(dir);
    await cleanAgentScratch(scratch);
    expect(state.listed).not.toHaveBeenCalled();
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe('inspect before removal', () => {
  it('unlinks leaf links without traversing them or counting still-linked bytes', async () => {
    const nested = path.join(dir, 'objects');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(dir, 'HEAD'), 'x');
    write(nested);
    const external = write(state.base);
    fs.linkSync(external, path.join(dir, 'hard'));
    const outside = path.join(state.base, 'other');
    fs.mkdirSync(outside);
    const keep = write(outside);
    fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(dir)).toBe(false);
    for (const file of [external, keep]) expect(fs.readFileSync(file, 'utf8')).toBe('data');
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', expect.any(String),
      { meta: { agentId: id, reason: 'disposed', reclaimedBytes: 5 } });
  });

  it.each([['.GiT'], ['HEAD', 'objects', 'refs']])('preserves the entire tree for repository metadata starting with %s', async (...names) => {
    fs.mkdirSync(path.join(dir, 'cache'));
    const keep = write(path.join(dir, 'cache'));
    for (const name of names) fs.mkdirSync(path.join(dir, name));
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(keep)).toBe(true);
    expect(state.listed).toHaveBeenCalledTimes(1);
  });

  it('collects old orphans bottom up and reports only reclaimed file bytes', async () => {
    const folder = path.join(dir, 'cache');
    fs.mkdirSync(folder);
    age(write(folder), folder, dir);
    await cleanAgentScratch(scratch, sweep);
    expect(fs.existsSync(dir)).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', expect.any(String),
      { meta: { agentId: id, reason: 'orphan', reclaimedBytes: 4 } });
  });

  it.each(['directory', 'file'])('keeps the tree when a %s is exactly at the orphan cutoff', async kind => {
    const folder = path.join(dir, 'nested');
    fs.mkdirSync(folder);
    const file = write();
    age(folder, file, dir);
    const cutoff = new Date(before);
    fs.utimesSync(kind === 'file' ? file : folder, cutoff, cutoff);
    await cleanAgentScratch(scratch, sweep);
    expect(fs.existsSync(folder)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it.each(['foreign device', 'missing inode'])('does not enumerate a child with a %s', async field => {
    const child = path.join(dir, 'mount');
    fs.mkdirSync(child);
    state.observed.mockImplementation((file, stat) => {
      if (file !== child) return;
      if (field === 'foreign device') stat.dev = scratch.dev + 1n;
      else stat.ino = 0n;
    });
    await cleanAgentScratch(scratch);
    expect(state.listed).not.toHaveBeenCalledWith(child, true);
    expect(fs.existsSync(child)).toBe(true);
  });

  it('does not follow a directory swapped for a link after the parent listing', async () => {
    const child = path.join(dir, 'cache');
    const moved = path.join(state.base, 'moved');
    fs.mkdirSync(child);
    const keep = write(child);
    state.listed.mockImplementationOnce(() => {
      fs.renameSync(child, moved);
      fs.symlinkSync(moved, child, 'junction');
    });
    await cleanAgentScratch(scratch);
    expect(fs.lstatSync(child).isSymbolicLink()).toBe(true);
    expect(state.listed).not.toHaveBeenCalledWith(child, true);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('leaves even an empty subdirectory intact if the orphan contains a link', async () => {
    const child = path.join(dir, 'cache');
    fs.mkdirSync(child);
    fs.symlinkSync(child, path.join(dir, 'link'), 'junction');
    await cleanAgentScratch(scratch, { ...sweep, before: Date.now() + 60_000 });
    expect(fs.existsSync(child)).toBe(true);
  });
});

describe('changes between inspection and deletion', () => {
  it.each(['inspection', 'deletion'])('rejects a different root at %s even when the nested inode survives', async phase => {
    const child = path.join(dir, 'cache');
    const original = path.join(state.base, 'original');
    fs.mkdirSync(child);
    const keep = write(child);
    function replaceRoot() {
      fs.renameSync(dir, original);
      fs.mkdirSync(dir);
      fs.renameSync(path.join(original, 'cache'), child);
    }
    // A temporary replacement can be gone by the time deletion starts.
    if (phase === 'inspection') {
      state.observed.mockImplementation(file => {
        if (file !== dir) return;
        state.observed.mockImplementation(() => {});
        replaceRoot();
      });
    }
    state.listed.mockImplementation((folder, inspecting) => {
      if (folder !== child || !inspecting) return;
      if (phase === 'deletion') return replaceRoot();
      fs.renameSync(child, path.join(original, 'cache'));
      fs.rmdirSync(dir);
      fs.renameSync(original, dir);
    });
    await cleanAgentScratch(scratch);
    expect(fs.statSync(dir, { bigint: true }).ino === scratch.ino).toBe(phase === 'inspection');
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('checks the device again before reading names to unlink', async () => {
    const child = path.join(dir, 'cache');
    fs.mkdirSync(child);
    const keep = write(child);
    state.listed.mockImplementation(folder => {
      if (folder !== child) return;
      state.observed.mockImplementation((file, stat) => {
        if (file === child) stat.dev = scratch.dev + 1n;
      });
    });
    await cleanAgentScratch(scratch);
    expect(state.listed).not.toHaveBeenCalledWith(child, false);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('protects a project registered inside the scratch tree during inspection', async () => {
    const keep = write();
    state.listed.mockImplementationOnce(() => state.runs.set('other', { projectPath: dir }));
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it.each(['directory', 'link', 'fresh file'])('stops before unlink when a leaf becomes a %s', async kind => {
    const keep = write();
    // Whole seconds keep the equality case exact even on coarse filesystems.
    const cutoff = new Date((Math.floor(Date.now() / 1000) + 60) * 1000);
    state.listed.mockImplementation((_, inspecting) => {
      if (inspecting) return;
      if (kind === 'fresh file') return fs.utimesSync(keep, cutoff, cutoff);
      fs.renameSync(keep, path.join(state.base, 'old'));
      if (kind === 'directory') fs.mkdirSync(keep);
      else {
        const outside = path.join(state.base, 'other');
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, keep, 'junction');
      }
    });
    const authority = vi.fn();
    await withRemoteManagementAuthority(authority, () => cleanAgentScratch(scratch,
      kind === 'directory' ? undefined : { ...sweep, before: cutoff.getTime() }));
    expect(state.listed).toHaveBeenCalledWith(dir, false);
    expect(authority).not.toHaveBeenCalled();
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('rechecks Git metadata before unlinking', async () => {
    const keep = write();
    state.listed.mockImplementationOnce(() => fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere'));
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('stops if a new run appears while inspecting a leaf', async () => {
    const keep = write();
    state.observed.mockImplementation(file => {
      if (file === keep) state.runs.set(id, { projectPath: state.base });
    });
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('keeps a leaf when a cwd alias is registered during the final folder check', async () => {
    const keep = write();
    const alias = path.join(state.base, 'scratch-alias');
    fs.symlinkSync(dir, alias, 'junction');
    state.observed.mockImplementation(file => {
      if (file !== keep) return;
      state.observed.mockImplementationOnce(folder => {
        if (folder === dir) state.runs.set('quick_late', { projectPath: state.base, cwd: alias });
      });
    });

    await cleanAgentScratch(scratch);
    expect(state.runs.has('quick_late')).toBe(true);
    expect(state.unlinking).not.toHaveBeenCalled();
    expect(fs.readFileSync(keep, 'utf8')).toBe('data');
  });

  it('rechecks orphan status after listing the files to delete', async () => {
    const keep = write();
    age(keep, dir);
    let orphan = true;
    state.listed.mockImplementation((_, inspecting) => { if (!inspecting) orphan = false; });
    await cleanAgentScratch(scratch, { before, stillOrphan: () => orphan });
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('does not unlink through a replacement directory', async () => {
    const folder = path.join(dir, 'cache');
    fs.mkdirSync(folder);
    const keep = write(folder);
    state.observed.mockImplementation(file => {
      if (file !== keep) return;
      fs.renameSync(folder, path.join(state.base, 'original'));
      fs.mkdirSync(folder);
      write(folder);
    });
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it.each(['replaced', 'claimed'])('retains an empty directory %s during the final listing', async change => {
    state.listed.mockImplementation((_, inspecting) => {
      if (inspecting) return;
      if (change === 'claimed') state.runs.set(id, { projectPath: state.base });
      else {
        fs.renameSync(dir, path.join(state.base, 'old'));
        fs.mkdirSync(dir);
      }
    });
    await cleanAgentScratch(scratch);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it.each(['unlink', 'rmdir'])('stops at %s on loss of authority and reports partial progress', async operation => {
    const file = write();
    await withRemoteManagementAuthority(() => {
      if (operation === 'unlink' || !fs.existsSync(file)) throw new Error('retired');
    }, () => cleanAgentScratch(scratch));
    expect(fs.existsSync(file)).toBe(operation === 'unlink');
    expect(fs.existsSync(dir)).toBe(true);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', expect.any(String),
      { meta: { agentId: id, reason: 'disposed', reclaimedBytes: operation === 'unlink' ? 0 : 4, error: 'retired' } });
  });
});

describe('reviewed deletion', () => {
  const lapse = new Error('approval expired');
  let lapsed: boolean;
  const guard = vi.fn(async () => {});
  const onEffect = vi.fn<() => void>();
  const progress = new Set<DeleteReviewProgress>();
  const reviewed = () => withDeleteReview(guard, () => cleanAgentScratch(scratch), onEffect,
    () => { if (lapsed) throw lapse; }, { force: false, progress });
  beforeEach(() => { lapsed = false; progress.clear(); });
  const warned = (reclaimedBytes: number, error: string) => expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', expect.any(String),
    { meta: { agentId: id, reason: 'disposed', reclaimedBytes, error } });

  it('removes everything while approval is current, checking each removal without rehashing', async () => {
    write();
    await reviewed();
    expect(fs.existsSync(dir)).toBe(false);
    expect(onEffect).toHaveBeenCalledTimes(2);
    expect(guard).not.toHaveBeenCalled();
  });

  it('removes nothing and throws the refusal when approval lapses during the listing', async () => {
    const keep = write();
    state.listed.mockImplementation((_, inspecting) => { if (!inspecting) lapsed = true; });
    await expect(reviewed()).rejects.toBe(lapse);
    expect(fs.existsSync(keep)).toBe(true);
    expect(onEffect).not.toHaveBeenCalled();
    warned(0, lapse.message);
    expect(progress.size).toBe(0);
    expect(appLog).not.toHaveBeenCalledWith('core:agent-config', 'info', expect.anything(), expect.anything());
  });

  it('stops after the removal already made when approval then lapses', async () => {
    write();
    fs.writeFileSync(path.join(dir, 'second'), 'data');
    state.unlinking.mockImplementationOnce(() => { lapsed = true; });
    await expect(reviewed()).rejects.toBe(lapse);
    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect(onEffect).toHaveBeenCalledTimes(1);
    warned(4, lapse.message);
    expect([...progress]).toEqual(['scratch']);
  });

  it('keeps the emptied folder when approval lapses before its removal', async () => {
    write();
    state.unlinking.mockImplementationOnce(() => { lapsed = true; });
    await expect(reviewed()).rejects.toBe(lapse);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('throws a lost remote connection to the reviewed delete', async () => {
    const keep = write();
    await expect(withRemoteManagementAuthority(() => { throw new RemoteManagementAuthorityError(); }, reviewed))
      .rejects.toBeInstanceOf(RemoteManagementAuthorityError);
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('still only logs a removal that fails for another reason', async () => {
    const keep = write();
    state.unlinking.mockImplementationOnce(() => { throw new Error('busy at /private/worktree'); });
    await reviewed();
    expect(fs.existsSync(keep)).toBe(true);
    warned(0, 'Cleanup failed');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('/private/worktree');
  });
});
