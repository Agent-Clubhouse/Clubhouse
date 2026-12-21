import { setRoutingPolicyListener } from './helper-routing-changes';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';

vi.mock('fs/promises', () => ({
  copyFile: vi.fn(async () => {}),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  stat: vi.fn(),
  lstat: vi.fn(),
  realpath: vi.fn(),
  open: vi.fn(),
  rename: vi.fn(),
  readdir: vi.fn(() => Promise.resolve([])),
  rm: vi.fn(),
  unlink: vi.fn(),
}));

vi.mock('./settings-store', () => ({
  backupUnreadableFile: vi.fn(),
  replaceFile: async (file: string, body: string) => {
    const fs = await import('fs/promises');
    await fs.writeFile(file, body, 'utf-8');
  },
}));

// Keep existing primary-write assertions; backup publication is observed separately.
vi.mock('../util/atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomic-file')>();
  return {
    ...actual,
    replaceFile: vi.fn(async (file: string, body: string, _mode?: number, precondition?: import('../util/atomic-file').CommitPrecondition) => {
      if (precondition) { await precondition.prepare(); precondition.check(); }
      if (!file.endsWith('.bak')) {
        const fs = await import('fs/promises');
        await fs.writeFile(file, body, 'utf-8');
      }
    }),
  };
});

vi.mock('./local-excludes', () => ({ ensureLocalExcludesOnce: vi.fn(async () => {}) }));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import * as fsp from 'fs/promises';
import { pathExists } from './fs-utils';
import { appLog } from './log-service';
import { backupUnreadableFile } from './settings-store';
import { ensureLocalExcludesOnce } from './local-excludes';
import { replaceFile } from '../util/atomic-file';
import {
  readClaudeMd, writeClaudeMd, readPermissions, writePermissions,
  readSkillContent, writeSkillContent, deleteSkill,
  listSkills,
  readMcpRawJson, writeMcpRawJson, readMcpConfig, readCodexMcpConfig,
  readLaunchWrapper, readDefaultMcps, writeDefaultMcps,
  readProjectAgentDefaults, writeProjectAgentDefaults, projectSettingsMutationState, applyAgentDefaults,
  readWrapperCatalogSnapshot, writeWrapperCatalogSnapshot,
  readMcpConfigs,
  readSourceMissionContent,
  SettingsConventions,
} from './agent-settings-service';
import type { WrapperCatalogSnapshot } from '../../shared/types';

const WORKTREE = '/test/worktree';

/** Create an error that mimics Node.js ENOENT (has .code property). */
function makeEnoent(filePath = ''): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${filePath}'`);
  err.code = 'ENOENT';
  return err;
}

function makeFakeStat(kind: 'dir' | 'file', ino: bigint) {
  return {
    dev: 1n,
    ino,
    mode: kind === 'dir' ? 0o040755n : 0o100644n,
    nlink: 1n,
    size: 0n,
    mtimeNs: 1n,
    ctimeNs: 1n,
    isDirectory: () => kind === 'dir',
    isFile: () => kind === 'file',
    isSymbolicLink: () => false,
  };
}

/** Configure mocked fs/promises lstat/realpath/open/mkdir/rename for deterministic path-containment tests. */
function mockSafeFs(opts: { dirs?: string[]; files?: Record<string, string> } = {}): {
  written: Map<string, string>;
} {
  const dirs = new Set((opts.dirs ?? []).map((d) => path.resolve(d)));
  const files = new Map<string, string>(
    Object.entries(opts.files ?? {}).map(([k, v]) => [path.resolve(k), v]),
  );
  const written = new Map<string, string>();
  const inodes = new Map<string, bigint>();
  let nextIno = 100n;
  const inoFor = (p: string): bigint => {
    const existing = inodes.get(p);
    if (existing !== undefined) return existing;
    const assigned = nextIno++;
    inodes.set(p, assigned);
    return assigned;
  };

  vi.mocked(fsp.lstat).mockImplementation(async (p: Parameters<typeof fsp.lstat>[0]) => {
    const resolved = path.resolve(String(p));
    if (files.has(resolved)) return makeFakeStat('file', inoFor(resolved)) as never;
    if (dirs.has(resolved)) return makeFakeStat('dir', inoFor(resolved)) as never;
    throw makeEnoent(resolved);
  });
  vi.mocked(fsp.realpath).mockImplementation(async (p: Parameters<typeof fsp.realpath>[0]) => path.resolve(String(p)));
  vi.mocked(fsp.mkdir).mockImplementation(async (p: Parameters<typeof fsp.mkdir>[0]) => {
    const resolved = path.resolve(String(p));
    dirs.add(resolved);
    return undefined;
  });
  vi.mocked(fsp.open).mockImplementation(async (p: Parameters<typeof fsp.open>[0]) => {
    const resolved = path.resolve(String(p));
    let staged = files.get(resolved) ?? '';
    return {
      stat: async () => makeFakeStat('file', inoFor(resolved)),
      readFile: async () => staged,
      writeFile: async (body: string) => {
        staged = body;
        files.set(resolved, body);
      },
      close: async () => undefined,
    } as never;
  });
  vi.mocked(fsp.rename).mockImplementation(async (from: Parameters<typeof fsp.rename>[0], to: Parameters<typeof fsp.rename>[1]) => {
    const src = path.resolve(String(from));
    const dst = path.resolve(String(to));
    const body = files.get(src) ?? '';
    files.delete(src);
    files.set(dst, body);
    written.set(dst, body);
  });

  return { written };
}

describe('readClaudeMd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads from CLAUDE.md at project root', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (String(p) === path.join(WORKTREE, 'CLAUDE.md')) return '# Project content';
      throw new Error('not found');
    });

    const result = await readClaudeMd(WORKTREE);
    expect(result).toBe('# Project content');
    expect(vi.mocked(fsp.readFile)).toHaveBeenCalledWith(
      path.join(WORKTREE, 'CLAUDE.md'),
      'utf-8',
    );
  });

  it('does not read from .claude/CLAUDE.local.md', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (String(p).includes('CLAUDE.local.md')) return '# Local content';
      throw new Error('not found');
    });

    const result = await readClaudeMd(WORKTREE);
    expect(result).toBe('');
  });

  it('returns empty string when file does not exist', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(new Error('not found'));

    const result = await readClaudeMd(WORKTREE);
    expect(result).toBe('');
  });
});

describe('writeClaudeMd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes to CLAUDE.md at project root', async () => {
    await writeClaudeMd(WORKTREE, '# New content');
    expect(vi.mocked(fsp.writeFile)).toHaveBeenCalledWith(
      path.join(WORKTREE, 'CLAUDE.md'),
      '# New content',
      'utf-8',
    );
  });

  it('does not create .claude directory', async () => {
    await writeClaudeMd(WORKTREE, '# Content');
    expect(vi.mocked(fsp.mkdir)).not.toHaveBeenCalled();
  });
});

describe('readPermissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads allow and deny from settings.local.json', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      permissions: {
        allow: ['Bash(git:*)', 'Read'],
        deny: ['WebFetch'],
      },
      hooks: { PreToolUse: [] },
    }));

    const result = await readPermissions(WORKTREE);
    expect(result.allow).toEqual(['Bash(git:*)', 'Read']);
    expect(result.deny).toEqual(['WebFetch']);
  });

  it('returns empty object when file does not exist', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());

    const result = await readPermissions(WORKTREE);
    expect(result).toEqual({});
    expect(appLog).not.toHaveBeenCalled();
  });

  it('returns empty object when permissions key is missing', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      hooks: { PreToolUse: [] },
    }));

    const result = await readPermissions(WORKTREE);
    expect(result).toEqual({});
  });

  it('handles missing allow or deny arrays', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      permissions: { allow: ['Read'] },
    }));

    const result = await readPermissions(WORKTREE);
    expect(result.allow).toEqual(['Read']);
    expect(result.deny).toBeUndefined();
  });
});

describe('writePermissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes permissions to settings.local.json', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({}));

    await writePermissions(WORKTREE, { allow: ['Read', 'Write'], deny: ['WebFetch'] });

    expect(fsp.writeFile).toHaveBeenCalledTimes(1);
    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.permissions.allow).toEqual(['Read', 'Write']);
    expect(written.permissions.deny).toEqual(['WebFetch']);
  });

  it('preserves existing hooks when writing permissions', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo test' }] }] },
    }));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await writePermissions(WORKTREE, { allow: ['Bash(git:*)'] });

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.permissions.allow).toEqual(['Bash(git:*)']);
    expect(written.hooks.PreToolUse).toHaveLength(1);
  });

  it('removes permissions key when both arrays are empty', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: {},
    }));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await writePermissions(WORKTREE, { allow: [], deny: [] });

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.permissions).toBeUndefined();
    expect(written.hooks).toBeDefined();
  });

  it('creates settings parent directory if it does not exist', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());

    await writePermissions(WORKTREE, { allow: ['Read'] });

    expect(fsp.mkdir).toHaveBeenCalledWith(
      path.dirname(path.join(WORKTREE, '.claude', 'settings.local.json')),
      { recursive: true },
    );
    expect(appLog).not.toHaveBeenCalled();
  });

  it('handles only allow without deny', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({}));

    await writePermissions(WORKTREE, { allow: ['Bash(git:*)'] });

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.permissions.allow).toEqual(['Bash(git:*)']);
    expect(written.permissions.deny).toBeUndefined();
  });

  it('handles only deny without allow', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({}));

    await writePermissions(WORKTREE, { deny: ['WebFetch'] });

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.permissions.deny).toEqual(['WebFetch']);
    expect(written.permissions.allow).toBeUndefined();
  });
});

// --- Skill content CRUD ---

describe('readSourceMissionContent', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('reads the mission .md file body', async () => {
    const missionFile = path.join('/project', '.clubhouse', 'missions', 'implement.md');
    mockSafeFs({
      dirs: ['/project', path.join('/project', '.clubhouse'), path.join('/project', '.clubhouse', 'missions')],
      files: { [missionFile]: '# Mission steps' },
    });
    const result = await readSourceMissionContent('/project', 'implement');
    expect(result).toBe('# Mission steps');
    expect(fsp.open).toHaveBeenCalledWith(path.resolve(missionFile), expect.any(Number));
  });

  it('returns empty string when mission file does not exist', async () => {
    mockSafeFs({
      dirs: ['/project', path.join('/project', '.clubhouse'), path.join('/project', '.clubhouse', 'missions')],
    });
    expect(await readSourceMissionContent('/project', 'missing')).toBe('');
  });

  it('returns empty string for empty mission id without touching disk', async () => {
    expect(await readSourceMissionContent('/project', '')).toBe('');
    expect(fsp.open).not.toHaveBeenCalled();
    expect(fsp.lstat).not.toHaveBeenCalled();
  });

  it('returns empty string for invalid mission id without touching disk or leaking id', async () => {
    expect(await readSourceMissionContent('/project', '../../secret-id')).toBe('');
    expect(fsp.open).not.toHaveBeenCalled();
    expect(fsp.lstat).not.toHaveBeenCalled();
    expect(fsp.readFile).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings',
      'warn',
      'Skipped invalid mission identifier',
      { meta: { reason: 'invalid_name' } },
    );
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('secret-id');
  });
});

describe('readSkillContent', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('reads SKILL.md from the skill directory', async () => {
    const skillFile = path.join(WORKTREE, '.claude', 'skills', 'my-skill', 'SKILL.md');
    mockSafeFs({
      dirs: [
        WORKTREE,
        path.join(WORKTREE, '.claude'),
        path.join(WORKTREE, '.claude', 'skills'),
        path.join(WORKTREE, '.claude', 'skills', 'my-skill'),
      ],
      files: { [skillFile]: '# My Skill' },
    });
    const result = await readSkillContent(WORKTREE, 'my-skill');
    expect(result).toBe('# My Skill');
    expect(fsp.open).toHaveBeenCalledWith(path.resolve(skillFile), expect.any(Number));
  });

  it('returns empty string when file does not exist', async () => {
    mockSafeFs({
      dirs: [WORKTREE, path.join(WORKTREE, '.claude'), path.join(WORKTREE, '.claude', 'skills')],
    });
    expect(await readSkillContent(WORKTREE, 'missing')).toBe('');
  });
});

describe('writeSkillContent', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('creates directory and writes SKILL.md', async () => {
    const { written } = mockSafeFs({ dirs: [WORKTREE] });
    await writeSkillContent(WORKTREE, 'new-skill', '# Content');
    expect(fsp.mkdir).toHaveBeenCalledWith(path.resolve(WORKTREE, '.claude', 'skills', 'new-skill'));
    expect(written.get(path.resolve(WORKTREE, '.claude', 'skills', 'new-skill', 'SKILL.md'))).toBe('# Content');
  });
});

describe('deleteSkill', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('removes the skill directory recursively', async () => {
    mockSafeFs({
      dirs: [
        WORKTREE,
        path.join(WORKTREE, '.claude'),
        path.join(WORKTREE, '.claude', 'skills'),
        path.join(WORKTREE, '.claude', 'skills', 'old-skill'),
      ],
    });
    await deleteSkill(WORKTREE, 'old-skill');
    expect(fsp.rm).toHaveBeenCalledWith(
      path.resolve(WORKTREE, '.claude', 'skills', 'old-skill'),
      { recursive: true, force: true },
    );
  });
});

// --- Agent template content CRUD ---

// --- MCP raw JSON ---

describe('readMcpRawJson', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('reads .mcp.json content', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('{"mcpServers": {"test": {}}}');
    expect(await readMcpRawJson(WORKTREE)).toBe('{"mcpServers": {"test": {}}}');
  });

  it('logs a warning without failing when a shadowing .mcp.json exists for GHCP', async () => {
    vi.mocked(pathExists).mockResolvedValue(true);
    vi.mocked(fsp.readFile).mockResolvedValue('{"mcpServers": {"test": {"command": "npx"}}}');

    const conv: SettingsConventions = {
      configDir: '.github',
      skillsDir: 'skills',
      agentTemplatesDir: 'agents',
      mcpConfigFile: '.github/mcp.json',
      localSettingsFile: 'hooks/hooks.json',
    };

    const result = await readMcpRawJson(WORKTREE, conv);
    expect(result).toContain('"test"');
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings',
      'warn',
      expect.stringContaining('.mcp.json also exists'),
      expect.objectContaining({
        meta: expect.objectContaining({
          worktreePath: WORKTREE,
          mcpConfigFile: '.github/mcp.json',
        }),
      }),
    );
  });

  it('returns default JSON when file does not exist', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    const result = await readMcpRawJson(WORKTREE);
    expect(JSON.parse(result)).toEqual({ mcpServers: {} });
    expect(appLog).not.toHaveBeenCalled();
  });
});

describe('writeMcpRawJson', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('writes valid JSON to .mcp.json', async () => {
    const content = '{"mcpServers": {"test": {"command": "npx"}}}';
    const result = await writeMcpRawJson(WORKTREE, content);
    expect(result.ok).toBe(true);
    expect(fsp.writeFile).toHaveBeenCalledWith(
      path.join(WORKTREE, '.mcp.json'),
      content,
      'utf-8',
    );
  });

  it('rejects invalid JSON without writing', async () => {
    const result = await writeMcpRawJson(WORKTREE, '{invalid');
    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
    expect(fsp.writeFile).not.toHaveBeenCalled();
  });
});

// --- Project agent defaults ---

const PROJECT = '/test/project';

describe('readProjectAgentDefaults', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('reads agentDefaults from settings.json', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      agentDefaults: {
        instructions: '# Hello',
        freeAgentMode: true,
      },
    }));

    const result = await readProjectAgentDefaults(PROJECT);
    expect(result.instructions).toBe('# Hello');
    expect(result.freeAgentMode).toBe(true);
  });

  it('returns empty object when no defaults set', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
    }));

    expect(await readProjectAgentDefaults(PROJECT)).toEqual({});
  });

  it('returns empty object when settings file missing', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    expect(await readProjectAgentDefaults(PROJECT)).toEqual({});
    expect(appLog).not.toHaveBeenCalled();
  });
});

describe('writeProjectAgentDefaults', () => {
  it.each([false, true])('marks a defaults write pending before its first read and clears it on completion/failure (%s)', async (fail) => {
    let finish!: (value: string) => void;
    vi.mocked(fsp.readFile).mockImplementationOnce(() => new Promise<string>((r) => { finish = r; }));
    vi.mocked(fsp.writeFile).mockImplementation(async () => { if (fail) throw new Error('synthetic write failure'); });
    const before = projectSettingsMutationState(PROJECT);
    const saving = writeProjectAgentDefaults(PROJECT, { commandPrefix: 'export SYNTHETIC=1' });
    const settled = saving.then(() => 'saved', () => 'failed');
    expect(projectSettingsMutationState(PROJECT).pending).toBe(true);
    expect(projectSettingsMutationState(PROJECT + '/.').pending).toBe(true);
    expect(projectSettingsMutationState(PROJECT).generation).toBeGreaterThan(before.generation);
    finish('{}');
    expect(await settled).toBe(fail ? 'failed' : 'saved');
    expect(projectSettingsMutationState(PROJECT).pending).toBe(false);
  });

  it('tells helper routing when a project\'s Auto changes, and not for a legacy persona default (#2671, #2901)', async () => {
    const listener = vi.fn();
    setRoutingPolicyListener(listener);
    try {
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ agentDefaults: { persona: 'qa' } }));
      await writeProjectAgentDefaults(PROJECT, { persona: 'qa', helperAuto: 'off' });
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({ agentDefaults: { persona: 'qa', helperAuto: 'off' } }));
      await writeProjectAgentDefaults(PROJECT, { persona: 'qa', helperAuto: 'off', buildCommand: 'make' });
      expect(listener).not.toHaveBeenCalled();
      await writeProjectAgentDefaults(PROJECT, { persona: 'other', helperAuto: 'off' });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      setRoutingPolicyListener(null);
    }
  });

  beforeEach(() => { vi.clearAllMocks(); });

  it('writes agentDefaults to settings.json', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
    }));
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await writeProjectAgentDefaults(PROJECT, {
      instructions: '# Template',
      permissions: { allow: ['Read'] },
    });

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.agentDefaults.instructions).toBe('# Template');
    expect(written.agentDefaults.permissions.allow).toEqual(['Read']);
  });
});

describe('applyAgentDefaults', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('writes instructions to CLAUDE.md', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      agentDefaults: { instructions: '# Agent Template' },
    }));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await applyAgentDefaults(WORKTREE, PROJECT);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const claudeMdCall = writeCalls.find((c) => String(c[0]).endsWith('CLAUDE.md'));
    expect(claudeMdCall).toBeDefined();
    expect(claudeMdCall![1]).toBe('# Agent Template');
  });

  it('writes permissions to settings.local.json', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (String(p).includes('settings.json') && !String(p).includes('settings.local')) {
        return Promise.resolve(JSON.stringify({
          defaults: {},
          quickOverrides: {},
          agentDefaults: { permissions: { allow: ['Read'], deny: ['WebFetch'] } },
        }));
      }
      return Promise.resolve('{}');
    });
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await applyAgentDefaults(WORKTREE, PROJECT);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const permCall = writeCalls.find((c) => String(c[0]).includes('settings.local.json'));
    expect(permCall).toBeDefined();
    const written = JSON.parse(permCall![1] as string);
    expect(written.permissions.allow).toEqual(['Read']);
    expect(written.permissions.deny).toEqual(['WebFetch']);
  });

  it('fills the new agent\'s @@ wildcards in instructions, permission rules and MCP JSON (#2439)', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      if (String(p).includes('settings.json') && !String(p).includes('settings.local')) {
        return JSON.stringify({
          defaults: {},
          quickOverrides: {},
          agentDefaults: {
            instructions: 'You are @@AgentName on @@StandbyBranch, in @@Path. @@Mission stays.',
            permissions: { allow: ['Read(@@Path**)', 'Bash(git checkout @@StandbyBranch)'], deny: ['Read(../**)'] },
            mcpJson: '{"mcpServers":{"x":{"command":"run","args":["@@AgentName"]}}}',
          },
        });
      }
      return '{}';
    });
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);

    await applyAgentDefaults(WORKTREE, PROJECT, undefined, undefined, { agentName: 'bold-falcon', standbyBranch: 'bold-falcon/standby', agentPath: '.clubhouse/agents/bold-falcon/' });

    const written = (end: string) => String(vi.mocked(fsp.writeFile).mock.calls.find((c) => String(c[0]).endsWith(end))![1]);
    expect(written('CLAUDE.md')).toBe('You are bold-falcon on bold-falcon/standby, in .clubhouse/agents/bold-falcon/. @@Mission stays.');
    expect(JSON.parse(written('settings.local.json')).permissions).toEqual({
      allow: ['Read(.clubhouse/agents/bold-falcon/**)', 'Bash(git checkout bold-falcon/standby)'],
      deny: ['Read(../**)'],
    });
    expect(written('.mcp.json')).toContain('"bold-falcon"');
  });

  it('escapes filled values inside MCP JSON, so a quote in a name or command keeps it valid (#2439)', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async () => JSON.stringify({
      defaults: {}, quickOverrides: {},
      agentDefaults: { mcpJson: '{"mcpServers":{"x":{"command":"@@BuildCommand","args":["@@AgentName"]}}}' },
    }));
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    await applyAgentDefaults(WORKTREE, PROJECT, undefined, undefined, { agentName: 'say "hi"', standbyBranch: 'b', agentPath: 'p/', buildCommand: '"C:\\tools\\build.cmd"' });
    const json = String(vi.mocked(fsp.writeFile).mock.calls.find((c) => String(c[0]).endsWith('.mcp.json'))![1]);
    expect(JSON.parse(json).mcpServers.x).toEqual({ command: '"C:\\tools\\build.cmd"', args: ['say "hi"'] });
  });

  it('writes mcp.json when default is set', async () => {
    const mcpContent = '{"mcpServers": {"test": {"command": "npx"}}}';
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      agentDefaults: { mcpJson: mcpContent },
    }));
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await applyAgentDefaults(WORKTREE, PROJECT);

    const writeCalls = vi.mocked(fsp.writeFile).mock.calls;
    const mcpCall = writeCalls.find((c) => String(c[0]).endsWith('.mcp.json'));
    expect(mcpCall).toBeDefined();
    expect(mcpCall![1]).toBe(mcpContent);
  });

  it('does nothing when no defaults are set', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());

    await applyAgentDefaults(WORKTREE, PROJECT);

    // Only the readFile call, no writes
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(appLog).not.toHaveBeenCalled();
  });
});

// =============================================================================
// Architectural guard: all settings functions must respect orchestrator conventions
// =============================================================================
// These tests use non-default conventions (mimicking a non-Claude-Code orchestrator)
// to ensure no function is hardcoded to Claude Code-specific paths.
// If a test fails here, it means a function ignores the conv parameter.

const COPILOT_CONVENTIONS: SettingsConventions = {
  configDir: '.github',
  skillsDir: 'skills',
  agentTemplatesDir: 'agents',
  mcpConfigFile: '.github/mcp.json',
  localSettingsFile: 'hooks/hooks.json',
  permissionRules: false,
};

describe('orchestrator convention routing', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('listSkills uses convention configDir/skillsDir', async () => {
    mockSafeFs({
      dirs: [
        WORKTREE,
        path.join(WORKTREE, '.github'),
        path.join(WORKTREE, '.github', 'skills'),
        path.join(WORKTREE, '.github', 'skills', 'my-skill'),
      ],
    });
    vi.mocked(fsp.readdir).mockResolvedValue([
      { name: 'my-skill', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false },
    ] as never);

    const result = await listSkills(WORKTREE, COPILOT_CONVENTIONS);
    expect(fsp.readdir).toHaveBeenCalledWith(
      path.resolve(WORKTREE, '.github', 'skills'),
      { withFileTypes: true },
    );
    expect(result[0].path).toContain('.github');
  });

  it('readSkillContent uses convention paths', async () => {
    const skillFile = path.join(WORKTREE, '.github', 'skills', 'test-skill', 'SKILL.md');
    mockSafeFs({
      dirs: [
        WORKTREE,
        path.join(WORKTREE, '.github'),
        path.join(WORKTREE, '.github', 'skills'),
        path.join(WORKTREE, '.github', 'skills', 'test-skill'),
      ],
      files: { [skillFile]: '# Skill' },
    });
    expect(await readSkillContent(WORKTREE, 'test-skill', COPILOT_CONVENTIONS)).toBe('# Skill');
    expect(fsp.open).toHaveBeenCalledWith(path.resolve(skillFile), expect.any(Number));
  });

  it('writeSkillContent uses convention paths', async () => {
    const { written } = mockSafeFs({ dirs: [WORKTREE] });
    await writeSkillContent(WORKTREE, 'test-skill', '# Content', COPILOT_CONVENTIONS);
    expect(fsp.mkdir).toHaveBeenCalledWith(path.resolve(WORKTREE, '.github', 'skills', 'test-skill'));
    expect(written.get(path.resolve(WORKTREE, '.github', 'skills', 'test-skill', 'SKILL.md'))).toBe('# Content');
  });

  it('deleteSkill uses convention paths', async () => {
    mockSafeFs({
      dirs: [
        WORKTREE,
        path.join(WORKTREE, '.github'),
        path.join(WORKTREE, '.github', 'skills'),
        path.join(WORKTREE, '.github', 'skills', 'test-skill'),
      ],
    });
    await deleteSkill(WORKTREE, 'test-skill', COPILOT_CONVENTIONS);
    expect(fsp.rm).toHaveBeenCalledWith(
      path.resolve(WORKTREE, '.github', 'skills', 'test-skill'),
      { recursive: true, force: true },
    );
  });

  it('readMcpRawJson uses convention mcpConfigFile', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('{"mcpServers": {}}');
    await readMcpRawJson(WORKTREE, COPILOT_CONVENTIONS);
    expect(fsp.readFile).toHaveBeenCalledWith(
      path.join(WORKTREE, '.github', 'mcp.json'),
      'utf-8',
    );
  });

  it('writeMcpRawJson uses convention mcpConfigFile', async () => {
    const content = '{"mcpServers": {}}';
    await writeMcpRawJson(WORKTREE, content, COPILOT_CONVENTIONS);
    expect(fsp.writeFile).toHaveBeenCalledWith(
      path.join(WORKTREE, '.github', 'mcp.json'),
      content,
      'utf-8',
    );
  });

  it('readMcpConfig uses convention mcpConfigFile for project servers', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('{"mcpServers": {"test": {"command": "npx"}}}');
    await readMcpConfig(WORKTREE, COPILOT_CONVENTIONS);
    // First readFile call should use convention path
    expect(vi.mocked(fsp.readFile).mock.calls[0][0]).toBe(
      path.join(WORKTREE, '.github', 'mcp.json'),
    );
  });

  it('does not read Copilot hook documents as permission settings', async () => {
    expect(await readPermissions(WORKTREE, COPILOT_CONVENTIONS)).toEqual({});
    expect(fsp.readFile).not.toHaveBeenCalled();
  });

  it('rejects unsupported Copilot permission rules without writing a hook file', async () => {
    await expect(writePermissions(WORKTREE, { allow: ['Read'] }, COPILOT_CONVENTIONS))
      .rejects.toThrow('No permission rules were applied');
    expect(fsp.writeFile).not.toHaveBeenCalled();
    await writePermissions(WORKTREE, {}, COPILOT_CONVENTIONS);
    expect(fsp.writeFile).not.toHaveBeenCalled();
  });

  it('reports unsupported project default rules instead of creating a hook document', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {}, quickOverrides: {}, agentDefaults: { permissions: { deny: ['WebFetch'] } },
    }));
    await expect(applyAgentDefaults(WORKTREE, PROJECT, undefined, COPILOT_CONVENTIONS))
      .rejects.toThrow('No permission rules were applied');
    expect(fsp.writeFile).not.toHaveBeenCalled();
  });

});

// =============================================================================
// TOML settings format guard: non-JSON settings files must not be written as JSON
// =============================================================================

const CODEX_CONVENTIONS: SettingsConventions = {
  configDir: '.codex',
  skillsDir: 'skills',
  agentTemplatesDir: 'agents',
  mcpConfigFile: '.codex/config.toml',
  localSettingsFile: 'config.toml',
  settingsFormat: 'toml',
};

describe('TOML settingsFormat guard', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('readPermissions returns empty for TOML conventions without reading file', async () => {
    const result = await readPermissions(WORKTREE, CODEX_CONVENTIONS);
    expect(result).toEqual({});
    expect(fsp.readFile).not.toHaveBeenCalled();
  });

  it('writePermissions is a no-op for TOML conventions', async () => {
    await writePermissions(WORKTREE, { allow: ['Read', 'Write'], deny: ['WebFetch'] }, CODEX_CONVENTIONS);
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled();
  });

  it('readMcpRawJson explicitly rejects unsupported TOML without reading or changing it', async () => {
    await expect(readMcpRawJson(WORKTREE, CODEX_CONVENTIONS)).rejects.toThrow('non-JSON');
    expect(fsp.readFile).not.toHaveBeenCalled();
  });

  it('writeMcpRawJson returns error for TOML conventions without writing file', async () => {
    const result = await writeMcpRawJson(WORKTREE, '{"mcpServers": {}}', CODEX_CONVENTIONS);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not supported/i);
    expect(fsp.writeFile).not.toHaveBeenCalled();
  });

  it('applyAgentDefaults skips permissions but writes TOML MCP for TOML conventions', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
      const s = String(p);
      if (s.includes('settings.json') && !s.includes('config.toml')) {
        return Promise.resolve(JSON.stringify({
          defaults: {},
          quickOverrides: {},
          agentDefaults: {
            instructions: '# Codex Agent',
            mcpJson: '{"mcpServers": {"test": {"command": "node"}}}',
            permissions: { allow: ['shell(git:*)'] },
          },
        }));
      }
      return Promise.reject(makeEnoent());
    });

    const writeInstructions = vi.fn();
    await applyAgentDefaults(WORKTREE, PROJECT, writeInstructions, CODEX_CONVENTIONS);

    // Instructions should still be written via the custom writer
    expect(writeInstructions).toHaveBeenCalledWith(WORKTREE, '# Codex Agent');

    // MCP config should be written as TOML (permissions still skipped)
    const writes = vi.mocked(fsp.writeFile).mock.calls;
    const tomlWrites = writes.filter(c => String(c[0]).includes('config.toml'));
    expect(tomlWrites.length).toBeGreaterThan(0);
    const content = String(tomlWrites[0][1]);
    expect(content).toContain('[mcp_servers.test]');
    // No permissions file should be written
    const permWrites = writes.filter(c => String(c[0]).includes('settings.local.json'));
    expect(permWrites).toHaveLength(0);
  });
});

// =============================================================================
// Error logging: catch blocks log warnings instead of silently swallowing
// =============================================================================

describe('error logging in catch blocks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('readClaudeMd logs warning on read failure', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));
    const result = await readClaudeMd(WORKTREE);
    expect(result).toBe('');
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings', 'warn',
      expect.stringContaining('Failed to read CLAUDE.md'),
      expect.objectContaining({ meta: { error: 'ENOENT' } }),
    );
  });

  it('readProjectAgentDefaults does not log warning on ENOENT', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    await readProjectAgentDefaults(PROJECT);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('readProjectAgentDefaults logs warning on non-ENOENT failure', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(new Error('EACCES'));
    await readProjectAgentDefaults(PROJECT);
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings', 'warn',
      expect.stringContaining('Failed to read project settings'),
      expect.objectContaining({ meta: { error: 'EACCES' } }),
    );
  });

  it('readProjectAgentDefaults recovers from a backup when settings JSON is corrupt', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (filePath: any) => {
      if (String(filePath).endsWith('settings.json.bak')) {
        return JSON.stringify({
          defaults: {},
          quickOverrides: {},
          agentDefaults: { instructions: 'Recovered settings' },
        });
      }
      return '{invalid json';
    });

    const result = await readProjectAgentDefaults(PROJECT);

    expect(result).toEqual({ instructions: 'Recovered settings' });
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings',
      'warn',
      expect.stringContaining('attempting recovery from backup'),
      expect.objectContaining({ meta: { error: expect.any(String) } }),
    );
  });

  it('readMcpConfig does not log warning on ENOENT', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    const result = await readMcpConfig(WORKTREE);
    expect(result).toEqual([]);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('readMcpConfig rejects corrupt local JSON rather than showing no servers', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('not valid json');
    await expect(readMcpConfig(WORKTREE)).rejects.toThrow('Invalid MCP JSON');
  });
  it('strict display reads reject corrupt global MCP configuration instead of reporting zero configured', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (file) => String(file).endsWith('.claude.json') ? '{broken' : '{"mcpServers":{}}');
    await expect(readMcpConfig(WORKTREE, undefined, { strict: true })).rejects.toThrow('unreadable');
    expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled();
  });
  it('strict wrapper/default MCP reads refuse recovery copies and never return false empty defaults', async () => {
    vi.mocked(fsp.readFile).mockImplementation(async (file) => String(file).endsWith('.bak') ? JSON.stringify({ launchWrapper: { command: 'private-command' }, defaultMcps: ['Recovered'] }) : '{broken');
    await expect(readLaunchWrapper(PROJECT, { strict: true })).rejects.toThrow('unreadable');
    await expect(readDefaultMcps(PROJECT, { strict: true })).rejects.toThrow('unreadable');
    expect(vi.mocked(fsp.readFile).mock.calls.some(([file]) => String(file).endsWith('.bak'))).toBe(false);
    expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled();
  });
  it.each([[], { launchWrapper: {}, defaultMcps: 'abc' }, { defaultMcps: [123] }, { agentDefaults: [] }, { agentDefaults: { commandPrefix: 42 } }])('strict display readers reject malformed valid JSON %#', async (value) => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(value));
    await expect(readLaunchWrapper(PROJECT, { strict: true })).rejects.toThrow('unreadable');
    await expect(readDefaultMcps(PROJECT, { strict: true })).rejects.toThrow('unreadable');
    await expect(readProjectAgentDefaults(PROJECT, { strict: true })).rejects.toThrow('unreadable');
  });
  it('strict defaults/wrapper distinguish verified empty and missing from recovery-only data', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('{}');
    expect(await readLaunchWrapper(PROJECT, { strict: true })).toBeUndefined();
    expect(await readDefaultMcps(PROJECT, { strict: true })).toEqual([]);
    expect(await readProjectAgentDefaults(PROJECT, { strict: true })).toEqual({});
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    vi.mocked(fsp.stat).mockRejectedValue(makeEnoent());
    expect(await readLaunchWrapper(PROJECT, { strict: true })).toBeUndefined();
    expect(await readDefaultMcps(PROJECT, { strict: true })).toEqual([]);
    expect(await readProjectAgentDefaults(PROJECT, { strict: true })).toEqual({});
    vi.mocked(fsp.stat).mockResolvedValue({} as never);
    await expect(readProjectAgentDefaults(PROJECT, { strict: true })).rejects.toThrow('recovery');
  });

  it('listSkills logs warning on directory read failure without raw path', async () => {
    mockSafeFs({
      dirs: [WORKTREE, path.join(WORKTREE, '.claude'), path.join(WORKTREE, '.claude', 'skills')],
    });
    const err = Object.assign(new Error(`EACCES: permission denied, scandir '${WORKTREE}'`), { code: 'EACCES' });
    vi.mocked(fsp.readdir).mockRejectedValue(err);
    const result = await listSkills(WORKTREE);
    expect(result).toEqual([]);
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings', 'warn',
      'Failed to list skills',
      expect.objectContaining({ meta: { code: 'EACCES' } }),
    );
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(WORKTREE);
  });

  it('readPermissions does not log warning on ENOENT', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    const result = await readPermissions(WORKTREE);
    expect(result).toEqual({});
    expect(appLog).not.toHaveBeenCalled();
  });

  it('readPermissions explicitly rejects parse failure instead of returning empty rules', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('corrupt json');
    await expect(readPermissions(WORKTREE)).rejects.toThrow('Permission rules are unavailable');
    expect(appLog).not.toHaveBeenCalled();
  });

  it('readSkillContent logs warning on read failure without raw path', async () => {
    const skillFile = path.join(WORKTREE, '.claude', 'skills', 'test-skill', 'SKILL.md');
    mockSafeFs({
      dirs: [
        WORKTREE,
        path.join(WORKTREE, '.claude'),
        path.join(WORKTREE, '.claude', 'skills'),
        path.join(WORKTREE, '.claude', 'skills', 'test-skill'),
      ],
      files: { [skillFile]: '# Secret' },
    });
    const err = Object.assign(new Error(`EACCES: permission denied, open '${skillFile}'`), { code: 'EACCES' });
    vi.mocked(fsp.open).mockRejectedValue(err);
    const result = await readSkillContent(WORKTREE, 'test-skill');
    expect(result).toBe('');
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings', 'warn',
      'Failed to read skill content',
      expect.objectContaining({ meta: { code: 'EACCES' } }),
    );
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(WORKTREE);
  });

  it('readMcpRawJson rejects an unreadable file instead of fabricating an empty config', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(new Error('EACCES'));
    await expect(readMcpRawJson(WORKTREE)).rejects.toThrow('Could not read local MCP');
  });

  it('readMcpRawJson does not log warning on ENOENT', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    await readMcpRawJson(WORKTREE);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('applyAgentDefaults logs warning on invalid MCP JSON', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      agentDefaults: { mcpJson: 'not valid json' },
    }));

    await applyAgentDefaults(WORKTREE, PROJECT);

    expect(appLog).toHaveBeenCalledWith(
      'core:agent-settings', 'warn',
      expect.stringContaining('Skipped invalid MCP config'),
      expect.objectContaining({ meta: expect.objectContaining({ error: expect.any(String) }) }),
    );
  });

  it('writePermissions does not log warning when existing file is ENOENT', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    await writePermissions(WORKTREE, { allow: ['Read'] });
    expect(appLog).not.toHaveBeenCalled();
    expect(fsp.writeFile).toHaveBeenCalled();
  });

  it('writePermissions preserves corrupt existing settings and refuses a destructive fresh merge', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue('not json');
    await expect(writePermissions(WORKTREE, { allow: ['Read'] })).rejects.toThrow('Permission rules are unavailable');
    expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled();
    expect(appLog).not.toHaveBeenCalled();
  });
});

describe('readWrapperCatalogSnapshot', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns undefined when no snapshot in settings', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
    }));

    const result = await readWrapperCatalogSnapshot(PROJECT);
    expect(result).toBeUndefined();
  });

  it('returns undefined when settings file missing', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    expect(await readWrapperCatalogSnapshot(PROJECT)).toBeUndefined();
  });

  it('reads wrapperCatalogSnapshot from settings.json', async () => {
    const snapshot: WrapperCatalogSnapshot = {
      lastSeenCatalog: [{ id: 'mcp-a', name: 'MCP A', description: 'Test server A' }],
      lastSeenAt: '2026-05-07T00:00:00.000Z',
    };
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      wrapperCatalogSnapshot: snapshot,
    }));

    const result = await readWrapperCatalogSnapshot(PROJECT);
    expect(result).toEqual(snapshot);
  });
});

describe('writeWrapperCatalogSnapshot', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('writes wrapperCatalogSnapshot to settings.json', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
    }));
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    const snapshot: WrapperCatalogSnapshot = {
      lastSeenCatalog: [{ id: 'mcp-b', name: 'MCP B', description: 'Test server B' }],
      lastSeenAt: '2026-05-07T01:02:03.000Z',
    };

    await writeWrapperCatalogSnapshot(PROJECT, snapshot);

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.wrapperCatalogSnapshot).toEqual(snapshot);
  });

  it('removes wrapperCatalogSnapshot when undefined is passed', async () => {
    const existing: WrapperCatalogSnapshot = {
      lastSeenCatalog: [{ id: 'mcp-a', name: 'MCP A', description: 'Test server A' }],
      lastSeenAt: '2026-05-07T00:00:00.000Z',
    };
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      wrapperCatalogSnapshot: existing,
    }));
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);

    await writeWrapperCatalogSnapshot(PROJECT, undefined);

    const written = JSON.parse(vi.mocked(fsp.writeFile).mock.calls[0][1] as string);
    expect(written.wrapperCatalogSnapshot).toBeUndefined();
  });
});

describe('readMcpConfigs', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns empty object when no configs exist', async () => {
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
    }));

    const result = await readMcpConfigs(PROJECT);
    expect(result).toEqual({});
  });

  it('returns empty object when settings file missing', async () => {
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    expect(await readMcpConfigs(PROJECT)).toEqual({});
  });

  it('reads mcpConfigs from settings.json', async () => {
    const configs = {
      'mcp-x': { '--endpoint': 'https://example.com' },
      'mcp-y': { '--database': 'test-db' },
    };
    vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
      defaults: {},
      quickOverrides: {},
      mcpConfigs: configs,
    }));

    const result = await readMcpConfigs(PROJECT);
    expect(result).toEqual(configs);
  });
});


describe('passive native Codex MCP read', () => {
  it('reads the fixed local TOML path without an editor or write operation', async () => {
    vi.clearAllMocks(); const raw = '# native comment\n[mcp_servers.example]\ncommand="node"\n';
    vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from(raw) as never);
    expect(await readCodexMcpConfig(WORKTREE)).toMatchObject({ format: 'toml', raw, validation: { ok: true, servers: { example: { command: 'node' } } } });
    expect(fsp.readFile).toHaveBeenCalledExactlyOnceWith(path.join(WORKTREE, '.codex', 'config.toml'));
    expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled();
  });
  it('retains malformed original text with a bounded validation code', async () => {
    vi.clearAllMocks(); vi.mocked(fsp.readFile).mockResolvedValueOnce(Buffer.from('secret="PRIVATE_INVALID') as never);
    expect(await readCodexMcpConfig(WORKTREE)).toEqual({ format: 'toml', raw: 'secret="PRIVATE_INVALID', validation: { ok: false, code: 'invalid_toml' } });
    expect(fsp.writeFile).not.toHaveBeenCalled(); expect(appLog).not.toHaveBeenCalled();
  });
});

describe('project settings last-good backups (#5485)', () => {
  const primary = path.join(PROJECT, '.clubhouse', 'settings.json');
  const backup = `${primary}.bak`;
  const lastGood = '{ "agentDefaults": { "instructions": "last good" } }\n';
  const defaultReplaceFile = vi.mocked(replaceFile).getMockImplementation()!;
  let files: Map<string, string>;
  let modes: Map<string, number>;
  let events: string[];
  let primaryReadError: NodeJS.ErrnoException | undefined;
  let failedDestination: string | undefined;
  let afterBackup: (() => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    files = new Map();
    modes = new Map();
    events = [];
    primaryReadError = undefined;
    failedDestination = undefined;
    afterBackup = undefined;
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.readFile).mockImplementation(async (file) => {
      const target = String(file);
      if (target === primary && primaryReadError) throw primaryReadError;
      const raw = files.get(target);
      if (raw === undefined) throw makeEnoent(target);
      return raw;
    });
    vi.mocked(fsp.stat).mockImplementation(async (file) => {
      if (!files.has(String(file))) throw makeEnoent(String(file));
      return { mode: modes.get(String(file)) ?? 0o644 } as never;
    });
    vi.mocked(ensureLocalExcludesOnce).mockImplementation(async () => { events.push('exclude'); });
    vi.mocked(backupUnreadableFile).mockImplementation((file) => {
      events.push('unreadable');
      const raw = files.get(file);
      if (raw === undefined) return;
      let recovery = `${file}.unreadable`;
      for (let attempt = 1; files.has(recovery); attempt++) recovery = `${file}.unreadable.${attempt}`;
      files.set(recovery, raw);
    });
    // Exercise the real state-file helper with a deterministic atomic publication boundary.
    vi.mocked(replaceFile).mockImplementation(async (file, body, mode, precondition) => {
      if (precondition) { await precondition.prepare(); precondition.check(); }
      events.push(file);
      if (file === failedDestination) throw new Error('synthetic publication failure');
      files.set(file, body);
      if (mode !== undefined) modes.set(file, mode);
      if (file === backup) afterBackup?.();
    });
  });

  afterEach(() => {
    vi.mocked(replaceFile).mockImplementation(defaultReplaceFile);
    vi.mocked(backupUnreadableFile).mockReset();
    vi.mocked(ensureLocalExcludesOnce).mockReset();
  });

  it.each(['corrupt', 'io-failed'] as const)('recovers a %s primary read without changing either file; strict reads refuse fallback', async (failure) => {
    files.set(primary, '{broken');
    files.set(backup, lastGood);
    if (failure === 'io-failed') primaryReadError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const before = new Map(files);
    expect(await readProjectAgentDefaults(PROJECT)).toEqual({ instructions: 'last good' });
    expect(files).toEqual(before);
    vi.mocked(fsp.readFile).mockClear();
    await expect(readProjectAgentDefaults(PROJECT, { strict: true })).rejects.toThrow('Project settings are unreadable.');
    expect(fsp.readFile).toHaveBeenCalledExactlyOnceWith(primary, 'utf-8');
    expect(replaceFile).not.toHaveBeenCalled();
    expect(backupUnreadableFile).not.toHaveBeenCalled();
    expect(ensureLocalExcludesOnce).not.toHaveBeenCalled();
    expect(files).toEqual(before);
  });

  it('refuses strict missing-primary recovery even when the backup is corrupt, without reading its bytes', async () => {
    files.set(backup, '{broken backup');
    expect(await readProjectAgentDefaults(PROJECT)).toEqual({});
    await expect(readProjectAgentDefaults(PROJECT, { strict: true })).rejects.toThrow('Project settings need recovery before they can be displayed.');
    expect(vi.mocked(fsp.readFile).mock.calls.every(([file]) => String(file) === primary)).toBe(true);
    expect(files.get(backup)).toBe('{broken backup');
    expect(replaceFile).not.toHaveBeenCalled();
  });

  it('refuses strict non-ENOENT backup stat failures without reading the backup', async () => {
    vi.mocked(fsp.stat).mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(readProjectAgentDefaults(PROJECT, { strict: true })).rejects.toThrow('Project settings are unreadable.');
    expect(fsp.readFile).toHaveBeenCalledExactlyOnceWith(primary, 'utf-8');
    expect(replaceFile).not.toHaveBeenCalled();
  });

  it.each(['corrupt', 'io-failed'] as const)('keeps both damaged files on %s reads, then copies unreadable primary bytes before saving', async (failure) => {
    files.set(primary, '{broken primary');
    files.set(backup, '{broken backup');
    if (failure === 'io-failed') {
      vi.mocked(fsp.readFile).mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    }
    const before = new Map(files);
    expect(await readProjectAgentDefaults(PROJECT)).toEqual({});
    expect(files).toEqual(before);
    expect(replaceFile).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:agent-settings', 'error', expect.stringContaining('Failed to parse project settings backup'), expect.any(Object));
    await writeProjectAgentDefaults(PROJECT, { instructions: 'new' });
    expect(files.get(`${primary}.unreadable`)).toBe('{broken primary');
    expect(files.get(backup)).toBe('{broken backup');
    expect(JSON.parse(files.get(primary)!)).toMatchObject({ agentDefaults: { instructions: 'new' } });
    expect(events).toEqual(['exclude', 'unreadable', primary]);
  });

  it.each(['{broken primary', 'null', '[]'])('preserves a good backup and copies invalid primary bytes %s on an update', async (raw) => {
    files.set(primary, raw);
    files.set(backup, lastGood);
    await writeProjectAgentDefaults(PROJECT, { instructions: 'new' });
    expect(files.get(backup)).toBe(lastGood);
    expect(files.get(`${primary}.unreadable`)).toBe(raw);
    expect(backupUnreadableFile).toHaveBeenCalledExactlyOnceWith(primary);
    expect(events).toEqual(['exclude', 'unreadable', primary]);
  });

  it('reads and creates missing settings, then publishes the first last-good backup before the next primary update', async () => {
    expect(await readProjectAgentDefaults(PROJECT)).toEqual({});
    await writeProjectAgentDefaults(PROJECT, { instructions: 'first' });
    expect(files.has(backup)).toBe(false);
    expect(events).toEqual([primary]);
    const first = files.get(primary)!;
    events.length = 0;
    expect(await readProjectAgentDefaults(PROJECT)).toEqual({ instructions: 'first' });
    await writeProjectAgentDefaults(PROJECT, { instructions: 'second' });
    expect(files.get(backup)).toBe(first);
    expect(JSON.parse(files.get(primary)!)).toMatchObject({ agentDefaults: { instructions: 'second' } });
    expect(events).toEqual(['exclude', backup, primary]);
    expect(backupUnreadableFile).not.toHaveBeenCalled();
    expect(fsp.copyFile).not.toHaveBeenCalled();
  });

  it('preserves an existing backup when creating a missing primary', async () => {
    files.set(backup, lastGood);
    await writeProjectAgentDefaults(PROJECT, { instructions: 'new' });
    expect(files.get(backup)).toBe(lastGood);
    expect(JSON.parse(files.get(primary)!)).toMatchObject({ agentDefaults: { instructions: 'new' } });
    expect(events).toEqual([primary]);
    expect(ensureLocalExcludesOnce).not.toHaveBeenCalled();
    expect(backupUnreadableFile).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps a private primary backup private when a broader backup already exists: %s', async (existingBackup) => {
    files.set(primary, lastGood);
    modes.set(primary, 0o600);
    if (existingBackup) {
      files.set(backup, 'older backup');
      modes.set(backup, 0o644);
    }
    await writeProjectAgentDefaults(PROJECT, { instructions: 'new' });
    expect(files.get(backup)).toBe(lastGood);
    expect(modes.get(backup)).toBe(0o600);
    expect(vi.mocked(replaceFile).mock.calls.find(([file]) => file === backup)?.[2]).toBe(0o600);
    expect(fsp.stat).toHaveBeenCalledExactlyOnceWith(primary);
    expect(events).toEqual(['exclude', backup, primary]);
  });

  it.each(['empty', 'undefined', 'failed'] as const)('defaults to a private backup when the source stat is %s', async (result) => {
    files.set(primary, lastGood);
    if (result === 'failed') vi.mocked(fsp.stat).mockRejectedValue(new Error('stat failed'));
    else vi.mocked(fsp.stat).mockResolvedValue((result === 'empty' ? {} : undefined) as never);
    await writeProjectAgentDefaults(PROJECT, { instructions: 'new' });
    expect(files.get(backup)).toBe(lastGood);
    expect(modes.get(backup)).toBe(0o600);
    expect(vi.mocked(replaceFile).mock.calls.find(([file]) => file === backup)?.[2]).toBe(0o600);
  });

  it('aborts publication when preserving unreadable primary bytes fails', async () => {
    files.set(primary, '{broken primary');
    files.set(backup, lastGood);
    vi.mocked(backupUnreadableFile).mockImplementation(() => { throw new Error('recovery copy failed'); });
    const before = new Map(files);
    await expect(writeProjectAgentDefaults(PROJECT, { instructions: 'new' })).rejects.toThrow('recovery copy failed');
    expect(files).toEqual(before);
    expect(events).toEqual(['exclude']);
    expect(replaceFile).not.toHaveBeenCalled();
  });

  it.each(['primary', 'backup'] as const)('preserves last-good data when %s publication fails', async (failure) => {
    files.set(primary, lastGood);
    files.set(backup, 'older backup');
    failedDestination = failure === 'primary' ? primary : backup;
    await expect(writeProjectAgentDefaults(PROJECT, { instructions: 'new' })).rejects.toThrow('synthetic publication failure');
    expect(files.get(primary)).toBe(lastGood);
    expect(files.get(backup)).toBe(failure === 'primary' ? lastGood : 'older backup');
    expect(events).toEqual(failure === 'primary' ? ['exclude', backup, primary] : ['exclude', backup]);
    expect(backupUnreadableFile).not.toHaveBeenCalled();
  });

  it.each(['before-backup', 'after-backup'] as const)('fences both publications when the commit precondition expires %s', async (phase) => {
    files.set(primary, lastGood);
    files.set(backup, 'older backup');
    let revoked = false;
    if (phase === 'before-backup') {
      vi.mocked(ensureLocalExcludesOnce).mockImplementation(async () => { revoked = true; });
    } else afterBackup = () => { revoked = true; };
    const precondition = () => { if (revoked) throw new Error('stale settings write'); };
    await expect(writeDefaultMcps(PROJECT, ['new'], precondition)).rejects.toThrow('stale settings write');
    expect(files.get(primary)).toBe(lastGood);
    expect(files.get(backup)).toBe(phase === 'after-backup' ? lastGood : 'older backup');
    expect(events).toEqual(phase === 'after-backup' ? ['exclude', backup] : []);
  });
});
