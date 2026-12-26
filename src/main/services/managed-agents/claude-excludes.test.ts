import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { withRemoteManagementAuthority } from '../remote-management-authority';
import type { OrchestratorProvider } from '../../orchestrators/types';
import {
  EXCLUDES_MANIFEST, excludePatterns, isSameFolder, parentInstructionFiles, readLocalSettings,
  removeManagedClaudeExcludes, writeClaudeExcludes,
} from './claude-excludes';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('os', async (original) => ({ ...await original<typeof os>(), homedir: () => home }));
// Keep the ancestor walk independent of any instructions above the fixture.
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof fs.promises>();
  return {
    ...actual,
    stat: async (file: string) => {
      if (!file.startsWith(home + path.sep)) throw new Error('Outside fixture');
      return actual.stat(file);
    },
  };
});

let home: string;
let project: string;
let tree: string;
let settings: string;
let manifest: string;
let parentFile: string;
const provider = { conventions: { configDir: '.claude' } } as OrchestratorProvider;

function put(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function json(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-excludes-')));
  project = path.join(home, 'project');
  tree = path.join(project, 'agent');
  fs.mkdirSync(tree, { recursive: true });
  settings = path.join(tree, '.claude', 'settings.local.json');
  manifest = path.join(tree, EXCLUDES_MANIFEST);
  parentFile = path.join(project, 'CLAUDE.md');
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(home);
});

describe('Claude parent exclusions', () => {
  it('patterns cover the named rules folder and its resolved target recursively', () => {
    expect(excludePatterns([{ path: 'a\\rules', realPath: 'b/rules', folder: true }])).toEqual({
      patterns: ['a/rules/**', 'b/rules/**'], unmatched: [],
    });
  });

  it('adds only new parent entries and keeps the user settings on removal', async () => {
    put(parentFile, 'parent');
    put(path.join(home, '.claude', 'CLAUDE.md'), 'personal');
    const mine = { enabled: true, claudeMdExcludes: ['mine'] };
    put(settings, JSON.stringify(mine));
    expect(await writeClaudeExcludes(tree, provider)).toEqual([]);
    const pattern = parentFile.replace(/\\/g, '/');
    expect(json(settings)).toEqual({ enabled: true, claudeMdExcludes: ['mine', pattern] });
    expect(json(manifest)).toEqual({ settingsFile: '.claude/settings.local.json', entries: [pattern] });
    await removeManagedClaudeExcludes(tree);
    expect(json(settings)).toEqual(mine);
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it('reports files still read when local settings cannot be parsed', async () => {
    put(parentFile, 'parent');
    put(settings, '{');
    expect(await readLocalSettings(settings)).toBeNull();
    expect(await writeClaudeExcludes(tree, provider)).toEqual([{ path: parentFile, folder: false }]);
    expect(fs.readFileSync(settings, 'utf8')).toBe('{');
    expect(fs.existsSync(manifest)).toBe(false);
  });
});

describe('ancestor discovery', () => {
  it('resolves aliases and compares unresolved folders using platform case rules', async () => {
    const alias = path.join(home, 'alias');
    fs.symlinkSync(project, alias, 'junction');
    expect(await isSameFolder(alias, project)).toBe(true);
    const missing = path.join(home, 'Missing');
    expect(await isSameFolder(missing, missing.toLowerCase(), 'win32')).toBe(true);
    expect(await isSameFolder(missing, missing.toLowerCase(), 'linux')).toBe(false);
  });

  it('walks above the worktree, skipping user memory and entries of the wrong kind', async () => {
    put(path.join(tree, 'CLAUDE.md'), 'managed');
    fs.mkdirSync(parentFile);
    put(path.join(project, '.claude', 'rules'), 'not a folder');
    const nested = path.join(project, '.claude', 'CLAUDE.md');
    put(nested, 'project');
    const local = path.join(home, 'CLAUDE.local.md');
    put(local, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'rules'), { recursive: true });
    expect(await parentInstructionFiles(tree)).toEqual([
      { path: nested, folder: false }, { path: local, folder: false },
    ]);
  });

  it.runIf(process.platform !== 'win32')('covers both spellings of a linked file but owns the target only once', async () => {
    put(parentFile, 'linked');
    const link = path.join(project, 'CLAUDE.local.md');
    fs.symlinkSync(parentFile, link);
    expect(await parentInstructionFiles(tree)).toContainEqual({ path: link, realPath: parentFile, folder: false });
    await writeClaudeExcludes(tree, provider);
    expect(json(manifest).entries).toEqual([parentFile, link]);
    expect(json(settings).claudeMdExcludes).toEqual([parentFile, link]);
  });

  it('escapes glob syntax or reports the entire entry when a Windows path cannot be escaped', () => {
    const file = { path: 'plain', realPath: 'project[1]+(a)*/CLAUDE.md', folder: false };
    expect(excludePatterns([file])).toEqual(process.platform === 'win32'
      ? { patterns: [], unmatched: [file] }
      : { patterns: ['plain', 'project\\[1\\]\\+\\(a\\)\\*/CLAUDE.md'], unmatched: [] });
  });
});

describe('settings ownership', () => {
  it.each(['[]', 'null', '{"claudeMdExcludes":"all"}', '{"claudeMdExcludes":["ok",42]}'])(
    'refuses unsafe settings %s', async (content) => {
      put(settings, content);
      expect(await readLocalSettings(settings)).toBeNull();
    },
  );

  it('keeps pre-existing matches out of the manifest', async () => {
    put(parentFile, 'already covered');
    const original = JSON.stringify({ claudeMdExcludes: [parentFile.replace(/\\/g, '/')] });
    put(settings, original);
    await writeClaudeExcludes(tree, provider);
    expect(fs.existsSync(manifest)).toBe(false);
    expect(fs.readFileSync(settings, 'utf8')).toBe(original);
  });

  it('refreshes an equal-length list and removes a generated file on provider migration', async () => {
    put(parentFile, 'one');
    await writeClaudeExcludes(tree, provider);
    const renamed = path.join(project, 'CLAUDE.local.md');
    fs.renameSync(parentFile, renamed);
    await writeClaudeExcludes(tree, provider);
    expect(json(settings)).toEqual({ claudeMdExcludes: [renamed.replace(/\\/g, '/')] });
    const custom = { conventions: { configDir: '.other', localSettingsFile: 'custom.json' } } as OrchestratorProvider;
    await writeClaudeExcludes(tree, custom);
    expect(fs.existsSync(settings)).toBe(false);
    expect(json(manifest).settingsFile).toBe('.other/custom.json');
    const moved = path.join(tree, '.other', 'custom.json');
    put(moved, JSON.stringify({ ...json(moved), theme: 'dark' }));
    await removeManagedClaudeExcludes(tree);
    expect(json(moved)).toEqual({ theme: 'dark' });
  });

  it('retains a damaged file and its manifest for retry, requiring literal true for file ownership', async () => {
    const record = { settingsFile: '.claude/settings.local.json', entries: ['owned'], createdFile: 'true' };
    put(manifest, JSON.stringify(record));
    put(settings, '{');
    await removeManagedClaudeExcludes(tree);
    expect(json(manifest)).toEqual(record);
    expect(fs.readFileSync(settings, 'utf8')).toBe('{');
    put(settings, '{"claudeMdExcludes":["owned"]}');
    await removeManagedClaudeExcludes(tree);
    expect(json(settings)).toEqual({});
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it('rejects an escaping provider and discards an escaping manifest without touching its target', async () => {
    const outside = path.join(project, 'outside.json');
    const original = '{"claudeMdExcludes":["owned"]}';
    put(outside, original);
    put(manifest, JSON.stringify({ settingsFile: '../outside.json', entries: ['owned'] }));
    await removeManagedClaudeExcludes(tree);
    expect(fs.existsSync(manifest)).toBe(false);
    put(parentFile, 'parent');
    const unsafe = { conventions: { configDir: '..', localSettingsFile: 'outside.json' } } as OrchestratorProvider;
    await expect(writeClaudeExcludes(tree, unsafe)).rejects.toThrow(/escapes/);
    expect(fs.readFileSync(outside, 'utf8')).toBe(original);
  });
});

describe('remote authority', () => {
  const denied = new Error('revoked');
  it.each(['directory', 'settings', 'manifest'])('checks before creating the %s', async (step) => {
    put(parentFile, 'parent');
    const config = path.dirname(settings);
    const check = () => {
      if (step === 'directory' || fs.existsSync(step === 'settings' ? config : settings)) throw denied;
    };
    await expect(withRemoteManagementAuthority(check, () => writeClaudeExcludes(tree, provider))).rejects.toBe(denied);
    expect(fs.existsSync(config)).toBe(step !== 'directory');
    expect(fs.existsSync(settings)).toBe(step === 'manifest');
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it.each(['settings', 'manifest', 'invalid manifest'])('checks before deleting the %s', async (step) => {
    put(parentFile, 'parent');
    await writeClaudeExcludes(tree, provider);
    if (step === 'invalid manifest') put(manifest, '{');
    const check = () => {
      if (step !== 'manifest' || !fs.existsSync(settings)) throw denied;
    };
    await expect(withRemoteManagementAuthority(check, () => removeManagedClaudeExcludes(tree))).rejects.toBe(denied);
    expect(fs.existsSync(settings)).toBe(step !== 'manifest');
    expect(fs.existsSync(manifest)).toBe(true);
  });
});
