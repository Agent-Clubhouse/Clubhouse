import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import * as gitRead from './annex-git-read';
import * as gitService from './git-service';

const SYNTHETIC_NONCE = 'synthetic-session-token-h4-9f8e7d6c';
const BRIDGE_SCRIPT = '/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js';

const BRIDGE_SERVER = {
  command: 'node',
  args: [BRIDGE_SCRIPT],
  env: {
    CLUBHOUSE_MCP_FALLBACK_PORT: '41234',
    CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_1_h4',
    CLUBHOUSE_HOOK_NONCE: SYNTHETIC_NONCE,
  },
};

const HOOK_ENTRY = {
  type: 'command',
  command: `cat | curl -s -X POST http://127.0.0.1:41234/hook/\${CLUBHOUSE_AGENT_ID} -H 'Content-Type: application/json' -H "X-Clubhouse-Nonce: ${SYNTHETIC_NONCE}" --data-binary @- || true`,
  async: true,
  timeout: 5,
};

const CODEX_BRIDGE_TOML = [
  '[mcp_servers.clubhouse]',
  'command = "node"',
  `args = ["${BRIDGE_SCRIPT}"]`,
  'env_vars = ["CLUBHOUSE_AGENT_ID", "CLUBHOUSE_MCP_PORT", "CLUBHOUSE_HOOK_NONCE"]',
  '',
  '[mcp_servers.clubhouse.env]',
  'CLUBHOUSE_MCP_FALLBACK_PORT = "41234"',
  'CLUBHOUSE_MCP_FALLBACK_AGENT_ID = "durable_1_h4"',
  `CLUBHOUSE_HOOK_NONCE = "${SYNTHETIC_NONCE}"`,
  '',
].join('\n');

const USER_SERVER = {
  command: 'npx',
  args: ['-y', '@example/user-mcp'],
};

const USER_CLUBHOUSE_NAMED_SERVER = {
  command: 'node',
  args: ['./scripts/my-own-clubhouse-server.js'],
};

let tmpRoot: string;
let repo: string;
let savedEnv: Record<string, string | undefined>;
const ISOLATION_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

async function writeRepoFile(rel: string, content: string | Buffer): Promise<void> {
  const full = join(repo, ...rel.split('/'));
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content);
}

function assertNoSessionMaterial(value: unknown): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  expect(serialized).not.toContain(SYNTHETIC_NONCE);
  expect(serialized).not.toContain('clubhouse-mcp-bridge.js');
}

beforeEach(async () => {
  savedEnv = {};
  for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
  tmpRoot = await realpath(await mkdtemp(join(tmpdir(), 'clubhouse-git-readers-sc-')));
  const emptyConfig = join(tmpRoot, 'empty.gitconfig');
  await writeFile(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = tmpRoot;

  repo = join(tmpRoot, 'repo');
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-b', 'main', '.');
  await writeRepoFile('README.md', 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'initial');
  git(repo, 'checkout', '-b', 'agent/work');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTestTempDir(tmpRoot);
});

describe('generic and Annex git readers filter Clubhouse-generated session config', () => {
  it('omits wholly app-generated session config from status, numstat, branch changes, diffs, and patches', async () => {
    const startSha = git(repo, 'rev-parse', 'HEAD');
    await writeRepoFile('src/app.ts', 'export const ok = true;\n');
    await writeRepoFile('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    await writeRepoFile('.claude/settings.local.json', JSON.stringify({ hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] } }, null, 2));
    await writeRepoFile('.codex/config.toml', CODEX_BRIDGE_TOML);
    await writeRepoFile('.agents/mcp_config.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));

    // Status readers (generic + Annex)
    const localInfo = await gitService.getGitInfo(repo);
    expect(localInfo.status.map((s) => s.path)).toEqual(['src/app.ts']);
    const annexInfo = await gitRead.readInfo(repo);
    expect(annexInfo.status).toBe(200);
    expect((annexInfo.body as { status: Array<{ path: string }> }).status.map((s) => s.path)).toEqual(['src/app.ts']);

    // Numstat readers (generic + Annex)
    const localNumstat = await gitService.getDiffNumstat(repo, startSha);
    expect(localNumstat.map((e) => e.path)).toEqual(['src/app.ts']);
    const annexNumstat = await gitRead.readNumstat(repo, startSha);
    expect(annexNumstat.status).toBe(200);
    expect((annexNumstat.body as { entries: Array<{ path: string }> }).entries.map((e) => e.path)).toEqual(['src/app.ts']);

    // Branch changes (generic + Annex) including uncommitted count
    const localBranch = await gitService.getBranchChanges(repo, 'main', true);
    expect(localBranch.files.map((f) => f.path)).toEqual(['src/app.ts']);
    expect(localBranch.uncommitted).toBe(1);
    const annexBranch = await gitRead.readBranchChanges(repo, 'main', true);
    expect(annexBranch.status).toBe(200);
    expect(annexBranch.body).toMatchObject({ uncommitted: 1, files: [expect.objectContaining({ path: 'src/app.ts' })] });

    // Direct diff & branch-file-patch readers for each config file
    for (const file of ['.mcp.json', '.claude/settings.local.json', '.codex/config.toml', '.agents/mcp_config.json']) {
      const localDiff = await gitService.getFileDiff(repo, file, false);
      expect(localDiff, file).toEqual({ original: '', modified: '' });
      assertNoSessionMaterial(localDiff);

      const annexDiff = await gitRead.readDiff(repo, file, false);
      expect(annexDiff, file).toEqual({ status: 200, body: { original: '', modified: '' } });
      assertNoSessionMaterial(annexDiff);

      const annexSince = await gitRead.readDiffSinceCommit(repo, file, false, startSha);
      expect(annexSince, file).toEqual({ status: 200, body: { original: '', modified: '', base: startSha } });
      assertNoSessionMaterial(annexSince);

      const localPatch = await gitService.getBranchFilePatch(repo, file, 'main');
      expect(localPatch, file).toEqual({});
      assertNoSessionMaterial(localPatch);

      const annexPatch = await gitRead.readBranchFilePatch(repo, file, 'main');
      expect(annexPatch, file).toEqual({ status: 200, body: {} });
      assertNoSessionMaterial(annexPatch);
    }
  });

  it('keeps user-authored entries while stripping Clubhouse entries across tracked, staged, and untracked files', async () => {
    const baseMcp = `${JSON.stringify({ mcpServers: { mine: USER_SERVER } }, null, 2)}\n`;
    const baseToml = 'model = "o3"\n';
    git(repo, 'checkout', 'main');
    await writeRepoFile('.mcp.json', baseMcp);
    await writeRepoFile('.codex/config.toml', baseToml);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'add user configs');
    const startSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-b', 'agent/mixed');

    // Tracked .mcp.json gets BOTH a user edit AND Clubhouse bridge entry (and is staged).
    const editedMcp = JSON.stringify({
      mcpServers: {
        mine: { ...USER_SERVER, args: ['-y', '@example/user-mcp', '--v2'] },
        clubhouse: BRIDGE_SERVER,
      },
    }, null, 2);
    await writeRepoFile('.mcp.json', editedMcp);
    git(repo, 'add', '.mcp.json');

    // Tracked .codex/config.toml gets ONLY Clubhouse bridge appended -> should appear clean!
    await writeRepoFile('.codex/config.toml', `${baseToml}\n${CODEX_BRIDGE_TOML}`);

    // Untracked mixed .claude/settings.local.json
    await writeRepoFile('.claude/settings.local.json', JSON.stringify({
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { Stop: [{ hooks: [HOOK_ENTRY, { type: 'command', command: 'echo user-hook' }] }] },
    }, null, 2));

    // Status omits .codex/config.toml (Clubhouse-only diff) and keeps .mcp.json + .claude/settings.local.json
    const info = await gitService.getGitInfo(repo);
    expect(info.status.map((s) => s.path).sort()).toEqual(['.claude/settings.local.json', '.mcp.json']);

    // Staged & unstaged file diffs strip Clubhouse entries and nonce
    for (const staged of [false, true]) {
      const localDiff = await gitService.getFileDiff(repo, '.mcp.json', staged);
      assertNoSessionMaterial(localDiff);
      expect(localDiff.original).toBe(baseMcp);
      expect(JSON.parse(localDiff.modified)).toEqual({
        mcpServers: { mine: { ...USER_SERVER, args: ['-y', '@example/user-mcp', '--v2'] } },
      });

      const annexDiff = await gitRead.readDiff(repo, '.mcp.json', staged);
      expect(annexDiff.status).toBe(200);
      assertNoSessionMaterial(annexDiff);
      expect(JSON.parse((annexDiff.body as { modified: string }).modified)).toEqual({
        mcpServers: { mine: { ...USER_SERVER, args: ['-y', '@example/user-mcp', '--v2'] } },
      });
    }

    // Tracked .codex/config.toml diff reconciles back to clean base
    const tomlDiff = await gitService.getFileDiff(repo, '.codex/config.toml', false);
    expect(tomlDiff).toEqual({ original: baseToml, modified: baseToml });
    assertNoSessionMaterial(tomlDiff);

    // Tracked branch-file-patch on .mcp.json shows ONLY the user edit, zero Clubhouse lines
    const localPatch = await gitService.getBranchFilePatch(repo, '.mcp.json', 'main');
    assertNoSessionMaterial(localPatch);
    expect(localPatch.patch).toContain('--v2');

    const annexPatch = await gitRead.readBranchFilePatch(repo, '.mcp.json', 'main');
    expect(annexPatch.status).toBe(200);
    assertNoSessionMaterial(annexPatch);
    expect((annexPatch.body as { patch?: string }).patch).toContain('--v2');

    // Tracked .codex/config.toml patch is empty (only Clubhouse lines changed)
    expect(await gitService.getBranchFilePatch(repo, '.codex/config.toml', 'main')).toEqual({ patch: '' });
    expect(await gitRead.readBranchFilePatch(repo, '.codex/config.toml', 'main')).toEqual({ status: 200, body: { patch: '' } });

    // Untracked mixed .claude/settings.local.json returns only user permissions & user hook
    const hooksPatch = await gitRead.readBranchFilePatch(repo, '.claude/settings.local.json', 'main');
    expect(hooksPatch.status).toBe(200);
    assertNoSessionMaterial(hooksPatch);
    expect(JSON.parse((hooksPatch.body as { newText: string }).newText)).toEqual({
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] },
    });

    // Numstat reflects only user changes and omits .codex/config.toml
    const numstat = await gitService.getDiffNumstat(repo, startSha);
    expect(numstat.map((e) => e.path).sort()).toEqual(['.claude/settings.local.json', '.mcp.json']);
  });

  it('filters historical commits in showCommit and getCommitFileDiff (generic and Annex)', async () => {
    // Commit 1: wholly Clubhouse-generated .mcp.json + user file
    await writeRepoFile('feature.txt', 'v1\n');
    await writeRepoFile('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'commit with clubhouse-only mcp');
    const c1 = git(repo, 'rev-parse', 'HEAD');

    // Commit 2: mixed user + Clubhouse .claude/settings.local.json
    await writeRepoFile('.claude/settings.local.json', JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] },
    }, null, 2));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'commit with mixed hooks');
    const c2 = git(repo, 'rev-parse', 'HEAD');

    // Commit 1: showCommit omits wholly-Clubhouse .mcp.json; commit diff returns empty
    const show1 = await gitService.showCommit(repo, c1);
    expect(show1.files.map((f) => f.path)).toEqual(['feature.txt']);
    const annexShow1 = await gitRead.readShowCommit(repo, c1);
    expect(annexShow1.status).toBe(200);
    expect((annexShow1.body as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['feature.txt']);

    const diff1 = await gitService.getCommitFileDiff(repo, c1, '.mcp.json');
    expect(diff1).toEqual({ original: '', modified: '' });
    assertNoSessionMaterial(diff1);
    const annexDiff1 = await gitRead.readCommitDiff(repo, c1, '.mcp.json');
    expect(annexDiff1).toEqual({ status: 200, body: { original: '', modified: '' } });

    // Commit 2: showCommit keeps mixed file; commit diff strips hook & nonce
    const show2 = await gitService.showCommit(repo, c2);
    expect(show2.files.map((f) => f.path)).toEqual(['.claude/settings.local.json']);
    const diff2 = await gitService.getCommitFileDiff(repo, c2, '.claude/settings.local.json');
    assertNoSessionMaterial(diff2);
    expect(JSON.parse(diff2.modified)).toEqual({ permissions: { allow: ['Read'] } });

    const annexDiff2 = await gitRead.readCommitDiff(repo, c2, '.claude/settings.local.json');
    expect(annexDiff2.status).toBe(200);
    assertNoSessionMaterial(annexDiff2);
    expect(JSON.parse((annexDiff2.body as { modified: string }).modified)).toEqual({ permissions: { allow: ['Read'] } });
  });

  it('handles Windows backslash paths and mixed-case session config paths safely', async () => {
    await writeRepoFile('.claude/settings.local.json', JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] },
    }, null, 2));
    await writeRepoFile('packages/sub/.mcp.json', JSON.stringify({
      mcpServers: { mine: USER_SERVER, clubhouse: BRIDGE_SERVER },
    }, null, 2));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'mixed nested and hooks');
    const c = git(repo, 'rev-parse', 'HEAD');

    // Also add an untracked Windows-style target
    await writeRepoFile('.github/hooks/hooks.json', JSON.stringify({
      version: 1,
      hooks: { preToolUse: [{ type: 'command', bash: HOOK_ENTRY.command, timeoutSec: 5 }] },
    }, null, 2));

    // Generic git-service accepts Windows backslash paths and filters them
    const winCommitDiff = await gitService.getCommitFileDiff(repo, c, '.claude\\settings.local.json');
    assertNoSessionMaterial(winCommitDiff);
    expect(JSON.parse(winCommitDiff.modified)).toEqual({ permissions: { allow: ['Read'] } });

    const winFileDiff = await gitService.getFileDiff(repo, 'packages\\sub\\.mcp.json', false);
    assertNoSessionMaterial(winFileDiff);
    expect(JSON.parse(winFileDiff.modified)).toEqual({ mcpServers: { mine: USER_SERVER } });

    const winDotSlashDiff = await gitService.getFileDiff(repo, '.\\.github\\hooks\\hooks.json', false);
    expect(winDotSlashDiff).toEqual({ original: '', modified: '' });
    assertNoSessionMaterial(winDotSlashDiff);

    const winUntrackedPatch = await gitService.getBranchFilePatch(repo, '.github\\hooks\\hooks.json', 'main');
    expect(winUntrackedPatch).toEqual({});
    assertNoSessionMaterial(winUntrackedPatch);

    const winTrackedPatch = await gitService.getBranchFilePatch(repo, 'packages\\sub\\.mcp.json', 'main');
    assertNoSessionMaterial(winTrackedPatch);
    expect(winTrackedPatch.patch).toContain('@example/user-mcp');

    // Annex git-read rejects backslash paths with 400 invalid_path and never transmits data
    for (const reply of [
      await gitRead.readDiff(repo, '.claude\\settings.local.json', false),
      await gitRead.readCommitDiff(repo, c, '.claude\\settings.local.json'),
      await gitRead.readBranchFilePatch(repo, '.github\\hooks\\hooks.json', 'main'),
    ]) {
      expect(reply).toEqual({ status: 400, body: { error: 'invalid_path' } });
      assertNoSessionMaterial(reply);
    }

    // Mixed-case paths on case-insensitive filesystems still filter safely
    const upperDiff = await gitRead.readDiff(repo, '.GITHUB/HOOKS/HOOKS.JSON', false);
    if (upperDiff.status === 200) {
      expect(upperDiff.body).toEqual({ original: '', modified: '' });
    }
    assertNoSessionMaterial(upperDiff);
  });

  it('preserves pure user-authored config files verbatim (control)', async () => {
    const pureUser = `${JSON.stringify({ mcpServers: { clubhouse: USER_CLUBHOUSE_NAMED_SERVER } }, null, 2)}\n`;
    await writeRepoFile('.mcp.json', pureUser);

    const info = await gitService.getGitInfo(repo);
    expect(info.status.map((s) => s.path)).toEqual(['.mcp.json']);

    const localDiff = await gitService.getFileDiff(repo, '.mcp.json', false);
    expect(localDiff).toEqual({ original: '', modified: pureUser });

    const annexDiff = await gitRead.readDiff(repo, '.mcp.json', false);
    expect(annexDiff).toEqual({ status: 200, body: { original: '', modified: pureUser } });

    const annexPatch = await gitRead.readBranchFilePatch(repo, '.mcp.json', 'main');
    expect(annexPatch).toEqual({ status: 200, body: { newText: pureUser } });
  });

  it('handles deletion of a tracked user session config without false refusal', async () => {
    const pureUser = `${JSON.stringify({ mcpServers: { mine: USER_SERVER } }, null, 2)}\n`;
    await writeRepoFile('.mcp.json', pureUser);
    git(repo, 'add', '.mcp.json');
    git(repo, 'commit', '-m', 'add user mcp');
    await rm(join(repo, '.mcp.json'));

    const localDiff = await gitService.getFileDiff(repo, '.mcp.json', false);
    expect(localDiff).toEqual({ original: pureUser, modified: '' });

    const annexDiff = await gitRead.readDiff(repo, '.mcp.json', false);
    expect(annexDiff).toEqual({ status: 200, body: { original: pureUser, modified: '' } });
  });

  it('fails closed on malformed, duplicate-key, binary, or unrecognized-callback session config across all readers', async () => {
    const startSha = git(repo, 'rev-parse', 'HEAD');
    await writeRepoFile('.mcp.json', `{ "mcpServers": { "clubhouse": "${SYNTHETIC_NONCE}" `);

    // Generic readers reject with plain-English instructions (no raw snake_case codes)
    for (const op of [
      () => gitService.getGitInfo(repo),
      () => gitService.getFileDiff(repo, '.mcp.json', false),
      () => gitService.getDiffNumstat(repo, startSha),
      () => gitService.getBranchChanges(repo, 'main', true),
      () => gitService.getBranchFilePatch(repo, '.mcp.json', 'main'),
    ]) {
      await expect(op()).rejects.toThrow(/JSON syntax/i);
      await expect(op()).rejects.not.toThrow(/invalid_json/);
    }

    // Annex readers return 422 session_config_refused with machine-readable reason + plain message
    for (const reply of [
      await gitRead.readInfo(repo),
      await gitRead.readDiff(repo, '.mcp.json', false),
      await gitRead.readDiffSinceCommit(repo, '.mcp.json', false, startSha),
      await gitRead.readNumstat(repo, startSha),
      await gitRead.readBranchChanges(repo, 'main', true),
      await gitRead.readBranchFilePatch(repo, '.mcp.json', 'main'),
    ]) {
      expect(reply).toMatchObject({
        status: 422,
        body: { error: 'session_config_refused', reason: 'invalid_json', message: expect.stringMatching(/JSON syntax/i) },
      });
      expect((reply.body as { message: string }).message).not.toMatch(/invalid_json|session_config_/);
      assertNoSessionMaterial(reply);
    }

    // Committed malformed session config also fails closed in showCommit / commitDiff
    git(repo, 'add', '.mcp.json');
    git(repo, 'commit', '-m', 'malformed mcp');
    const badCommit = git(repo, 'rev-parse', 'HEAD');
    await expect(gitService.showCommit(repo, badCommit)).rejects.toThrow(/JSON syntax/i);
    await expect(gitService.getCommitFileDiff(repo, badCommit, '.mcp.json')).rejects.toThrow(/JSON syntax/i);
    expect(await gitRead.readShowCommit(repo, badCommit)).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'invalid_json', message: expect.stringMatching(/JSON syntax/i) },
    });
    expect(await gitRead.readCommitDiff(repo, badCommit, '.mcp.json')).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'invalid_json', message: expect.stringMatching(/JSON syntax/i) },
    });
  });

  it('fails closed on binary NUL bytes and unrecognized callback nonces', async () => {
    await writeRepoFile('.mcp.json', Buffer.from(`{"mcpServers":{"x":"${SYNTHETIC_NONCE}"}}\0`));
    await expect(gitService.getFileDiff(repo, '.mcp.json', false)).rejects.toThrow(/binary/i);
    const binReply = await gitRead.readDiff(repo, '.mcp.json', false);
    expect(binReply).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'session_config_binary', message: expect.stringMatching(/binary/i) },
    });
    expect((binReply.body as { message: string }).message).not.toMatch(/session_config_binary/);
    assertNoSessionMaterial(binReply);

    await rm(join(repo, '.mcp.json'));
    await writeRepoFile('.claude/settings.local.json', JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: `python3 send.py --header "X-Clubhouse-Nonce: ${SYNTHETIC_NONCE}"` }] }],
      },
    }));
    await expect(gitService.getFileDiff(repo, '.claude/settings.local.json', false)).rejects.toThrow(/environment variable/i);
    const cbReply = await gitRead.readBranchFilePatch(repo, '.claude/settings.local.json', 'main');
    expect(cbReply).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'unrecognized_hook_callback', message: expect.stringMatching(/environment variable/i) },
    });
    expect((cbReply.body as { message: string }).message).not.toMatch(/unrecognized_hook_callback/);
    assertNoSessionMaterial(cbReply);
  });

  it.skipIf(process.platform === 'win32')('guards leaf symlinks, symlinked parent directories, and outside-worktree symlinks', async () => {
    await writeRepoFile('.mcp.json', JSON.stringify({
      mcpServers: { mine: USER_SERVER, clubhouse: BRIDGE_SERVER },
    }, null, 2));
    await writeRepoFile('.claude/settings.local.json', JSON.stringify({
      permissions: { allow: ['Read'] },
      hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] },
    }, null, 2));
    await symlink(join(repo, '.mcp.json'), join(repo, 'alias.json'), 'file');
    // Symlinked parent directory pointing to .claude
    await symlink(join(repo, '.claude'), join(repo, 'claude_link'), 'dir');

    // Reading via a leaf symlink to .mcp.json never exposes Clubhouse entries
    const localAlias = await gitService.getFileDiff(repo, 'alias.json', false);
    assertNoSessionMaterial(localAlias);
    expect(JSON.parse(localAlias.modified)).toEqual({ mcpServers: { mine: USER_SERVER } });

    const annexAlias = await gitRead.readDiff(repo, 'alias.json', false);
    expect(annexAlias.status).toBe(200);
    assertNoSessionMaterial(annexAlias);
    expect(JSON.parse((annexAlias.body as { modified: string }).modified)).toEqual({ mcpServers: { mine: USER_SERVER } });

    // Reading through a symlinked parent directory (claude_link/settings.local.json) must classify on real path
    const localParentLinkDiff = await gitService.getFileDiff(repo, 'claude_link/settings.local.json', false);
    assertNoSessionMaterial(localParentLinkDiff);
    expect(JSON.parse(localParentLinkDiff.modified)).toEqual({ permissions: { allow: ['Read'] } });

    const localParentLinkPatch = await gitService.getBranchFilePatch(repo, 'claude_link/settings.local.json', 'main');
    assertNoSessionMaterial(localParentLinkPatch);
    if (localParentLinkPatch.newText) {
      expect(JSON.parse(localParentLinkPatch.newText)).toEqual({ permissions: { allow: ['Read'] } });
    }

    const annexParentLinkDiff = await gitRead.readDiff(repo, 'claude_link/settings.local.json', false);
    expect(annexParentLinkDiff.status).toBe(200);
    assertNoSessionMaterial(annexParentLinkDiff);
    expect(JSON.parse((annexParentLinkDiff.body as { modified: string }).modified)).toEqual({ permissions: { allow: ['Read'] } });

    // Leaf symlink and parent symlink resolving outside the worktree must refuse and never fall through to readFile
    const outsideDir = join(tmpRoot, 'outside-secret');
    await mkdir(outsideDir, { recursive: true });
    const outsideMarker = 'OUTSIDE-WORKTREE-CONTENT-DO-NOT-READ';
    await writeFile(join(outsideDir, 'secret.txt'), `${outsideMarker}\n`);
    await symlink(join(outsideDir, 'secret.txt'), join(repo, 'escape-leaf.txt'), 'file');
    await symlink(outsideDir, join(repo, 'escape-dir'), 'dir');

    await expect(gitService.getFileDiff(repo, 'escape-leaf.txt', false)).rejects.toThrow(/outside/i);
    await expect(gitService.getFileDiff(repo, 'escape-dir/secret.txt', false)).rejects.toThrow(/outside/i);

    // A symlink sitting directly at a session config path fails closed in diff AND branch-file-patch
    await writeRepoFile('target.txt', `raw ${SYNTHETIC_NONCE}\n`);
    await mkdir(join(repo, '.codex'), { recursive: true });
    await symlink(join(repo, 'target.txt'), join(repo, '.codex', 'config.toml'), 'file');

    await expect(gitService.getFileDiff(repo, '.codex/config.toml', false)).rejects.toThrow(/symbolic link/i);
    const annexLinkDiff = await gitRead.readDiff(repo, '.codex/config.toml', false);
    expect(annexLinkDiff).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'session_config_symlink', message: expect.stringMatching(/symbolic link/i) },
    });
    assertNoSessionMaterial(annexLinkDiff);

    const annexLinkPatch = await gitRead.readBranchFilePatch(repo, '.codex/config.toml', 'main');
    expect(annexLinkPatch).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'session_config_symlink', message: expect.stringMatching(/symbolic link/i) },
    });
    assertNoSessionMaterial(annexLinkPatch);

    expect(fs.existsSync(join(repo, '.codex', 'config.toml'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('shows a config file as deleted once a link took its folder’s place, here and from a paired computer', async () => {
    await writeRepoFile('.codex/config.toml', 'model = "o3"\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-m', 'config');
    await rm(join(repo, '.codex'), { recursive: true });
    await writeRepoFile('shared/config.toml', 'model = "o4"\n');
    await symlink('shared', join(repo, '.codex'), 'dir');

    const deleted = { original: 'model = "o3"\n', modified: '' };
    expect(await gitService.getFileDiff(repo, '.codex/config.toml', false)).toEqual(deleted);
    expect(await gitRead.readDiff(repo, '.codex/config.toml', false)).toEqual({ status: 200, body: deleted });
    // The file has its own name behind the link.
    expect((await gitRead.readDiff(repo, 'shared/config.toml', false)).body).toMatchObject({ modified: 'model = "o4"\n' });
  });

  it('handles non-ASCII directory paths and root commits in showCommit and readShowCommit without C-quoting bypass', async () => {
    // Non-ASCII folder path that git C-quotes when -z is omitted
    const nonAsciiPath = 'café/.mcp.json';
    await writeRepoFile('feature.txt', 'v1\n');
    await writeRepoFile(nonAsciiPath, JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'non-ascii path with clubhouse-only mcp');
    const cClean = git(repo, 'rev-parse', 'HEAD');

    const localShow = await gitService.showCommit(repo, cClean);
    expect(localShow.files.map((f) => f.path)).toEqual(['feature.txt']);
    const annexShow = await gitRead.readShowCommit(repo, cClean);
    expect(annexShow.status).toBe(200);
    expect((annexShow.body as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['feature.txt']);

    // Malformed non-ASCII session config must fail closed
    await writeRepoFile(nonAsciiPath, `{ "mcpServers": "${SYNTHETIC_NONCE}" `);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'malformed non-ascii mcp');
    const cBad = git(repo, 'rev-parse', 'HEAD');

    await expect(gitService.showCommit(repo, cBad)).rejects.toThrow(/JSON syntax/i);
    expect(await gitRead.readShowCommit(repo, cBad)).toMatchObject({
      status: 422,
      body: { error: 'session_config_refused', reason: 'invalid_json' },
    });

    // Root/initial commit containing wholly Clubhouse-generated .mcp.json + README.md
    const rootRepo = join(tmpRoot, 'root-commit-repo');
    await mkdir(rootRepo, { recursive: true });
    git(rootRepo, 'init', '-b', 'main', '.');
    await writeFile(join(rootRepo, 'README.md'), 'init\n');
    await writeFile(join(rootRepo, '.mcp.json'), JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(rootRepo, 'add', '-A');
    git(rootRepo, 'commit', '-m', 'root commit');
    const rootSha = git(rootRepo, 'rev-parse', 'HEAD');

    const rootShow = await gitService.showCommit(rootRepo, rootSha);
    expect(rootShow.files.map((f) => f.path)).toEqual(['README.md']);
  });

  it('disables rename detection in getDiffNumstat and getBranchChanges so renamed files and status pairs stay intact', async () => {
    const sharedLines = `${JSON.stringify({
      mcpServers: {
        alpha: { command: 'node', args: ['alpha.js'] },
        beta: { command: 'node', args: ['beta.js'] },
        gamma: { command: 'node', args: ['gamma.js'] },
      },
    }, null, 2)}\n`;
    git(repo, 'checkout', 'main');
    await writeRepoFile('template.json', sharedLines);
    await writeRepoFile('keep.txt', 'line 1\nline 2\nline 3\nline 4\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'base files for rename');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-b', 'agent/rename-test');

    // Rename template.json -> .mcp.json (100% similarity) and keep.txt -> moved.txt (100% similarity)
    // and add a Clubhouse entry to .mcp.json
    git(repo, 'mv', 'template.json', '.mcp.json');
    git(repo, 'mv', 'keep.txt', 'moved.txt');
    const withBridge = JSON.stringify({
      mcpServers: {
        alpha: { command: 'node', args: ['alpha.js'] },
        beta: { command: 'node', args: ['beta.js'] },
        gamma: { command: 'node', args: ['gamma.js'] },
        clubhouse: BRIDGE_SERVER,
      },
    }, null, 2);
    await writeRepoFile('.mcp.json', withBridge);

    // With --no-renames, numstat must NOT drop template.json or keep.txt
    const numstat = await gitService.getDiffNumstat(repo, baseSha);
    const numstatPaths = numstat.map((e) => e.path).sort();
    expect(numstatPaths).toEqual(['.mcp.json', 'keep.txt', 'moved.txt', 'template.json']);
    // .mcp.json additions reflect only sanitized user lines (not the Clubhouse bridge entry)
    const mcpEntry = numstat.find((e) => e.path === '.mcp.json')!;
    expect(mcpEntry.added).toBe(sharedLines.trimEnd().split('\n').length);

    // Branch changes must pair statuses accurately (no 3-field R record desync in parseNameStatusZ)
    const branch = await gitService.getBranchChanges(repo, 'main');
    const statusByPath = Object.fromEntries(branch.files.map((f) => [f.path, f.status]));
    expect(statusByPath['template.json']).toBe('deleted');
    expect(statusByPath['keep.txt']).toBe('deleted');
    expect(statusByPath['moved.txt']).toBe('added');
    expect(statusByPath['.mcp.json']).toBe('added');
  });
});
