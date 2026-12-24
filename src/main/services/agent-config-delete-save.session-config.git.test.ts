import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import { clearAgentConfigCache, deleteCommitAndPush, deleteForce, deleteWithCleanupBranch, flushAllAgentConfigs } from './agent-config';
import type { DurableAgentConfig } from '../../shared/types';

const AGENT_ID = 'durable_1_sc_saver';
const NAME = 'sc-saver';
const SYNTHETIC_NONCE = 'synthetic-save-token-h4-a1b2c3d4';
const BRIDGE_SCRIPT = '/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js';

const BRIDGE_SERVER = {
  command: 'node',
  args: [BRIDGE_SCRIPT],
  env: {
    CLUBHOUSE_MCP_FALLBACK_PORT: '41234',
    CLUBHOUSE_MCP_FALLBACK_AGENT_ID: AGENT_ID,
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
  `CLUBHOUSE_MCP_FALLBACK_AGENT_ID = "${AGENT_ID}"`,
  `CLUBHOUSE_HOOK_NONCE = "${SYNTHETIC_NONCE}"`,
  '',
].join('\n');

const USER_SERVER = { command: 'npx', args: ['-y', '@example/user-mcp'] };
const USER_CLUBHOUSE_NAMED = { command: 'node', args: ['./scripts/my-clubhouse-server.js'] };

const IDENTITY_ENV = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'];
const ISOLATION_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME', ...IDENTITY_ENV];

let base: string;
let seed: string;
let root: string;
let project: string;
let wt: string;
const savedEnv: Record<string, string | undefined> = {};

function git(args: string[], cwd = project): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function revOrNull(ref: string, cwd = project): string | null {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  } catch {
    return null;
  }
}

function allObjectIds(cwd = project): string[] {
  const raw = git(['cat-file', '--batch-check=%(objectname) %(objecttype)', '--batch-all-objects'], cwd);
  return raw.split('\n').filter(Boolean).sort();
}

function allBlobTexts(cwd = project): string[] {
  const raw = git(['cat-file', '--batch-check=%(objectname) %(objecttype)', '--batch-all-objects'], cwd);
  const texts: string[] = [];
  for (const line of raw.split('\n').filter(Boolean)) {
    const [oid, type] = line.split(' ');
    if (type === 'blob') {
      texts.push(git(['cat-file', 'blob', oid], cwd));
    }
  }
  return texts;
}

function assertRepoHasNoSessionBlobs(cwd: string): void {
  for (const blob of allBlobTexts(cwd)) {
    expect(blob).not.toContain(SYNTHETIC_NONCE);
    expect(blob).not.toContain('clubhouse-mcp-bridge.js');
  }
}

function writeWt(rel: string, content: string | Buffer): void {
  const full = path.join(wt, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function agentRow(): Promise<DurableAgentConfig | undefined> {
  const rows = JSON.parse(await fs.promises.readFile(path.join(project, '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
  return rows.find((row) => row.id === AGENT_ID);
}

function setupRemote(): string {
  const remote = path.join(root, 'remote.git');
  git(['init', '-q', '--bare', remote], root);
  git(['remote', 'add', 'origin', remote], project);
  return remote;
}

const MODES = [
  { mode: 'commit-push', run: deleteCommitAndPush, branch: `${NAME}/standby` },
  { mode: 'cleanup-branch', run: deleteWithCleanupBranch, branch: `${NAME}/cleanup` },
] as const;

beforeAll(() => {
  for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-delete-save-sc-'));
  const emptyConfig = path.join(base, 'empty.gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = base;
  for (const key of IDENTITY_ENV) delete process.env[key];

  seed = path.join(base, 'seed');
  fs.mkdirSync(seed);
  git(['init', '-q'], seed);
  git(['checkout', '-q', '-b', 'main'], seed);
  git(['config', 'core.autocrlf', 'false'], seed);
  git(['config', 'commit.gpgsign', 'false'], seed);
  git(['config', 'user.name', 'Clubhouse Test'], seed);
  git(['config', 'user.email', 'test@example.com'], seed);
  fs.writeFileSync(path.join(seed, 'README.md'), 'readme\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.clubhouse/\n');
  git(['add', '-A'], seed);
  git(['commit', '-q', '-m', 'init'], seed);
});

afterAll(() => {
  for (const key of ISOLATION_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  removeTestTempDirSync(base);
});

beforeEach(() => {
  clearAgentConfigCache();
  root = fs.mkdtempSync(path.join(base, 'case-'));
  project = path.join(root, 'project');
  fs.cpSync(seed, project, { recursive: true });
  wt = path.join(project, '.clubhouse', 'agents', NAME);
  git(['worktree', 'add', '-q', '-b', `${NAME}/standby`, wt, 'main']);
  const agent: DurableAgentConfig = {
    id: AGENT_ID,
    name: NAME,
    color: 'blue',
    createdAt: '2026-12-05T00:00:00.000Z',
    worktreePath: wt,
    branch: `${NAME}/standby`,
    branchOwned: true,
    branchStartSha: git(['rev-parse', 'main']),
  };
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([agent], null, 2));
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
});

describe.each(MODES)('$mode keeps Clubhouse-generated session config out of staging, commits, objects, and pushes', ({ mode, run, branch }) => {
  it('excludes wholly Clubhouse-generated config files while committing and pushing real work', async () => {
    const remote = setupRemote();
    writeWt('work.txt', 'user work\n');
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    writeWt('.claude/settings.local.json', JSON.stringify({ hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] } }, null, 2));
    writeWt('.codex/config.toml', CODEX_BRIDGE_TOML);
    writeWt('.agents/mcp_config.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(await agentRow()).toBeUndefined();

    const tip = revOrNull(`refs/remotes/origin/${branch}`);
    expect(tip).not.toBeNull();
    expect(revOrNull(branch)).toBe(mode === 'commit-push' ? null : tip);
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBe(tip);
    expect(git(['show', `${tip}:work.txt`])).toBe('user work');

    const files = git(['ls-tree', '-r', '--name-only', tip!]).split('\n').filter(Boolean);
    expect(files).not.toContain('.mcp.json');
    expect(files).not.toContain('.claude/settings.local.json');
    expect(files).not.toContain('.codex/config.toml');
    expect(files).not.toContain('.agents/mcp_config.json');

    // No raw session config blob was ever created in either local or remote object stores
    assertRepoHasNoSessionBlobs(project);
    assertRepoHasNoSessionBlobs(remote);
  });

  it('deletes cleanly without creating an empty commit when only Clubhouse session config is present', async () => {
    const main = revOrNull('main');
    const objectsBefore = allObjectIds(project);
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    writeWt('.claude/settings.local.json', JSON.stringify({ hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] } }, null, 2));

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/^Nothing (new )?to commit/);
    expect(fs.existsSync(wt)).toBe(false);
    const tip = revOrNull(branch);
    if (tip) expect(tip).toBe(main);
    expect(allObjectIds(project)).toEqual(objectsBefore);
  });

  it('commits and pushes only user-authored content for mixed tracked and untracked session config files', async () => {
    const remote = setupRemote();
    const baseToml = 'model = "o3"\n';
    writeWt('.codex/config.toml', baseToml);
    git(['add', '.codex/config.toml'], wt);
    git(['commit', '-q', '-m', 'base codex config'], wt);

    // Mixed tracked .codex/config.toml (user edit + Clubhouse section)
    writeWt('.codex/config.toml', 'model = "o4-mini"\n\n' + CODEX_BRIDGE_TOML);
    // Mixed untracked .mcp.json (user server + Clubhouse bridge)
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { mine: USER_SERVER, clubhouse: BRIDGE_SERVER } }, null, 2));
    // Mixed untracked .claude/settings.local.json (user permission + Clubhouse hook)
    writeWt('.claude/settings.local.json', JSON.stringify({
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { Stop: [{ hooks: [HOOK_ENTRY] }] },
    }, null, 2));

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    const tip = revOrNull(`refs/remotes/origin/${branch}`);
    expect(tip).not.toBeNull();
    expect(revOrNull(branch)).toBe(mode === 'commit-push' ? null : tip);
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBe(tip);

    expect(git(['show', `${tip}:.codex/config.toml`])).toBe('model = "o4-mini"');
    expect(JSON.parse(git(['show', `${tip}:.mcp.json`]))).toEqual({ mcpServers: { mine: USER_SERVER } });
    expect(JSON.parse(git(['show', `${tip}:.claude/settings.local.json`]))).toEqual({
      permissions: { allow: ['Bash(npm test)'] },
    });

    assertRepoHasNoSessionBlobs(project);
    assertRepoHasNoSessionBlobs(remote);
  });

  it('strips Clubhouse entries even if .mcp.json was already staged in the index', async () => {
    const remote = setupRemote();
    writeWt('work.txt', 'real change\n');
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(['add', '.mcp.json'], wt);

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    const tip = revOrNull(`refs/remotes/origin/${branch}`);
    expect(tip).not.toBeNull();
    expect(revOrNull(branch)).toBe(mode === 'commit-push' ? null : tip);
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBe(tip);
    const files = git(['ls-tree', '-r', '--name-only', tip!]).split('\n').filter(Boolean);
    expect(files).toContain('work.txt');
    expect(files).not.toContain('.mcp.json');
    assertRepoHasNoSessionBlobs(remote);
  });

  it('refuses before pushing or deleting when an earlier unpushed commit contains Clubhouse session config', async () => {
    const remote = setupRemote();
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'accidentally committed mcp'], wt);
    writeWt('work.txt', 'more work\n');

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/unpushed commit/i);
    expect(result.message).not.toMatch(/session_config_in_unpushed_commit/);
    expect(result.message).toContain('Nothing was deleted');
    expect(fs.existsSync(wt)).toBe(true);
    expect((await agentRow())?.worktreePath).toBe(wt);
    // Remote received nothing
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBeNull();
  });

  it('refuses when an earlier unpushed commit added and later deleted Clubhouse session config with no origin ref or branchStartSha', async () => {
    const remote = setupRemote();
    // Clear branchStartSha from agents.json so neither origin/<branch> nor branchStartSha is available
    const rows = JSON.parse(await fs.promises.readFile(path.join(project, '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
    delete rows[0].branchStartSha;
    fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(rows, null, 2));
    clearAgentConfigCache();

    // Earlier commit adds .mcp.json, later commit deletes it so HEAD's tree looks clean
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'add clubhouse mcp'], wt);
    git(['rm', '-q', '.mcp.json'], wt);
    writeWt('work.txt', 'after delete\n');
    git(['add', 'work.txt'], wt);
    git(['commit', '-q', '-m', 'delete mcp and add work'], wt);

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/unpushed commit/i);
    expect(result.message).not.toMatch(/session_config_in_unpushed_commit/);
    expect(result.message).toContain('Nothing was deleted');
    expect(fs.existsSync(wt)).toBe(true);
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBeNull();
  });

  it('fails closed before creating any git object, commit, branch, or push when a session config file is malformed', async () => {
    const remote = setupRemote();
    const main = revOrNull('main');
    const objectsBefore = allObjectIds(project);
    writeWt('work.txt', 'unsaved work\n');
    writeWt('.mcp.json', `{ "mcpServers": { "clubhouse": "${SYNTHETIC_NONCE}" `);

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/JSON syntax/i);
    expect(result.message).not.toMatch(/invalid_json/);
    expect(result.message).toContain('Nothing was deleted');
    expect(result.message).not.toContain(SYNTHETIC_NONCE);
    expect(fs.existsSync(wt)).toBe(true);
    expect(await fs.promises.readFile(path.join(wt, 'work.txt'), 'utf-8')).toBe('unsaved work\n');
    expect((await agentRow())?.worktreePath).toBe(wt);

    // Zero new git objects created, branch untouched, remote untouched
    expect(allObjectIds(project)).toEqual(objectsBefore);
    const tip = revOrNull(branch);
    if (tip) expect(tip).toBe(main);
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBeNull();
  });

  it.each(['skip-worktree', 'assume-unchanged'])('keeps the agent when a file marked %s has an edit, and can still delete it without saving', async (mark) => {
    const remote = setupRemote();
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { mine: USER_SERVER } }, null, 2));
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'mine'], wt);
    git(['update-index', `--${mark}`, '.mcp.json'], wt);
    const edited = JSON.stringify({ mcpServers: { mine: USER_SERVER, second: USER_SERVER } }, null, 2);
    writeWt('.mcp.json', edited);

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toContain('".mcp.json"');
    expect(result.message).toContain(`git update-index --no-${mark} -- .mcp.json`);
    expect(result.message).toContain('Nothing was deleted');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt)).toBe(`${NAME}/standby`);
    expect(fs.readFileSync(path.join(wt, '.mcp.json'), 'utf-8')).toBe(edited);
    expect((await agentRow())?.worktreePath).toBe(wt);
    expect(git(['for-each-ref'], remote)).toBe('');

    expect(await deleteForce(project, AGENT_ID)).toMatchObject({ ok: true });
    await flushAllAgentConfigs();
    expect(fs.existsSync(wt)).toBe(false);
    expect(await agentRow()).toBeUndefined();
  });

  it.each([
    ['only Clubhouse’s entries are', { clubhouse: BRIDGE_SERVER }], ['nothing is left', {}],
  ])('keeps the user’s committed config when %s on disk, and says so', async (_state, left) => {
    const remote = setupRemote();
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { mine: USER_SERVER } }, null, 2));
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'mine'], wt);
    writeWt('.mcp.json', JSON.stringify({ mcpServers: left }, null, 2));
    writeWt('work.txt', 'work\n');

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result).toMatchObject({ ok: true, message: expect.stringMatching(/deleted\. Kept your version of \.mcp\.json from git$/) });
    expect(fs.existsSync(wt)).toBe(false);
    const saved = `refs/heads/${branch}`;
    expect(JSON.parse(git(['show', `${saved}:.mcp.json`], remote))).toEqual({ mcpServers: { mine: USER_SERVER } });
    expect(git(['show', `${saved}:work.txt`], remote)).toBe('work');
    assertRepoHasNoSessionBlobs(remote);
  });

  it('preserves pure user-authored .mcp.json verbatim (control)', async () => {
    const remote = setupRemote();
    const pureUser = `${JSON.stringify({ mcpServers: { clubhouse: USER_CLUBHOUSE_NAMED } }, null, 2)}\n`;
    writeWt('.mcp.json', pureUser);

    const result = await run(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    const tip = revOrNull(`refs/remotes/origin/${branch}`);
    expect(tip).not.toBeNull();
    expect(revOrNull(branch)).toBe(mode === 'commit-push' ? null : tip);
    expect(git(['show', `${tip}:.mcp.json`])).toBe(pureUser.trim());
    expect(revOrNull(`refs/heads/${branch}`, remote)).toBe(tip);
  });
});

describe('deleteWithCleanupBranch preflights an existing cleanup branch before checkout', () => {
  it('refuses before switching branches when an existing cleanup branch has an unpushed commit with Clubhouse session config', async () => {
    const remote = setupRemote();
    const cleanupBranch = `${NAME}/cleanup`;
    // Create cleanup branch with a dirty commit, then return worktree to clean standby branch
    git(['checkout', '-q', '-b', cleanupBranch], wt);
    writeWt('.mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE_SERVER } }, null, 2));
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'cleanup dirty commit'], wt);
    git(['checkout', '-q', `${NAME}/standby`], wt);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt)).toBe(`${NAME}/standby`);

    const result = await deleteWithCleanupBranch(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/unpushed commit/i);
    expect(result.message).toContain('Nothing was deleted');
    expect(result.message).not.toContain(`now on ${cleanupBranch}`);
    // Worktree was NEVER checked out onto the cleanup branch
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt)).toBe(`${NAME}/standby`);
    expect(fs.existsSync(wt)).toBe(true);
    expect(revOrNull(`refs/heads/${cleanupBranch}`, remote)).toBeNull();
  });

  it('refuses before switching branches when an existing cleanup branch tree has a malformed session config file (even without a remote)', async () => {
    const cleanupBranch = `${NAME}/cleanup`;
    git(['checkout', '-q', '-b', cleanupBranch], wt);
    writeWt('.mcp.json', `{ "mcpServers": "${SYNTHETIC_NONCE}" `);
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'cleanup malformed commit'], wt);
    git(['checkout', '-q', `${NAME}/standby`], wt);

    const result = await deleteWithCleanupBranch(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/JSON syntax/i);
    expect(result.message).toContain('Nothing was deleted');
    expect(result.message).not.toContain(`now on ${cleanupBranch}`);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt)).toBe(`${NAME}/standby`);
    expect(fs.existsSync(wt)).toBe(true);
  });
});

describe('deleteCommitAndPush when the worktree is on another branch than the one it pushes', () => {
  const standby = `${NAME}/standby`;
  /** Commits `.mcp.json` on the agent's branch, takes it out again, and leaves the worktree on a clean branch of its own. */
  function leaveAgentBranch(mcp: unknown): string {
    writeWt('.mcp.json', JSON.stringify(mcp, null, 2));
    git(['add', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'add mcp'], wt);
    git(['rm', '-q', '.mcp.json'], wt);
    git(['commit', '-q', '-m', 'remove mcp'], wt);
    const tip = git(['rev-parse', 'HEAD'], wt);
    git(['checkout', '-q', '-b', 'side', 'main'], wt);
    writeWt('work.txt', 'side work\n');
    return tip;
  }

  it.each([['on a branch', false], ['on no branch', true]])('refuses before staging when the pushed branch holds generated config and the worktree is %s', async (_where, detached) => {
    const remote = setupRemote();
    leaveAgentBranch({ mcpServers: { clubhouse: BRIDGE_SERVER } });
    if (detached) git(['checkout', '-q', '--detach'], wt);
    const before = { status: git(['status', '--porcelain'], wt), head: git(['rev-parse', 'HEAD'], wt), objects: allObjectIds() };

    const result = await deleteCommitAndPush(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toContain(`On the branch ${standby}:`);
    expect(result.message).toMatch(/unpushed commit/i);
    expect(result.message).toContain('Nothing was deleted');
    expect(result.message).not.toContain(SYNTHETIC_NONCE);
    expect({ status: git(['status', '--porcelain'], wt), head: git(['rev-parse', 'HEAD'], wt), objects: allObjectIds() }).toEqual(before);
    expect((await agentRow())?.worktreePath).toBe(wt);
    expect(git(['for-each-ref'], remote)).toBe('');
  });

  it('pushes the branch when it holds only the user’s own entries', async () => {
    const remote = setupRemote();
    const tip = leaveAgentBranch({ mcpServers: { mine: USER_SERVER } });

    const result = await deleteCommitAndPush(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(true);
    expect(revOrNull(`refs/heads/${standby}`, remote)).toBe(tip);
    expect(JSON.parse(git(['show', `${tip}~1:.mcp.json`], remote))).toEqual({ mcpServers: { mine: USER_SERVER } });
    expect(git(['show', 'side:work.txt'])).toBe('side work');
  });

  it('still reports git’s own push failure when the branch is gone', async () => {
    setupRemote();
    leaveAgentBranch({ mcpServers: { clubhouse: BRIDGE_SERVER } });
    git(['branch', '-q', '-D', standby]);

    const result = await deleteCommitAndPush(project, AGENT_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toContain(`Committed to ${standby} locally, but the push failed`);
    expect(result.message).toContain('src refspec');
    expect(fs.existsSync(wt)).toBe(true);
  });
});
