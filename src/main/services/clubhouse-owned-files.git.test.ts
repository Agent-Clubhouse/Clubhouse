import { copyGitFixture } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real git in a temp repository: ownership is decided against HEAD.
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/shell', async (importOriginal) => ({
  ...await importOriginal<typeof import('../util/shell')>(),
  getShellEnvironment: () => ({ PATH: process.env.PATH }),
}));
// Where the delivery receipts go.
const base = vi.hoisted(() => ({ dir: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => base.dir }));
/** Set to make publishing a receipt fail, as a full disk would. */
const publish = vi.hoisted(() => ({ fail: false }));
vi.mock('../util/atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomic-file')>();
  return {
    ...actual,
    replaceFile: (...args: Parameters<typeof actual.replaceFile>) => (publish.fail ? Promise.reject(new Error('disk full')) : actual.replaceFile(...args)),
  };
});

import { CLUBHOUSE_WRITTEN_FILES, uncommittedPorcelain, isClubhouseHookCommand, beginClubhouseDelivery } from './clubhouse-owned-files';
import { DELIVERED_FILES, forgetDeliveredFiles, witnessWorktree } from './clubhouse-delivered-files';
import { buildClubhouseMcpDef, injectClubhouseMcp, getBridgeScriptPath, CLUBHOUSE_BRIDGE_ENV_VARS } from './clubhouse-mcp/injection';
import { readOnlyHelperDirty } from './read-only-helper-dirty';
import { buildHookCurlCommand } from '../orchestrators/shared';
import { mcpServerToToml } from './toml-utils';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { CopilotCliProvider } from '../orchestrators/copilot-cli-provider';
import { getHooksConfigPath } from './config-pipeline';

const BRIDGE = {
  command: 'node',
  args: [getBridgeScriptPath()],
  env: { CLUBHOUSE_MCP_FALLBACK_PORT: '41234', CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_17_h1' },
  env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS],
};
/** The hook commands Clubhouse writes, on this platform. */
const CURL = buildHookCurlCommand('http://127.0.0.1:4000/hook');
const COPILOT_CURL = buildHookCurlCommand('http://127.0.0.1:4000/hook', '/preToolUse');
const OUR_HOOK = { type: 'command', command: CURL, async: true, timeout: 5 };
const HOOK = { hooks: [OUR_HOOK] };

let root: string;
let savedEnv: Record<string, string | undefined>;
let repo: string;

function git(args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=Clubhouse Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
    // The machine's global ignores (Claude Code adds settings.local.json there) must not hide files.
    '-c', `core.excludesFile=${path.join(root, 'no-global-ignores')}`, ...args,
  ], { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(rel: string, content: unknown): void {
  const file = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

function commitAll(): void {
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'commit']);
}

async function remaining(): Promise<string[]> {
  return (await uncommittedPorcelain(repo)).map((line) => line.slice(3));
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-owned-'));
  repo = path.join(root, 'repo');
  base.dir = path.join(root, 'base');
  publish.fail = false;
  fs.writeFileSync(path.join(root, 'no-global-ignores'), '');
  // The code under test runs its own git: keep the machine's global config and
  // ignores (Claude Code adds settings.local.json there) out of it.
  savedEnv = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'no-global-ignores');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = root;
  await copyGitFixture(repo, { files: { 'README.md': 'hi\n' }, message: 'commit' });
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeTestTempDirSync(root);
});

describe('withoutClubhouseOwnedChanges', () => {
  it('drops untracked config files that hold only what Clubhouse wrote', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: BRIDGE } });
    write('.claude/settings.local.json', { hooks: { Stop: [HOOK] } });
    write('.github/hooks/hooks.json', { version: 1, hooks: { preToolUse: [{ type: 'command', bash: COPILOT_CURL, timeoutSec: 5 }] } });
    write('.codex/hooks.json', { hooks: { Notification: [{ matcher: '', hooks: [OUR_HOOK] }] } });
    write('.codex/config.toml', mcpServerToToml('clubhouse', BRIDGE) + '\n');
    expect(await remaining()).toEqual([]);
  });

  describe('Codex TOML', () => {
    // Exactly what Clubhouse writes: the bridge section and its env subsection.
    const ours = mcpServerToToml('clubhouse', {
      command: 'node',
      args: [getBridgeScriptPath()],
      env: { CLUBHOUSE_MCP_FALLBACK_PORT: '41234', CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_17_h1' },
      env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS],
    });

    it('drops a config holding only Clubhouse\'s section, alone or added to a committed one', async () => {
      write('.codex/config.toml', ours + '\n');
      expect(await remaining()).toEqual([]);
      write('.codex/config.toml', 'model = "o3"\n');
      commitAll();
      write('.codex/config.toml', 'model = "o3"\n\n' + ours + '\n');
      expect(await remaining()).toEqual([]);
    });

    it('keeps a user key inside Clubhouse\'s section', async () => {
      const withKey = ours.replace('command = "node"', 'command = "node"\nstartup_timeout_sec = 30');
      write('.codex/config.toml', withKey + '\n');
      expect(await remaining()).toEqual(['.codex/config.toml']);
    });

    it('keeps user lines appended after Clubhouse\'s section', async () => {
      write('.codex/config.toml', ours + '\nmodel_reasoning_effort = "high"\n');
      expect(await remaining()).toEqual(['.codex/config.toml']);
    });

    it('keeps a changed bridge line', async () => {
      write('.codex/config.toml', ours.replace('"node"', '"bun"') + '\n');
      expect(await remaining()).toEqual(['.codex/config.toml']);
    });
  });

  it('keeps an untracked config file with anything of the user\'s in it', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: BRIDGE, mine: { command: 'my-server' } } });
    write('.claude/settings.local.json', { hooks: { Stop: [HOOK] }, permissions: { allow: ['Bash(npm test)'] } });
    expect((await remaining()).sort()).toEqual(['.claude/settings.local.json', '.mcp.json']);
  });

  it('keeps real work next to Clubhouse\'s files, in its folder and elsewhere', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: BRIDGE } });
    write('.claude/settings.local.json', { hooks: { Stop: [HOOK] } });
    write('.claude/commands/review.md', '# review\n');
    write('src/feature.ts', 'export {};\n');
    expect((await remaining()).sort()).toEqual(['.claude/commands/review.md', 'src/']);
  });

  it('keeps a user hook that shares a group with Clubhouse\'s', async () => {
    const userHook = { type: 'command', command: 'npm run lint' };
    write('.claude/settings.local.json', { hooks: { Stop: [{ hooks: [OUR_HOOK, userHook] }] } });
    expect(await remaining()).toEqual(['.claude/settings.local.json']);
  });

  it('keeps a user hook whose command merely has /hook/ in it', async () => {
    write('.claude/settings.local.json', { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: './scripts/hook/lint.sh' }] }] } });
    expect(await remaining()).toEqual(['.claude/settings.local.json']);
    expect(isClubhouseHookCommand('./scripts/hook/lint.sh')).toBe(false);
    expect(isClubhouseHookCommand('curl -s http://127.0.0.1:4000/hook/x')).toBe(false);
  });

  it('keeps a hook group with a matcher of the user\'s', async () => {
    write('.claude/settings.local.json', { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [OUR_HOOK] }] } });
    expect(await remaining()).toEqual(['.claude/settings.local.json']);
  });

  it('keeps a "clubhouse" MCP server that is not the bridge', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: { command: 'node', args: ['my-own-clubhouse-server.js'] } } });
    expect(await remaining()).toEqual(['.mcp.json']);
  });

  it('lists an untracked folder without Clubhouse files as one line, as git does', async () => {
    for (let i = 0; i < 50; i++) write(`build/out-${i}.txt`, 'x');
    expect(await remaining()).toEqual(['build/']);
  });

  it('throws when git cannot read the status, never reporting it clean', async () => {
    await expect(uncommittedPorcelain(path.join(root, 'not-a-repo'))).rejects.toThrow();
  });

  it('drops a committed .mcp.json that Clubhouse only added its entry to', async () => {
    write('.mcp.json', { mcpServers: { project: { command: 'project-server' } } });
    commitAll();
    write('.mcp.json', { mcpServers: { project: { command: 'project-server' }, clubhouse: BRIDGE } });
    expect(await remaining()).toEqual([]);
  });

  it('keeps a committed .mcp.json the user also changed', async () => {
    write('.mcp.json', { mcpServers: { project: { command: 'project-server' } } });
    commitAll();
    write('.mcp.json', { mcpServers: { project: { command: 'project-server', args: ['--new'] }, clubhouse: BRIDGE } });
    expect(await remaining()).toEqual(['.mcp.json']);
  });

  it('keeps a committed .mcp.json that was deleted', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: BRIDGE } });
    commitAll();
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await remaining()).toEqual(['.mcp.json']);
  });

  it('keeps a config file that does not parse', async () => {
    write('.mcp.json', '{ "mcpServers": ');
    expect(await remaining()).toEqual(['.mcp.json']);
  });

  it('keeps a file of the same name elsewhere in the tree', async () => {
    write('sub/.mcp.json', { mcpServers: { clubhouse: BRIDGE } });
    expect(await remaining()).toEqual(['sub/']);
  });
});

describe('files Clubhouse delivered (receipts)', () => {
  const TEXT = 'You are a helper.\nReport to your parent.\n';
  const SERVERS = { mcpServers: { workiq: { command: 'npx', args: ['-y', 'workiq-mcp'] } } };

  /** Write `content` over `rel` and record it, as a delivery does. */
  async function deliver(rel: string, content: unknown): Promise<void> {
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    const delivery = await beginClubhouseDelivery(repo, [rel]);
    write(rel, text);
    await delivery.record(rel, text);
  }

  /** The status rows, and the passive reader's count, which must agree with them. */
  async function dirty(): Promise<string[]> {
    const rows = await remaining();
    const head = git(['rev-parse', 'HEAD']).trim();
    expect(await readOnlyHelperDirty(repo, head, () => true)).toBe(rows.length);
    return rows.sort();
  }

  it.each(['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md'])('drops an untouched %s, untracked or over a committed one', async (rel) => {
    await deliver(rel, TEXT);
    expect(await dirty()).toEqual([]);
    write(rel, 'the project\'s own\n');
    commitAll();
    await deliver(rel, TEXT);
    expect(await dirty()).toEqual([]);
  });

  it('keeps a delivered file changed by one byte', async () => {
    await deliver('CLAUDE.md', TEXT);
    write('CLAUDE.md', `${TEXT} `);
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('keeps the same text in a worktree Clubhouse did not write it to', async () => {
    write('CLAUDE.md', TEXT);
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('keeps a delivered file that was deleted', async () => {
    write('CLAUDE.md', 'own\n');
    write('.mcp.json', SERVERS);
    commitAll();
    await deliver('CLAUDE.md', TEXT);
    await deliver('.mcp.json', { mcpServers: {} });
    fs.rmSync(path.join(repo, 'CLAUDE.md'));
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await dirty()).toEqual(['.mcp.json', 'CLAUDE.md']);
  });

  it('keeps a staged edit under an untouched working copy', async () => {
    write('CLAUDE.md', 'own\n');
    commitAll();
    write('CLAUDE.md', 'the agent\'s edit\n');
    git(['add', 'CLAUDE.md']);
    await deliver('CLAUDE.md', TEXT);
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it.skipIf(process.platform === 'win32')('keeps a symlink, even to the delivered text or a bridge-only config', async () => {
    const outside = (name: string, content: string) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, content);
      return file;
    };
    await deliver('CLAUDE.md', TEXT);
    fs.rmSync(path.join(repo, 'CLAUDE.md'));
    fs.symlinkSync(outside('copy.md', TEXT), path.join(repo, 'CLAUDE.md'));
    expect(await dirty()).toEqual(['CLAUDE.md']);
    // The passive reader refuses a linked config outright, so only the status rows here.
    fs.symlinkSync(outside('mcp.json', JSON.stringify({ mcpServers: { clubhouse: BRIDGE } })), path.join(repo, '.mcp.json'));
    expect((await remaining()).sort()).toEqual(['.mcp.json', 'CLAUDE.md']);
  });

  const receipts = () => fs.readdirSync(path.join(base.dir, 'delivered-files'))
    .map((name) => path.join(base.dir, 'delivered-files', name));

  /** Neither reader may answer: a count would be a guess. */
  async function refused(): Promise<void> {
    await expect(uncommittedPorcelain(repo)).rejects.toThrow('can\'t be trusted');
    await expect(readOnlyHelperDirty(repo, git(['rev-parse', 'HEAD']).trim(), () => true)).rejects.toThrow('can\'t be trusted');
  }

  it('refuses to answer from anything but the receipt it writes, and never delivers over one', async () => {
    write('.git/info/exclude', '/CLAUDE.md\n/AGENTS.md\n');
    await deliver('CLAUDE.md', TEXT);
    const [receipt] = receipts();
    const good = JSON.parse(fs.readFileSync(receipt, 'utf-8'));
    const bad = [
      '{',
      ...[[], {}, { 'src/work.ts': { kind: 'exact', sha256: 'a'.repeat(64) } }, { 'CLAUDE.md': { kind: 'exact' } }]
        .map((files) => JSON.stringify({ ...good, files })),
      JSON.stringify({ ...good, extra: true }),
      `${JSON.stringify(good)}${' '.repeat(17 * 1024)}`,
      Buffer.from([0x7b, 0xff, 0x7d]),
    ];
    for (const content of bad) {
      const bytes = typeof content === 'string' ? Buffer.from(content) : content;
      fs.writeFileSync(receipt, bytes);
      await refused();
      await expect(beginClubhouseDelivery(repo, ['AGENTS.md'])).rejects.toThrow('can\'t be trusted');
      expect(fs.readFileSync(receipt)).toEqual(bytes);
    }
  });

  it('keeps the files delivered earlier when a later delivery writes others', async () => {
    write('.git/info/exclude', '/CLAUDE.md\n/AGENTS.md\n');
    await deliver('CLAUDE.md', TEXT);
    await deliver('AGENTS.md', TEXT);
    write('CLAUDE.md', 'mine\n');
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('delivers nothing when it cannot first record that it is about to', async () => {
    write('.git/info/exclude', '/CLAUDE.md\n');
    await deliver('CLAUDE.md', TEXT);
    publish.fail = true;
    await expect(beginClubhouseDelivery(repo, ['CLAUDE.md'])).rejects.toThrow('disk full');
    write('CLAUDE.md', 'mine\n');
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('leaves a file unverified when its hash cannot be recorded after writing', async () => {
    write('.git/info/exclude', '/CLAUDE.md\n');
    await deliver('CLAUDE.md', TEXT);
    const delivery = await beginClubhouseDelivery(repo, ['CLAUDE.md']);
    write('CLAUDE.md', `${TEXT}next\n`);
    publish.fail = true;
    await delivery.record('CLAUDE.md', `${TEXT}next\n`);
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('binds a delivery and a removal to the worktree they started with', async () => {
    const main = repo;
    const linked = path.join(root, 'linked');
    git(['worktree', 'add', '-q', '--detach', linked]);
    const delivery = await beginClubhouseDelivery(linked, ['CLAUDE.md']);
    const old = await witnessWorktree(linked);
    git(['worktree', 'remove', '--force', linked]);
    git(['worktree', 'add', '-q', '--detach', linked]);
    repo = linked;
    write('CLAUDE.md', TEXT);
    // The old delivery can't vouch for the new worktree's file.
    await delivery.record('CLAUDE.md', TEXT);
    expect(await dirty()).toEqual(['CLAUDE.md']);
    await deliver('CLAUDE.md', TEXT);
    repo = main;
    // Nor does removing the old one take the new one's receipt.
    await forgetDeliveredFiles(old);
    repo = linked;
    expect(await dirty()).toEqual([]);
  });

  it.each([
    'whatever', 'v2:1:2:0:', 'v2:1:2:0:dir:3', 'v1:1:2:0:none', 'v2:1:2:0:none ',
    'v2:01:2:0:none', 'v2:1:-0:0:none', 'v2:1:2:00:none', 'v2:1:2:0:dir:3:04',
  ])('refuses a receipt whose worktree identity is %j', async (identity) => {
    write('.git/info/exclude', '/CLAUDE.md\n');
    await deliver('CLAUDE.md', TEXT);
    const [receipt] = receipts();
    fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt, 'utf-8')), worktree: identity }));
    await refused();
  });

  it.each(['0', '-0'])('refuses a real identity whose first number is prefixed with %s', async (prefix) => {
    write('.git/info/exclude', '/CLAUDE.md\n');
    await deliver('CLAUDE.md', TEXT);
    write('CLAUDE.md', 'mine\n');
    const [receipt] = receipts();
    const good = JSON.parse(fs.readFileSync(receipt, 'utf-8'));
    fs.writeFileSync(receipt, JSON.stringify({ ...good, worktree: good.worktree.replace('v2:', `v2:${prefix}`) }));
    await refused();
  });

  it('keeps the receipt when .git is only touched', async () => {
    write('.git/info/exclude', '/CLAUDE.md\n');
    const linked = path.join(root, 'touched');
    git(['worktree', 'add', '-q', '--detach', linked]);
    for (const folder of [repo, linked]) {
      repo = folder;
      await deliver('CLAUDE.md', TEXT);
      write('CLAUDE.md', 'mine\n');
      for (const time of [new Date(0), new Date(Date.now() + 60_000)]) {
        fs.utimesSync(path.join(folder, '.git'), time, time);
        expect(await dirty()).toEqual(['CLAUDE.md']);
      }
    }
  });

  it('refuses to write once another folder has taken the worktree\'s place', async () => {
    const delivery = await beginClubhouseDelivery(repo, ['CLAUDE.md']);
    await delivery.verify();
    fs.renameSync(repo, `${repo}.old`);
    fs.mkdirSync(repo);
    await expect(delivery.verify()).rejects.toThrow('was replaced');
  });

  it('checks an existing receipt even with no file of its own to record', async () => {
    await deliver('CLAUDE.md', TEXT);
    const [receipt] = receipts();
    fs.writeFileSync(receipt, '{');
    await expect(beginClubhouseDelivery(repo, [])).rejects.toThrow('can\'t be trusted');
  });

  it.skipIf(process.platform === 'win32')('refuses a receipt folder others could write into, and leaves it that way', async () => {
    await deliver('CLAUDE.md', TEXT);
    const folder = path.join(base.dir, 'delivered-files');
    fs.chmodSync(folder, 0o777);
    await refused();
    await expect(beginClubhouseDelivery(repo, ['CLAUDE.md'])).rejects.toThrow('not private');
    expect(fs.statSync(folder).mode & 0o777).toBe(0o777);
  });

  it.each(['"""', "'''"])('keeps the bridge block written inside a %s string', async (quotes) => {
    const block = mcpServerToToml('clubhouse', BRIDGE);
    write('.codex/config.toml', `note = ${quotes}\n${block}\n${quotes}\n`);
    expect(await dirty()).toEqual(['.codex/config.toml']);
    // Put into a committed string, taking the block out would give the committed file back.
    // (The line after it reads as a table header, so only the string tells it apart from a real block.)
    write('.codex/config.toml', `note = ${quotes}\n[x]\n${quotes}\n`);
    commitAll();
    write('.codex/config.toml', `note = ${quotes}\n${block}\n[x]\n${quotes}\n`);
    expect(await dirty()).toEqual(['.codex/config.toml']);
    // Never closed: nothing can be told apart, so it stays.
    write('.codex/config.toml', `note = ${quotes}\n${block}\n`);
    expect(await dirty()).toEqual(['.codex/config.toml']);
    // After the string closes, the block is the file's own again.
    write('.codex/config.toml', `note = ${quotes}\ntext\n${quotes}\n`);
    commitAll();
    write('.codex/config.toml', `note = ${quotes}\ntext\n${quotes}\n\n${block}\n`);
    expect(await dirty()).toEqual([]);
    write('.codex/config.toml', `note = ${quotes}\ntext\n\n${quotes}\n\n${block}\n`);
    expect(await dirty()).toEqual(['.codex/config.toml']);
  });

  it('keeps a CRLF-only edit to a -text file, whatever core.autocrlf says', async () => {
    write('.gitattributes', 'CLAUDE.md -text\n');
    write('CLAUDE.md', 'own\n');
    commitAll();
    git(['config', 'core.autocrlf', 'true']);
    await deliver('CLAUDE.md', TEXT);
    write('CLAUDE.md', 'own\r\n');
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('inspects a skip-worktree delivered file, which git status never lists', async () => {
    write('CLAUDE.md', 'own\n');
    commitAll();
    await deliver('CLAUDE.md', TEXT);
    git(['update-index', '--skip-worktree', 'CLAUDE.md']);
    expect(await dirty()).toEqual([]);
    write('CLAUDE.md', 'mine\n');
    expect(git(['status', '--porcelain'])).toBe('');
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('counts an oversized delivered file the same in both readers, on disk or staged', async () => {
    write('CLAUDE.md', 'own\n');
    commitAll();
    await deliver('CLAUDE.md', TEXT);
    write('CLAUDE.md', 'x'.repeat(1024 * 1024 + 1));
    expect(await dirty()).toEqual(['CLAUDE.md']);
    git(['add', 'CLAUDE.md']);
    write('CLAUDE.md', TEXT);
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it.each([
    ['without its env table', (block: string) => block.split('\n\n')[0]],
    ['without its script', (block: string) => block.replace(/^args = .*\n/m, '')],
    ['without its forwarded variables', (block: string) => block.replace(/^env_vars = .*\n/m, '')],
    ['running another script', (block: string) => block.replace(/^args = .*$/m, 'args = ["/tmp/clubhouse-mcp-bridge.js"]')],
    ['with a key added to its env table', (block: string) => `${block}\nMINE = "1"`],
  ])('keeps a Codex bridge block %s', async (_what, edit) => {
    write('.codex/config.toml', `${edit(mcpServerToToml('clubhouse', BRIDGE))}\n`);
    expect(await dirty()).toEqual(['.codex/config.toml']);
  });

  it.skipIf(process.platform === 'win32')('keeps the receipt private and never reads it through a link', async () => {
    await deliver('CLAUDE.md', TEXT);
    const [receipt] = receipts();
    expect(fs.statSync(receipt).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(receipt)).mode & 0o777).toBe(0o700);
    fs.chmodSync(receipt, 0o644);
    await refused();
    fs.chmodSync(receipt, 0o600);
    const moved = path.join(root, 'receipt.json');
    fs.renameSync(receipt, moved);
    fs.symlinkSync(moved, receipt);
    await refused();
  });

  it('takes nothing as delivered while a write is under way or after it failed', async () => {
    await deliver('CLAUDE.md', TEXT);
    await beginClubhouseDelivery(repo, ['CLAUDE.md', '.mcp.json']);
    // .mcp.json was never written, so only the file that is there counts.
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('inspects delivered files that info/exclude hides from git status', async () => {
    write('.git/info/exclude', '/CLAUDE.md\n/.mcp.json\n');
    await deliver('CLAUDE.md', TEXT);
    await deliver('.mcp.json', SERVERS);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(await dirty()).toEqual([]);
    write('CLAUDE.md', `${TEXT}mine\n`);
    write('.mcp.json', { mcpServers: {} });
    expect(await dirty()).toEqual(['.mcp.json', 'CLAUDE.md']);
    fs.rmSync(path.join(repo, 'CLAUDE.md'));
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await dirty()).toEqual(['.mcp.json', 'CLAUDE.md']);
    if (process.platform === 'win32') return;
    fs.writeFileSync(path.join(root, 'copy.md'), TEXT);
    fs.symlinkSync(path.join(root, 'copy.md'), path.join(repo, 'CLAUDE.md'));
    await deliver('.mcp.json', SERVERS);
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it('gives a worktree made again at the same path none of the old one\'s receipt', async () => {
    const main = repo;
    const linked = path.join(root, 'linked');
    for (const round of [1, 2]) {
      repo = main;
      git(['worktree', 'add', '-q', '--detach', linked]);
      repo = linked;
      if (round === 1) await deliver('CLAUDE.md', TEXT);
      else write('CLAUDE.md', TEXT);
      expect(await dirty()).toEqual(round === 1 ? [] : ['CLAUDE.md']);
      repo = main;
      git(['worktree', 'remove', '--force', linked]);
    }
  });

  it('compares staged bytes as they are, not as decoded text', async () => {
    write('CLAUDE.md', 'own\n');
    commitAll();
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), Buffer.from([0x61, 0xff, 0x62]));
    git(['add', 'CLAUDE.md']);
    // Decoded, the staged bytes would read as this.
    await deliver('CLAUDE.md', 'a\uFFFDb');
    expect(await dirty()).toEqual(['CLAUDE.md']);
  });

  it.each([false, true])('keeps a staged-only .mcp.json edit under a clean working copy (receipt: %s)', async (receipt) => {
    write('.mcp.json', { mcpServers: { project: { command: 'p' } } });
    commitAll();
    write('.mcp.json', { mcpServers: { staged: { command: 's' } } });
    git(['add', '.mcp.json']);
    const onDisk = { mcpServers: { project: { command: 'p' } } };
    if (receipt) await deliver('.mcp.json', onDisk);
    else write('.mcp.json', onDisk);
    await injectClubhouseMcp(repo, 'durable_17_h1', 41234);
    expect(await dirty()).toEqual(['.mcp.json']);
  });

  it.skipIf(process.platform === 'win32').each([false, true])('keeps a mode-only .mcp.json change (receipt: %s), unless git ignores modes', async (receipt) => {
    write('.mcp.json', SERVERS);
    commitAll();
    if (receipt) await deliver('.mcp.json', SERVERS);
    await injectClubhouseMcp(repo, 'durable_17_h1', 41234);
    fs.chmodSync(path.join(repo, '.mcp.json'), 0o755);
    expect(await dirty()).toEqual(['.mcp.json']);
    git(['config', 'core.fileMode', 'false']);
    expect(await dirty()).toEqual([]);
  });

  it('keeps delivered servers removed from a committed .mcp.json, leaving HEAD and the bridge', async () => {
    write('.mcp.json', { mcpServers: { project: { command: 'p' } } });
    commitAll();
    await deliver('.mcp.json', SERVERS);
    write('.mcp.json', { mcpServers: { project: { command: 'p' } } });
    await injectClubhouseMcp(repo, 'durable_17_h1', 41234);
    expect(await dirty()).toEqual(['.mcp.json']);
  });

  it.each([
    ['another script', { args: ['/tmp/clubhouse-mcp-bridge.js'] }],
    ['another port value', { env: { ...BRIDGE.env, CLUBHOUSE_MCP_FALLBACK_PORT: 'evil' } }],
    ['another forwarded variable', { env_vars: [...BRIDGE.env_vars, 'CLUBHOUSE_OTHER'] }],
  ])('keeps a bridge entry edited to use %s', async (_what, edit) => {
    write('.mcp.json', { mcpServers: { clubhouse: { ...BRIDGE, ...edit } } });
    expect(await dirty()).toEqual(['.mcp.json']);
  });

  it('records only the files Clubhouse delivers, by the providers\' own names', () => {
    for (const provider of [new ClaudeCodeProvider(), new CodexCliProvider(), new CopilotCliProvider()]) {
      const file = provider.instructionsPathOf('.').split(path.sep).join('/');
      expect(DELIVERED_FILES.get(file)).toBe('exact');
      if (provider.conventions.settingsFormat !== 'toml') expect(DELIVERED_FILES.get(provider.conventions.mcpConfigFile)).toBe('config');
    }
  });

  it.each([false, true])('drops managed servers with the live bridge injected (committed .mcp.json: %s)', async (committed) => {
    if (committed) {
      write('.mcp.json', { mcpServers: { project: { command: 'project-server' } } });
      commitAll();
    }
    await deliver('.mcp.json', SERVERS);
    await injectClubhouseMcp(repo, 'durable_17_h1', 41234);
    expect(await dirty()).toEqual([]);
  });

  it('drops a bridge-only .mcp.json in the typed shape, with no receipt', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: buildClubhouseMcpDef(41234, 'durable_17_h1') } });
    expect(await dirty()).toEqual([]);
  });

  it('keeps a bridge entry of another transport type', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: { ...BRIDGE, type: 'http' } } });
    expect(await dirty()).toEqual(['.mcp.json']);
  });

  it.each([
    ['an added server', { mcpServers: { ...SERVERS.mcpServers, mine: { command: 'my-server' } } }],
    ['a changed server', { mcpServers: { workiq: { command: 'npx', args: ['-y', 'other'] } } }],
    ['a removed server', { mcpServers: {} }],
    ['an added key', { ...SERVERS, note: 'mine' }],
  ])('keeps a delivered .mcp.json with %s', async (_what, edited) => {
    await deliver('.mcp.json', SERVERS);
    write('.mcp.json', edited);
    await injectClubhouseMcp(repo, 'durable_17_h1', 41234);
    expect(await dirty()).toEqual(['.mcp.json']);
  });
});

describe('CLUBHOUSE_WRITTEN_FILES', () => {
  it('names every provider\'s MCP config and hooks file', () => {
    for (const provider of [new ClaudeCodeProvider(), new CodexCliProvider(), new CopilotCliProvider()]) {
      expect(CLUBHOUSE_WRITTEN_FILES).toContain(provider.conventions.mcpConfigFile);
      const hooks = getHooksConfigPath(provider, '');
      if (hooks) expect(CLUBHOUSE_WRITTEN_FILES).toContain(hooks.split(path.sep).join('/'));
    }
  });
});
