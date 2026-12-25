import * as fs from 'node:fs';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { withRemoteManagementAuthority } from '../remote-management-authority';
import {
  _setSkillsDeliveryRaceHooksForTesting, deliveredBefore, managedSkillExcludes, otherSkillFolders,
  SKILLS_MANIFEST, writeSkills,
} from './deliver-skills';
import type { Resolved } from './resolved-setup';
import { trackedFiles } from './worktree-paths';

// Simulate the pathname resolving to a different file after open without moving
// an open handle (which Windows can lock). All stats come from real files.
const redirect = vi.hoisted(() => new Map<string, string>());
vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename), cp: vi.fn(actual.cp),
    lstat: vi.fn((file: string, options?: fs.StatOptions) => actual.lstat(redirect.get(file) ?? file, options)),
  };
});
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./worktree-paths', async importOriginal => ({
  ...await importOriginal<typeof import('./worktree-paths')>(),
  trackedFiles: vi.fn(),
}));

const claude = { conventions: { configDir: '.claude', skillsDir: 'skills' } } as OrchestratorProvider;
const codex = { conventions: {
  configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills', previousSkillsRoots: ['.codex/skills'],
} } as OrchestratorProvider;
const unsafe = { name: 'ManagedStartRefused', code: 'skills_path_unsafe' };
type Skill = Resolved['skills'][number];

function skill(name: string, files: Skill['content']['files'] = [{ path: 'SKILL.md', content: 'managed' }]): Skill {
  return { id: name, name, revision: 1, builtin: false, content: { kind: 'skill', skillName: name, files } };
}

let temp: string;
let worktree: string;
let root: string;
let backup: string;

function put(file: string, data = 'original'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function manifest(folder: string, skills: unknown): void {
  put(path.join(folder, SKILLS_MANIFEST), JSON.stringify({ skills }));
}

const read = (file: string) => fs.readFileSync(file, 'utf8');

beforeEach(() => {
  temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skills-')));
  worktree = path.join(temp, 'tree');
  fs.mkdirSync(worktree);
  root = path.join(worktree, '.claude', 'skills');
  backup = path.join(temp, 'backup');
  vi.mocked(trackedFiles).mockResolvedValue({ ok: true, files: [] });
});

afterEach(() => {
  _setSkillsDeliveryRaceHooksForTesting(null);
  redirect.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  removeTestTempDirSync(temp);
});

describe('skill ownership and layout', () => {
  it('replaces a previously delivered folder whole, decodes binary assets and removes retired skills', async () => {
    manifest(root, ['build', 'old', 'already-gone']);
    put(path.join(root, 'build', 'obsolete'));
    put(path.join(root, 'old', 'SKILL.md'));
    put(path.join(root, 'mine', 'SKILL.md'));
    await writeSkills(worktree, claude, [skill('build', [
      { path: 'SKILL.md', content: 'résumé' },
      { path: 'assets/icon', content: 'AP+A', encoding: 'base64' },
    ])]);
    expect(read(path.join(root, 'build', 'SKILL.md'))).toBe('résumé');
    expect(fs.readFileSync(path.join(root, 'build', 'assets', 'icon'))).toEqual(Buffer.from([0, 255, 128]));
    expect(fs.existsSync(path.join(root, 'build', 'obsolete'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'old'))).toBe(false);
    expect(read(path.join(root, 'mine', 'SKILL.md'))).toBe('original');
    expect(await deliveredBefore(root)).toEqual(['build']);
  });

  it('refuses an unmanaged collision without backup and preserves the displaced tree when one is provided', async () => {
    const old = path.join(root, 'build', 'nested', 'notes');
    put(old);
    await expect(writeSkills(worktree, claude, [skill('build')])).rejects.toThrow(/didn't write/);
    expect(read(old)).toBe('original');
    await writeSkills(worktree, claude, [skill('build')], backup);
    const saved = fs.readdirSync(backup);
    expect(saved).toHaveLength(1);
    expect(read(path.join(backup, saved[0], 'nested', 'notes'))).toBe('original');
    expect(fs.existsSync(old)).toBe(false);
    expect(read(path.join(root, 'build', 'SKILL.md'))).toBe('managed');
  });

  it('migrates only listed legacy folders to the Codex layout, respecting tracked names regardless of case', async () => {
    const previous = path.join(worktree, '.codex', 'skills');
    const current = path.join(worktree, '.agents', 'skills');
    manifest(previous, ['old', 'saved']);
    for (const name of ['old', 'mine', 'saved']) put(path.join(previous, name, 'SKILL.md'));
    put(path.join(current, 'build', 'SKILL.md'));
    vi.mocked(trackedFiles).mockResolvedValue({ ok: true, files: ['.codex/skills/Saved/a', '.agents/skills/Build/a'] });
    expect(await writeSkills(worktree, codex, [{ ...skill('build'), builtin: true }, skill('custom')])).toEqual(['build']);
    expect(fs.readdirSync(previous).sort()).toEqual(['mine', 'saved']);
    expect(read(path.join(current, 'build', 'SKILL.md'))).toBe('original');
    expect(read(path.join(current, 'custom', 'SKILL.md'))).toBe('managed');
    expect(await deliveredBefore(current)).toEqual(['custom']);
  });

  it('rejects traversal in either the folder name or a nested file before writing outside the skill', async () => {
    await expect(writeSkills(worktree, claude, [skill('../escape')])).rejects.toThrow(/escapes/);
    expect(fs.existsSync(path.join(worktree, '.claude', 'escape'))).toBe(false);
    await expect(writeSkills(worktree, claude, [skill('ok', [{ path: '../outside', content: 'bad' }])])).rejects.toThrow(/escapes/);
    expect(fs.existsSync(path.join(root, 'outside'))).toBe(false);
    expect(fs.existsSync(path.join(root, SKILLS_MANIFEST))).toBe(false);
  });

  it('rejects a junction in the provider prefix before creating any outside directories', async () => {
    const outside = path.join(temp, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(worktree, '.claude'), 'junction');
    await expect(writeSkills(worktree, claude, [skill('bad')])).rejects.toMatchObject(unsafe);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('what cleanup may own', () => {
  it('filters malformed manifest entries and produces only literal, anchored, deduplicated excludes across worktrees', async () => {
    const second = path.join(temp, 'second');
    const current = path.join(worktree, '.agents', 'skills');
    manifest(current, [null, 2, {}, '', '.', '..', '../escape', 'nested/dir', 'safe', 'safe', '*', '#all', 'a?', '[a]', '!bad']);
    manifest(path.join(worktree, '.codex', 'skills'), ['legacy']);
    manifest(path.join(second, '.agents', 'skills'), ['safe', 'another']);
    expect(await deliveredBefore(current)).toEqual(['safe', 'safe', '*', '#all', 'a?', '[a]', '!bad']);
    expect(await managedSkillExcludes([worktree, second, worktree], codex)).toEqual([
      `/.agents/skills/${SKILLS_MANIFEST}`, '/.agents/skills/another/', '/.agents/skills/safe/',
      `/.codex/skills/${SKILLS_MANIFEST}`, '/.codex/skills/legacy/',
    ]);
  });

  it.each(['{broken', 'null', '{"skills":"mine"}'])('never treats %s as a cleanup list', async text => {
    put(path.join(root, SKILLS_MANIFEST), text);
    put(path.join(root, 'mine', 'SKILL.md'));
    expect(await deliveredBefore(root)).toEqual([]);
    await writeSkills(worktree, claude, [skill('new')]);
    expect(read(path.join(root, 'mine', 'SKILL.md'))).toBe('original');
    expect(await deliveredBefore(root)).toEqual(['new']);
  });

  it.each([0, 1])('checks the manifest size before deleting anything (1 MiB + %i bytes)', async extra => {
    const file = path.join(root, SKILLS_MANIFEST);
    const text = '{"skills":["old"]}'.padEnd(1024 * 1024 + extra);
    put(file, text);
    put(path.join(root, 'old', 'SKILL.md'));
    const delivery = writeSkills(worktree, claude, []);
    if (extra) {
      await expect(delivery).rejects.toMatchObject(unsafe);
      expect(read(file)).toBe(text);
      expect(read(path.join(root, 'old', 'SKILL.md'))).toBe('original');
    } else {
      await delivery;
      expect(fs.existsSync(path.join(root, 'old'))).toBe(false);
      expect(JSON.parse(read(file))).toEqual({ skills: [] });
    }
  });

  it('distinguishes tracked files, gitlinks, similarly prefixed names, hidden folders and untracked skills', async () => {
    for (const name of ['repo', 'rep', 'module', 'current', '.hidden', 'retired']) put(path.join(root, name, 'SKILL.md'));
    manifest(root, ['retired']);
    const tracked = ['.claude/skills/repo/SKILL.md', '.claude/skills/module', '.claude/skills/retired/SKILL.md'];
    vi.mocked(trackedFiles).mockResolvedValue({ ok: true, files: tracked });
    expect(await otherSkillFolders(worktree, claude, ['current'])).toEqual({
      tracked: ['module', 'repo', 'retired'], untracked: ['rep'], kept: [],
    });
    // The ownership scan also protects a folder recorded under a different case.
    vi.mocked(trackedFiles).mockResolvedValueOnce({ ok: true, files: ['.claude/skills/Retired/SKILL.md'] });
    await writeSkills(worktree, claude, [], backup);
    expect(read(path.join(root, 'retired', 'SKILL.md'))).toBe('original');
    expect(fs.readdirSync(root).sort()).toEqual([SKILLS_MANIFEST, '.hidden', 'module', 'repo', 'retired'].sort());
    expect(fs.readdirSync(backup).map(name => name.split('-')[0]).sort()).toEqual(['current', 'rep']);
  });

  it('leaves tracked retired built-ins to the project but backs up a custom collision before replacing it', async () => {
    for (const name of ['retired', 'custom']) put(path.join(root, name, 'SKILL.md'));
    vi.mocked(trackedFiles).mockResolvedValue({ ok: true, files: ['.claude/skills/retired/a', '.claude/skills/custom/a'] });
    const result = await writeSkills(worktree, claude, [{ ...skill('retired'), retiredCopy: true }, skill('custom')], backup);
    expect(result).toEqual(['retired']);
    expect(read(path.join(root, 'retired', 'SKILL.md'))).toBe('original');
    expect(read(path.join(root, 'custom', 'SKILL.md'))).toBe('managed');
    expect(await deliveredBefore(root)).toEqual(['custom']);
    const [saved] = fs.readdirSync(backup);
    expect(read(path.join(backup, saved, 'SKILL.md'))).toBe('original');
  });

  it('preserves unknown, retired and legacy folders when Git fails and refreshes only a known managed built-in', async () => {
    const current = path.join(worktree, '.agents', 'skills');
    const previous = path.join(worktree, '.codex', 'skills');
    manifest(previous, ['legacy']);
    put(path.join(previous, 'legacy', 'SKILL.md'));
    manifest(current, ['old', 'ours']);
    for (const name of ['old', 'ours', 'mine']) put(path.join(current, name, 'SKILL.md'));
    vi.mocked(trackedFiles).mockResolvedValue({ ok: false, code: 'EACCES' });
    expect(await otherSkillFolders(worktree, codex, ['ours'])).toEqual({
      tracked: [], untracked: [], kept: ['mine', 'old'], keptReason: 'git', gitErrorCode: 'EACCES',
    });
    expect(await writeSkills(worktree, codex, ['mine', 'ours'].map(name => ({ ...skill(name), builtin: true })), backup))
      .toEqual(['mine']);
    expect(await deliveredBefore(previous)).toEqual(['legacy']);
    expect(read(path.join(previous, 'legacy', 'SKILL.md'))).toBe('original');
    expect(read(path.join(current, 'ours', 'SKILL.md'))).toBe('managed');
    for (const name of ['mine', 'old']) expect(read(path.join(current, name, 'SKILL.md'))).toBe('original');
    expect(fs.existsSync(backup)).toBe(false);
  });

  it('leaves the source and manifest intact if backup copying fails', async () => {
    const old = path.join(root, 'mine', 'SKILL.md');
    put(old);
    manifest(root, []);
    vi.mocked(fsp.cp).mockRejectedValueOnce(new Error('backup full'));
    await expect(writeSkills(worktree, claude, [skill('mine')], backup)).rejects.toThrow('backup full');
    expect(read(old)).toBe('original');
    expect(JSON.parse(read(path.join(root, SKILLS_MANIFEST)))).toEqual({ skills: [] });
  });
});

describe('containment and identity across filesystem changes', () => {
  it('rejects a provider escape and a linked worktree before creating their skills roots', async () => {
    const provider = { conventions: { skillsRoot: '../outside/skills' } } as OrchestratorProvider;
    await expect(writeSkills(worktree, provider, [])).rejects.toMatchObject(unsafe);
    // Reject a lexical escape before probing even the worktree's parent.
    expect(vi.mocked(fsp.lstat).mock.calls.map(([file]) => file)).not.toContain(temp);
    expect(fs.existsSync(path.join(temp, 'outside'))).toBe(false);
    const linked = path.join(temp, 'linked');
    fs.symlinkSync(worktree, linked, 'junction');
    await expect(writeSkills(linked, claude, [])).rejects.toMatchObject(unsafe);
    expect(fs.readdirSync(worktree)).toEqual([]);
  });

  it('never offers to move skills found through a linked root and leaves a linked legacy tree alone', async () => {
    const outside = path.join(temp, 'outside');
    manifest(outside, ['private']);
    put(path.join(outside, 'private', 'SKILL.md'));
    for (const config of ['.claude', '.codex']) {
      fs.mkdirSync(path.join(worktree, config));
      fs.symlinkSync(outside, path.join(worktree, config, 'skills'), 'junction');
    }
    expect(await otherSkillFolders(worktree, claude, [])).toEqual({
      tracked: [], untracked: [], kept: ['private'], keptReason: 'link',
    });
    await writeSkills(worktree, codex, []);
    expect(await deliveredBefore(outside)).toEqual(['private']);
    expect(read(path.join(outside, 'private', 'SKILL.md'))).toBe('original');
  });

  it.each(['listed file', 'listed link', 'incoming file', 'incoming link'])('refuses a %s without removing it', async kind => {
    const target = path.join(root, 'build');
    manifest(root, kind.startsWith('listed') ? ['build'] : []);
    const outside = path.join(temp, 'outside');
    put(path.join(outside, 'SKILL.md'));
    if (kind.endsWith('link')) fs.symlinkSync(outside, target, 'junction');
    else put(target);
    const skills = kind.startsWith('listed') ? [] : [skill('build')];
    const refusal = kind === 'incoming file' ? { ...unsafe, message: expect.stringContaining('non-directory file') } : unsafe;
    await expect(writeSkills(worktree, claude, skills, backup)).rejects.toMatchObject(refusal);
    expect(read(path.join(outside, 'SKILL.md'))).toBe('original');
    if (kind.endsWith('link')) expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    else expect(read(target)).toBe('original');
    expect(fs.existsSync(backup)).toBe(false);
  });

  it('rejects a manifest whose open handle does not match the initial file identity', async () => {
    manifest(root, ['mine']);
    manifest(temp, []);
    put(path.join(root, 'mine', 'SKILL.md'));
    redirect.set(path.join(root, SKILLS_MANIFEST), path.join(temp, SKILLS_MANIFEST));
    await expect(writeSkills(worktree, claude, [])).rejects.toMatchObject(unsafe);
    expect(read(path.join(root, 'mine', 'SKILL.md'))).toBe('original');
    expect(await deliveredBefore(root)).toEqual(['mine']);
  });

  it('refuses a non-file manifest before even opening it', async () => {
    fs.mkdirSync(path.join(root, SKILLS_MANIFEST), { recursive: true });
    await expect(writeSkills(worktree, claude, [])).rejects.toMatchObject(unsafe);
    expect(fsp.open).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not trust a symlinked cleanup list', async () => {
    manifest(temp, ['mine']);
    put(path.join(root, 'mine', 'SKILL.md'));
    fs.symlinkSync(path.join(temp, SKILLS_MANIFEST), path.join(root, SKILLS_MANIFEST));
    await expect(writeSkills(worktree, claude, [])).rejects.toMatchObject(unsafe);
    expect(read(path.join(root, 'mine', 'SKILL.md'))).toBe('original');
    expect(await deliveredBefore(temp)).toEqual(['mine']);
  });

  it('detects a new junction inside the bundle before mkdir can reach outside', async () => {
    const outside = path.join(temp, 'outside');
    fs.mkdirSync(outside);
    _setSkillsDeliveryRaceHooksForTesting({ afterSkillFileOpen: async target => {
      if (path.basename(target) === 'first') fs.symlinkSync(outside, path.join(path.dirname(target), 'assets'), 'junction');
    } });
    await expect(writeSkills(worktree, claude, [skill('build', [
      { path: 'first', content: 'ok' }, { path: 'assets/sub/payload', content: 'secret' },
    ])])).rejects.toMatchObject(unsafe);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.each(['folder', 'worktree'])('rechecks a replaced %s immediately before removal', async which => {
    manifest(root, ['old']);
    const file = path.join(root, 'old', 'SKILL.md');
    put(file);
    _setSkillsDeliveryRaceHooksForTesting({ beforeSkillDirRemove: async dir => {
      if (which === 'folder') {
        fs.renameSync(dir, dir + '.orig');
        put(file, 'replacement');
      } else {
        // Keep the exact root and skill inodes, changing only the worktree.
        fs.renameSync(worktree, worktree + '.orig');
        fs.mkdirSync(worktree);
        fs.renameSync(path.join(worktree + '.orig', '.claude'), path.join(worktree, '.claude'));
      }
    } });
    await expect(writeSkills(worktree, claude, [])).rejects.toMatchObject(unsafe);
    expect(read(file)).toBe(which === 'folder' ? 'replacement' : 'original');
  });

  it('retains a replacement legacy manifest after removing previously listed skills', async () => {
    const previous = path.join(worktree, '.codex', 'skills');
    const file = path.join(previous, SKILLS_MANIFEST);
    manifest(previous, ['old']);
    put(path.join(previous, 'old', 'SKILL.md'));
    _setSkillsDeliveryRaceHooksForTesting({ beforeSkillDirRemove: async () => {
      fs.renameSync(file, file + '.orig');
      manifest(previous, ['new']);
    } });
    await writeSkills(worktree, codex, []);
    expect(await deliveredBefore(previous)).toEqual(['new']);
    expect(fs.existsSync(path.join(previous, 'old'))).toBe(false);
  });

  it('checks remote authority again between verification and recursive removal', async () => {
    manifest(root, ['old']);
    const file = path.join(root, 'old', 'SKILL.md');
    put(file);
    let revoked = false;
    _setSkillsDeliveryRaceHooksForTesting({ beforeSkillDirRemove: async () => { revoked = true; } });
    await expect(withRemoteManagementAuthority(() => {
      if (revoked) throw new Error('revoked');
    }, () => writeSkills(worktree, claude, []))).rejects.toThrow('revoked');
    expect(read(file)).toBe('original');
  });

  it.each(['hard link', 'different identity'])('writes no payload after open exposes a %s', async race => {
    const outside = path.join(temp, 'outside');
    _setSkillsDeliveryRaceHooksForTesting({ afterSkillFileOpen: async target => {
      if (race === 'hard link') fs.linkSync(target, outside);
      else {
        put(outside);
        redirect.set(target, outside);
      }
    } });
    await expect(writeSkills(worktree, claude, [skill('build')])).rejects.toMatchObject(unsafe);
    expect(read(path.join(root, 'build', 'SKILL.md'))).toBe('');
    expect(read(outside)).toBe(race === 'hard link' ? '' : 'original');
    expect(fs.existsSync(path.join(root, SKILLS_MANIFEST))).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('only marks explicitly executable scripts as executable', async () => {
    await writeSkills(worktree, claude, [skill('build', [
      { path: 'run', content: 'run', executable: true }, { path: 'SKILL.md', content: 'read' },
    ])]);
    expect(fs.statSync(path.join(root, 'build', 'run')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(root, 'build', 'SKILL.md')).mode & 0o111).toBe(0);
  });
});

describe('manifest commit and partial failure', () => {
  it('rejects duplicate destinations without truncating prior bytes or claiming an incomplete bundle', async () => {
    manifest(root, ['build']);
    const file = path.join(root, SKILLS_MANIFEST);
    const before = read(file);
    await expect(writeSkills(worktree, claude, [skill('build', [
      { path: 'SKILL.md', content: 'first' }, { path: 'SKILL.md', content: 'second' },
    ]), skill('later')])).rejects.toMatchObject(unsafe);
    // The manifest is atomic. The first file has already been written.
    expect(read(path.join(root, 'build', 'SKILL.md'))).toBe('first');
    expect(read(file)).toBe(before);
    expect(fs.existsSync(path.join(root, 'later'))).toBe(false);
  });

  it.each(['replaced', 'removed', 'created'])('rejects a manifest %s during delivery', async change => {
    const file = path.join(root, SKILLS_MANIFEST);
    if (change !== 'created') manifest(root, []);
    _setSkillsDeliveryRaceHooksForTesting({ afterSkillFileOpen: async () => {
      if (change !== 'created') fs.renameSync(file, file + '.orig');
      if (change !== 'removed') manifest(root, ['concurrent']);
    } });
    await expect(writeSkills(worktree, claude, [skill('build')])).rejects.toMatchObject(unsafe);
    if (change === 'removed') expect(fs.existsSync(file)).toBe(false);
    else expect(await deliveredBefore(root)).toEqual(['concurrent']);
  });

  it('refuses a mismatched staging identity before writing the manifest', async () => {
    const outside = path.join(temp, 'outside');
    put(outside);
    vi.mocked(fsp.open).mockImplementationOnce(async (...args) => {
      redirect.set(String(args[0]), outside);
      return fs.promises.open(...args);
    });
    await expect(writeSkills(worktree, claude, [])).rejects.toMatchObject(unsafe);
    expect(read(outside)).toBe('original');
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('rechecks the destination after staging and removes the temp file on conflict', async () => {
    vi.mocked(fsp.open).mockImplementationOnce(async (...args) => {
      // With an absent manifest and no bundles the only open is for staging.
      manifest(root, ['concurrent']);
      return fs.promises.open(...args);
    });
    await expect(writeSkills(worktree, claude, [])).rejects.toMatchObject(unsafe);
    expect(await deliveredBefore(root)).toEqual(['concurrent']);
    expect(fs.readdirSync(root)).toEqual([SKILLS_MANIFEST]);
  });

  it('abandons a staged manifest if authority expires before rename', async () => {
    await expect(withRemoteManagementAuthority(() => {
      if (fs.existsSync(root) && fs.readdirSync(root).some(name => name.endsWith('.tmp'))) throw new Error('revoked');
    }, () => writeSkills(worktree, claude, []))).rejects.toThrow('revoked');
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('keeps the last manifest intact on rename failure, clears staging and can retry', async () => {
    manifest(root, []);
    const file = path.join(root, SKILLS_MANIFEST);
    const before = read(file);
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('rename failed'));
    await expect(writeSkills(worktree, claude, [skill('build')])).rejects.toThrow('rename failed');
    expect(read(file)).toBe(before);
    expect(fs.readdirSync(root).sort()).toEqual([SKILLS_MANIFEST, 'build'].sort());
    await writeSkills(worktree, claude, [skill('build')], backup);
    expect(await deliveredBefore(root)).toEqual(['build']);
    expect(fs.readdirSync(backup)).toHaveLength(1);
  });
});
