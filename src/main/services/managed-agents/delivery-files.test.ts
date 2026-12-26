import * as os from 'node:os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { appLog } from '../log-service';
import { trackedFiles } from './worktree-paths';
import {
  copilotRepoInstructions, displayPath, forwardSlashes, insideDir, instructionsFileRel,
  isTrackedFile, rootFileCandidates, rootFileExcludes,
} from './delivery-files';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./worktree-paths', () => ({ trackedFiles: vi.fn() }));
vi.mock('path', async original => ({ ...await original<typeof import('path')>() }));

function provider(id: string, overrides: Partial<OrchestratorProvider['conventions']> = {}) {
  return {
    id,
    conventions: {
      configDir: '.config\\cli', legacyInstructionsFile: 'AGENTS.md', mcpConfigFile: '.config\\servers.json',
      localSettingsFile: 'local.json', settingsFormat: 'json', ...overrides,
    },
  } as OrchestratorProvider;
}

const worktree = path.resolve('worktree');
const claude = provider('claude-code', { legacyInstructionsFile: 'CLAUDE.md' });
const candidates = ['CLAUDE.md', '.config/servers.json', '.config/cli/local.json'];
const git = vi.mocked(trackedFiles);

describe('skill containment and CLI paths', () => {
  const dir = path.join(worktree, 'dir');

  it('allows the folder itself and normalized descendants', () => {
    expect(insideDir(dir, '.')).toBe(dir);
    expect(insideDir(dir, 'a/../b/file')).toBe(path.join(dir, 'b', 'file'));
  });

  it.each(['..', '../dir2/file', path.join(worktree, 'outside')])('rejects %s', (rel) => {
    expect(() => insideDir(dir, rel)).toThrow(new Error('skill file escapes its folder: ' + rel));
  });

  it('normalizes every backslash without rewriting existing separators', () => {
    expect(forwardSlashes('a\\b/c\\d')).toBe('a/b/c/d');
  });

  it('uses the config folder only for Copilot with both path components', () => {
    expect(rootFileCandidates(provider('copilot-cli'))).toEqual(['.config/cli/AGENTS.md', '.config/servers.json']);
    expect(instructionsFileRel(provider('copilot-cli', { configDir: undefined }))).toBe('AGENTS.md');
    expect(instructionsFileRel(provider('copilot-cli', { legacyInstructionsFile: '' }))).toBe('');
    expect(rootFileCandidates(claude)).toEqual(candidates);
    expect(rootFileCandidates(provider('codex-cli', { settingsFormat: 'toml' }))).toEqual(['AGENTS.md']);
  });
});

describe('git evidence', () => {
  it('checks all candidate paths and anchors only the untracked ones at the root', async () => {
    git.mockResolvedValue({ ok: true, files: ['.config/servers.json'] });
    expect(await rootFileExcludes(worktree, claude)).toEqual(['/CLAUDE.md', '/.config/cli/local.json']);
    expect(git).toHaveBeenCalledExactlyOnceWith(worktree, candidates);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('warns with the git error and excludes every candidate when tracking is unknown', async () => {
    git.mockResolvedValue({ ok: false, code: 'EACCES' });
    expect(await rootFileExcludes(worktree, claude)).toEqual(candidates.map(file => '/' + file));
    expect(appLog).toHaveBeenCalledExactlyOnceWith('core:managed', 'warn', expect.stringContaining('tracked'), {
      meta: { code: 'EACCES' },
    });
  });

  it('omits the file Copilot delivers and sorts tracked instructions in locale order', async () => {
    const others = ['CLAUDE.md', '.claude/rules/Z.md', '.claude/rules/a.md'];
    git.mockResolvedValue({ ok: true, files: [...others, 'AGENTS.md'] });
    const copilot = provider('copilot-cli', { configDir: '' });
    expect(await copilotRepoInstructions(worktree, copilot)).toEqual(others.sort((a, b) => a.localeCompare(b)));
    expect(git).toHaveBeenCalledExactlyOnceWith(worktree, ['CLAUDE.md', 'AGENTS.md', '.claude/rules']);
  });

  it('returns no repo instructions without git evidence', async () => {
    git.mockResolvedValue({ ok: false, code: 'ENOENT' });
    expect(await copilotRepoInstructions(worktree, provider('copilot-cli'))).toEqual([]);
  });

  it('distinguishes a tracked path, another tracked file and a failed lookup', async () => {
    git.mockResolvedValueOnce({ ok: true, files: ['AGENTS.md'] })
      .mockResolvedValueOnce({ ok: true, files: ['other'] })
      .mockResolvedValueOnce({ ok: false, code: '128' });
    for (const expected of [true, false, null]) {
      expect(await isTrackedFile(worktree, 'AGENTS.md')).toBe(expected);
      expect(git).toHaveBeenLastCalledWith(worktree, ['AGENTS.md']);
    }
  });
});

describe('displayPath', () => {
  const home = os.homedir();
  const project = path.join(home, 'project');

  it('prefers a project-relative path to home and marks only folders', () => {
    const file = path.join(project, 'nested', 'more\\file');
    expect(displayPath(project, file, false)).toBe('nested/more/file');
    expect(displayPath(project, path.join(project, 'nested'), true)).toBe('nested/');
  });

  it('still abbreviates home when Windows returns an absolute path across drives', () => {
    const file = path.join(home, 'notes.md');
    vi.spyOn(path, 'relative').mockReturnValueOnce(file);
    expect(displayPath(worktree, file, false)).toBe('~/notes.md');
  });

  it('abbreviates paths under home, including the project itself, with a component boundary', () => {
    expect(displayPath(project, project, true)).toBe('~/project/');
    expect(displayPath(project, path.join(home, 'other'), false)).toBe('~/other');
    const outside = path.join(home + '-other', 'file');
    expect(displayPath(project, outside, false)).toBe(forwardSlashes(outside));
  });
});
