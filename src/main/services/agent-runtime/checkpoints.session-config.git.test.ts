import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const realFs = vi.hoisted(() => ({ lstat: undefined as typeof import('fs/promises').lstat | undefined }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  realFs.lstat = actual.lstat;
  return { ...actual, lstat: vi.fn(actual.lstat) };
});
import {
  checkpointRef,
  createCheckpoint,
  diffFiles,
  diffPatch,
  revertChanges,
} from './checkpoints';
import {
  CLUBHOUSE_FALLBACK_AGENT_ID_ENV,
  CLUBHOUSE_FALLBACK_PORT_ENV,
  CLUBHOUSE_NONCE_ENV,
} from '../clubhouse-mcp/injection';
import { buildHookCurlCommand } from '../../orchestrators/shared';
import { buildAntigravityStatusHook } from '../../orchestrators/antigravity/hooks';
import { ANTIGRAVITY_STATUS_HOOK_NAME } from '../../../shared/providers/antigravity';

const SYNTHETIC_SESSION_VALUE = 'fixture-session-0001-aaaa-bbbb-cccc';
const SYNTHETIC_SESSION_VALUE_2 = 'fixture-session-0002-dddd-eeee-ffff';
const SYNTHETIC_AGENT_ID = 'fixture-agent-01';
const SYNTHETIC_PORT = '49152';
const SYNTHETIC_BRIDGE_PATH = '/Applications/Clubhouse.app/Contents/Resources/app.asar.unpacked/.webpack/main/bridge/clubhouse-mcp-bridge.js';

function legacyBridgeEntry(sessionValue = SYNTHETIC_SESSION_VALUE) {
  return {
    command: 'node',
    args: [SYNTHETIC_BRIDGE_PATH],
    env: {
      CLUBHOUSE_MCP_PORT: SYNTHETIC_PORT,
      CLUBHOUSE_AGENT_ID: SYNTHETIC_AGENT_ID,
      [CLUBHOUSE_NONCE_ENV]: sessionValue,
    },
  };
}

function currentBridgeEntry() {
  return {
    command: 'node',
    args: [SYNTHETIC_BRIDGE_PATH],
    env: {
      [CLUBHOUSE_FALLBACK_PORT_ENV]: SYNTHETIC_PORT,
      [CLUBHOUSE_FALLBACK_AGENT_ID_ENV]: SYNTHETIC_AGENT_ID,
    },
    env_vars: ['CLUBHOUSE_AGENT_ID', CLUBHOUSE_NONCE_ENV, 'CLUBHOUSE_MCP_PORT'],
  };
}

function userServer(version: string) {
  return {
    command: 'npx',
    args: ['-y', '@example/mcp-server', `--version=${version}`],
  };
}

let tempRoot: string;
let repo: string;

function gitRaw(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}

function git(...args: string[]): string {
  return gitRaw(...args).trim();
}

function gitWithEnv(env: Record<string, string>, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo,
    env: { ...process.env, ...env },
    encoding: 'utf-8',
  }).trim();
}

function write(file: string, content: unknown): void {
  const full = path.join(repo, ...file.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

function read(file: string): string | null {
  const full = path.join(repo, ...file.split('/'));
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : null;
}

/** Build a historical checkpoint commit directly with raw git plumbing (simulating pre-fix checkpoints). */
function createRawCommit(files: Record<string, string | null>, message: string): string {
  const tempIndex = path.join(os.tmpdir(), `raw-ckpt-${Date.now()}-${Math.random().toString(16).slice(2)}.index`);
  const env = {
    GIT_INDEX_FILE: tempIndex,
    GIT_AUTHOR_NAME: 'Clubhouse',
    GIT_AUTHOR_EMAIL: 'checkpoints@clubhouse.invalid',
    GIT_COMMITTER_NAME: 'Clubhouse',
    GIT_COMMITTER_EMAIL: 'checkpoints@clubhouse.invalid',
  };
  try {
    gitWithEnv(env, 'read-tree', 'HEAD');
    for (const [filePath, text] of Object.entries(files)) {
      if (text === null) {
        gitWithEnv(env, 'update-index', '--force-remove', '--', filePath);
      } else {
        const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
          cwd: repo,
          input: text,
          encoding: 'utf-8',
        }).trim();
        gitWithEnv(env, 'update-index', '--add', '--cacheinfo', `100644,${oid},${filePath}`);
      }
    }
    const tree = gitWithEnv(env, 'write-tree');
    const head = git('rev-parse', 'HEAD');
    return gitWithEnv(env, 'commit-tree', tree, '-p', head, '-m', message);
  } finally {
    fs.rmSync(tempIndex, { force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Read every blob object currently present in the temporary repository's object store. */
function allBlobTexts(): string[] {
  const raw = git('cat-file', '--batch-check=%(objectname) %(objecttype)', '--batch-all-objects');
  if (!raw) return [];
  const texts: string[] = [];
  for (const line of raw.split('\n')) {
    const [oid, type] = line.split(' ');
    if (type === 'blob') {
      texts.push(git('cat-file', 'blob', oid));
    }
  }
  return texts;
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-checkpoints-session-cfg-'));
  repo = path.join(tempRoot, 'repo');
  fs.mkdirSync(repo);
  const noGlobalIgnores = path.join(tempRoot, 'no-global-ignores');
  fs.writeFileSync(noGlobalIgnores, '');
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'gc.auto', '0');
  git('config', 'core.excludesFile', noGlobalIgnores);
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  write('src/app.ts', 'export const version = 1;\n');
  write('README.md', '# demo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('checkpoint session config filtering and restore', { timeout: 30_000 }, () => {
  it('omits wholly app-generated .mcp.json from checkpoints and object store while preserving source and untracked files', async () => {
    write('.mcp.json', { mcpServers: { clubhouse: legacyBridgeEntry() } });
    const start = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'start'), 'start');

    write('src/app.ts', 'export const version = 2;\n');
    write('notes.txt', 'untracked note\n');
    write('.mcp.json', { mcpServers: { clubhouse: currentBridgeEntry() } });
    const end = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'end'), 'end');

    const startFiles = git('ls-tree', '-r', '--name-only', start).split('\n');
    const endFiles = git('ls-tree', '-r', '--name-only', end).split('\n');
    expect(startFiles).not.toContain('.mcp.json');
    expect(endFiles).not.toContain('.mcp.json');
    expect(endFiles).toContain('src/app.ts');
    expect(endFiles).toContain('notes.txt');

    // Unsanitized session config must never enter the object store at all.
    const blobs = allBlobTexts().join('\n');
    expect(blobs).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(blobs).not.toContain(SYNTHETIC_BRIDGE_PATH);
    expect(blobs).not.toContain(SYNTHETIC_PORT);
    expect(blobs).not.toContain(SYNTHETIC_AGENT_ID);

    // Reverting restores source and untracked files without touching the live .mcp.json.
    const result = await revertChanges(repo, start, end);
    expect(result.conflicts).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.reverted.sort()).toEqual(['notes.txt', 'src/app.ts']);
    expect(read('src/app.ts')).toBe('export const version = 1;\n');
    expect(read('notes.txt')).toBeNull();
  });

  it('captures only user-authored entries from mixed .mcp.json, leaves disk untouched, and recovers user edits', async () => {
    const initialDisk = {
      mcpServers: {
        docs: userServer('1.0'),
        clubhouse: legacyBridgeEntry(),
      },
    };
    write('.mcp.json', initialDisk);
    const start = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'start'), 'start');

    // Disk file was not mutated by taking a checkpoint.
    expect(JSON.parse(read('.mcp.json')!)).toEqual(initialDisk);

    write('.mcp.json', {
      mcpServers: {
        docs: userServer('2.0'),
        clubhouse: legacyBridgeEntry(SYNTHETIC_SESSION_VALUE_2),
      },
    });
    const end = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'end'), 'end');

    const capturedStart = git('show', `${start}:.mcp.json`);
    const capturedEnd = git('show', `${end}:.mcp.json`);
    expect(JSON.parse(capturedStart)).toEqual({ mcpServers: { docs: userServer('1.0') } });
    expect(JSON.parse(capturedEnd)).toEqual({ mcpServers: { docs: userServer('2.0') } });

    const blobs = allBlobTexts().join('\n');
    expect(blobs).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(blobs).not.toContain(SYNTHETIC_SESSION_VALUE_2);
    expect(blobs).not.toContain(SYNTHETIC_BRIDGE_PATH);

    const files = await diffFiles(repo, start, end);
    expect(files.map((f) => f.path)).toEqual(['.mcp.json']);
    const patch = await diffPatch(repo, start, end, '.mcp.json');
    expect(patch).toContain('--version=1.0');
    expect(patch).toContain('--version=2.0');
    expect(patch).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(patch).not.toContain(SYNTHETIC_SESSION_VALUE_2);
    expect(patch).not.toContain(SYNTHETIC_BRIDGE_PATH);

    // Reverting recovers user MCP config v1 without writing app-managed entries.
    const revert = await revertChanges(repo, start, end, {
      backupRefs: {
        before: checkpointRef('a', 's', 't1', 'pre-revert'),
        after: checkpointRef('a', 's', 't1', 'post-revert'),
      },
    });
    expect(revert.conflicts).toEqual([]);
    expect(revert.reverted).toEqual(['.mcp.json']);
    const restoredText = read('.mcp.json')!;
    expect(JSON.parse(restoredText)).toEqual({ mcpServers: { docs: userServer('1.0') } });
    expect(restoredText).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(restoredText).not.toContain(SYNTHETIC_BRIDGE_PATH);

    // Undo revert restores user MCP config v2 cleanly without app-managed entries.
    const undo = await revertChanges(repo, revert.before!, revert.after!);
    expect(undo.conflicts).toEqual([]);
    expect(JSON.parse(read('.mcp.json')!)).toEqual({ mcpServers: { docs: userServer('2.0') } });
  });

  it('preserves pure user-authored .mcp.json verbatim, including a user server named clubhouse', async () => {
    const rawUserConfig = '{\n    "mcpServers": {\n        "clubhouse": {\n            "command": "npx",\n            "args": ["my-custom-clubhouse-tool"]\n        }\n    }\n}\n';
    write('.mcp.json', rawUserConfig);
    const start = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'start'), 'start');

    write('.mcp.json', '{\n    "mcpServers": {\n        "clubhouse": {\n            "command": "npx",\n            "args": ["my-custom-clubhouse-tool", "--flag"]\n        }\n    }\n}\n');
    const end = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'end'), 'end');

    expect(gitRaw('show', `${start}:.mcp.json`)).toBe(rawUserConfig);
    const revert = await revertChanges(repo, start, end);
    expect(revert.reverted).toEqual(['.mcp.json']);
    expect(read('.mcp.json')).toBe(rawUserConfig);
  });

  it('filters app-managed entries across provider MCP and hook config files while keeping user content', async () => {
    const hookCmd = buildHookCurlCommand('http://127.0.0.1:49152/hook');
    const copilotCmd = buildHookCurlCommand('http://127.0.0.1:49152/hook', '/preToolUse');

    // Wholly app-generated files across providers
    write('.github/mcp.json', { mcpServers: { clubhouse: legacyBridgeEntry() } });
    write('.agents/mcp_config.json', { mcpServers: { clubhouse: { command: 'node', args: [SYNTHETIC_BRIDGE_PATH] } } });
    write('.codex/hooks.json', { hooks: { Notification: [{ matcher: '', hooks: [{ type: 'command', command: hookCmd, async: true, timeout: 5 }] }] } });
    write('.github/hooks/hooks.json', { version: 1, hooks: { preToolUse: [{ type: 'command', bash: copilotCmd, timeoutSec: 5 }] } });

    // Mixed user + app files across providers
    write('.claude/settings.local.json', {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: {
        Stop: [{
          hooks: [
            { type: 'command', command: hookCmd, async: true, timeout: 5 },
            { type: 'command', command: 'npm run lint' },
          ],
        }],
      },
    });
    write('.codex/config.toml', [
      'model = "o3"',
      '',
      '[mcp_servers.user_tool]',
      'command = "npx"',
      'args = ["user-tool"]',
      '',
      '[mcp_servers.clubhouse]',
      'command = "node"',
      `args = ["${SYNTHETIC_BRIDGE_PATH}"]`,
      '',
      '[mcp_servers.clubhouse.env]',
      `CLUBHOUSE_MCP_PORT = "${SYNTHETIC_PORT}"`,
      `CLUBHOUSE_AGENT_ID = "${SYNTHETIC_AGENT_ID}"`,
      `${CLUBHOUSE_NONCE_ENV} = "${SYNTHETIC_SESSION_VALUE}"`,
      '',
    ].join('\n'));
    write('.agents/hooks.json', {
      [ANTIGRAVITY_STATUS_HOOK_NAME]: buildAntigravityStatusHook('http://127.0.0.1:49152/hook'),
      'user-hook': { Stop: [{ type: 'command', command: 'echo done', timeout: 5 }] },
    });
    write('packages/sub/.mcp.json', {
      mcpServers: {
        subTool: userServer('3.0'),
        clubhouse: legacyBridgeEntry(),
      },
    });

    const commit = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'start'), 'start');
    const files = git('ls-tree', '-r', '--name-only', commit).split('\n');

    expect(files).not.toContain('.github/mcp.json');
    expect(files).not.toContain('.agents/mcp_config.json');
    expect(files).not.toContain('.codex/hooks.json');
    expect(files).not.toContain('.github/hooks/hooks.json');

    expect(JSON.parse(git('show', `${commit}:.claude/settings.local.json`))).toEqual({
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'npm run lint' }] }] },
    });
    const toml = git('show', `${commit}:.codex/config.toml`);
    expect(toml).toContain('model = "o3"');
    expect(toml).toContain('[mcp_servers.user_tool]');
    expect(toml).not.toContain('[mcp_servers.clubhouse]');
    expect(toml).not.toContain(SYNTHETIC_SESSION_VALUE);

    expect(JSON.parse(git('show', `${commit}:.agents/hooks.json`))).toEqual({
      'user-hook': { Stop: [{ type: 'command', command: 'echo done', timeout: 5 }] },
    });
    expect(JSON.parse(git('show', `${commit}:packages/sub/.mcp.json`))).toEqual({
      mcpServers: { subTool: userServer('3.0') },
    });

    const blobs = allBlobTexts().join('\n');
    expect(blobs).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(blobs).not.toContain(SYNTHETIC_BRIDGE_PATH);
  });

  it('never exports or restores historical app-managed entries from pre-existing checkpoints', async () => {
    const legacyStart = createRawCommit({
      '.mcp.json': JSON.stringify({
        mcpServers: {
          docs: userServer('1.0'),
          clubhouse: legacyBridgeEntry(SYNTHETIC_SESSION_VALUE),
        },
      }, null, 2),
      '.github/mcp.json': JSON.stringify({
        mcpServers: {
          clubhouse: legacyBridgeEntry(SYNTHETIC_SESSION_VALUE),
        },
      }, null, 2),
      'src/app.ts': 'export const version = 1;\n',
    }, 'legacy start');

    const legacyEnd = createRawCommit({
      '.mcp.json': `${JSON.stringify({
        mcpServers: {
          docs: userServer('2.0'),
          clubhouse: legacyBridgeEntry(SYNTHETIC_SESSION_VALUE_2),
        },
      }, null, 2)}\n`,
      '.github/mcp.json': null,
      'src/app.ts': 'export const version = 2;\n',
    }, 'legacy end');

    // Put the working tree in the end state (with synthetic session config on disk).
    write('.mcp.json', {
      mcpServers: {
        docs: userServer('2.0'),
        clubhouse: legacyBridgeEntry(SYNTHETIC_SESSION_VALUE_2),
      },
    });
    write('src/app.ts', 'export const version = 2;\n');

    // Diffs and exported patches from legacy commits exclude app-managed entries.
    const files = await diffFiles(repo, legacyStart, legacyEnd);
    expect(files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'src/app.ts']);
    const patch = await diffPatch(repo, legacyStart, legacyEnd, '.mcp.json');
    expect(patch).toContain('--version=1.0');
    expect(patch).toContain('--version=2.0');
    expect(patch).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(patch).not.toContain(SYNTHETIC_SESSION_VALUE_2);
    expect(patch).not.toContain(SYNTHETIC_BRIDGE_PATH);
    expect(await diffPatch(repo, legacyStart, legacyEnd, '.github/mcp.json')).toBe('');

    // Restoring from legacy commits succeeds without false conflicts, recovers user content,
    // drops historical app-managed entries, and does not recreate wholly app-generated files.
    const revert = await revertChanges(repo, legacyStart, legacyEnd);
    expect(revert.conflicts).toEqual([]);
    expect(revert.skipped).toEqual([]);
    expect(revert.reverted.sort()).toEqual(['.mcp.json', 'src/app.ts']);
    expect(read('src/app.ts')).toBe('export const version = 1;\n');
    expect(read('.github/mcp.json')).toBeNull();
    const restoredMcp = read('.mcp.json')!;
    expect(JSON.parse(restoredMcp)).toEqual({ mcpServers: { docs: userServer('1.0') } });
    expect(restoredMcp).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(restoredMcp).not.toContain(SYNTHETIC_SESSION_VALUE_2);
    expect(restoredMcp).not.toContain(SYNTHETIC_BRIDGE_PATH);
  });

  it('recovers user .mcp.json when only app-managed config remains on disk', async () => {
    write('.mcp.json', {
      mcpServers: {
        docs: userServer('1.0'),
        clubhouse: currentBridgeEntry(),
      },
    });
    const start = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'start'), 'start');

    // Turn removes user server, leaving only the app-managed bridge on disk.
    write('.mcp.json', {
      mcpServers: {
        clubhouse: currentBridgeEntry(),
      },
    });
    const end = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'end'), 'end');

    const revert = await revertChanges(repo, start, end);
    expect(revert.conflicts).toEqual([]);
    expect(revert.skipped).toEqual([]);
    expect(revert.reverted).toEqual(['.mcp.json']);
    expect(JSON.parse(read('.mcp.json')!)).toEqual({ mcpServers: { docs: userServer('1.0') } });
  });

  it('keeps tracked clean HEAD .mcp.json intact when Clubhouse injects its entry', async () => {
    const committed = '{\n    "mcpServers": {}\n}\n';
    write('.mcp.json', committed);
    git('add', '.mcp.json');
    git('commit', '-q', '-m', 'add empty mcp config');

    write('.mcp.json', { mcpServers: { clubhouse: currentBridgeEntry() } });
    const ckpt = await createCheckpoint(repo, checkpointRef('a', 's', 't1', 'start'), 'start');

    expect(gitRaw('show', `${ckpt}:.mcp.json`)).toBe(committed);
    expect(await diffFiles(repo, 'HEAD', ckpt)).toEqual([]);
  });

  it('excludes .MCP.json case-insensitively and never hashes raw session config on TOCTOU creation', async () => {
    write('.MCP.json', { mcpServers: { clubhouse: legacyBridgeEntry() } });
    const first = await createCheckpoint(repo, checkpointRef('a', 's', 't-case', 'start'), 'start');
    const files = git('ls-tree', '-r', '--name-only', first).split('\n').map((f) => f.toLowerCase());
    expect(files).not.toContain('.mcp.json');
    expect(allBlobTexts().join('\n')).not.toContain(SYNTHETIC_SESSION_VALUE);

    // Clean up and simulate TOCTOU: .mcp.json appears after ls-files (during largeUntracked lstat) and before git add -A.
    fs.rmSync(path.join(repo, '.MCP.json'), { force: true });
    write('trigger.txt', 'hello\n');
    let injected = false;
    const origLstat = realFs.lstat!;
    const spy = vi.mocked(fsp.lstat).mockImplementation(async (target, opts) => {
      if (!injected && String(target) === path.join(repo, 'trigger.txt')) {
        injected = true;
        write('.mcp.json', { mcpServers: { clubhouse: legacyBridgeEntry(SYNTHETIC_SESSION_VALUE_2) } });
      }
      return origLstat(target, opts as Parameters<typeof origLstat>[1]);
    });
    try {
      const second = await createCheckpoint(repo, checkpointRef('a', 's', 't-toctou', 'start'), 'toctou');
      expect(injected).toBe(true);
      const secondFiles = git('ls-tree', '-r', '--name-only', second).split('\n');
      expect(secondFiles).toContain('trigger.txt');
      expect(secondFiles).not.toContain('.mcp.json');
      expect(allBlobTexts().join('\n')).not.toContain(SYNTHETIC_SESSION_VALUE_2);
    } finally {
      spy.mockImplementation(origLstat);
    }
  });

  it('fails closed on malformed or over-bound session config in checkpoints and pre-fix restores', async () => {
    write('.mcp.json', '{ "mcpServers": { "clubhouse": ');
    await expect(createCheckpoint(repo, checkpointRef('a', 's', 't-bad', 'start'), 'bad')).rejects.toThrow();
    expect(allBlobTexts().join('\n')).not.toContain('clubhouse');

    // Over-bound tracked session config refuses rather than skipping sanitization.
    write('.mcp.json', JSON.stringify({ mcpServers: { user: userServer('1.0') } }));
    git('add', '.mcp.json');
    git('commit', '-q', '-m', 'track mcp');
    write('.mcp.json', `{"mcpServers":{"clubhouse":${JSON.stringify(legacyBridgeEntry())},"pad":"${'x'.repeat(2 * 1024 * 1024 + 64)}"}}`);
    await expect(createCheckpoint(repo, checkpointRef('a', 's', 't-big', 'start'), 'big')).rejects.toThrow();
    expect(allBlobTexts().join('\n')).not.toContain(SYNTHETIC_SESSION_VALUE);

    // Pre-fix malformed checkpoint fails closed before modifying any working file.
    write('.mcp.json', JSON.stringify({ mcpServers: { user: userServer('1.0') } }));
    const badStart = createRawCommit({
      '.mcp.json': '{ "mcpServers": { "clubhouse": broken',
      'src/app.ts': 'export const version = 1;\n',
    }, 'bad start');
    const badEnd = createRawCommit({
      '.mcp.json': JSON.stringify({ mcpServers: { user: userServer('2.0') } }),
      'src/app.ts': 'export const version = 2;\n',
    }, 'bad end');
    write('src/app.ts', 'export const version = 2;\n');
    await expect(revertChanges(repo, badStart, badEnd, { force: true })).rejects.toThrow();
    expect(read('src/app.ts')).toBe('export const version = 2;\n');
  });

  it('reconciles HEAD without resurrecting deleted user entries and preserves tracked empty skeletons on pre-fix restore', async () => {
    // Part 1: HEAD tracks real user entries; turn deletes user entries leaving only Clubhouse bridge on disk.
    write('.mcp.json', { mcpServers: { docs: userServer('1.0') } });
    git('add', '.mcp.json');
    git('commit', '-q', '-m', 'track user mcp');

    const start = await createCheckpoint(repo, checkpointRef('a', 's', 't-del', 'start'), 'start');
    write('.mcp.json', { mcpServers: { clubhouse: currentBridgeEntry() } });
    const end = await createCheckpoint(repo, checkpointRef('a', 's', 't-del', 'end'), 'end');

    const endFiles = git('ls-tree', '-r', '--name-only', end).split('\n');
    expect(endFiles).not.toContain('.mcp.json');
    const diff = await diffFiles(repo, start, end);
    expect(diff.map((d) => ({ path: d.path, status: d.status }))).toEqual([{ path: '.mcp.json', status: 'deleted' }]);
    const revertDel = await revertChanges(repo, start, end);
    expect(revertDel.reverted).toEqual(['.mcp.json']);
    expect(JSON.parse(read('.mcp.json')!)).toEqual({ mcpServers: { docs: userServer('1.0') } });

    // Part 2: HEAD tracks an empty skeleton; pre-fix checkpoint start held only app-managed entry.
    const skeleton = '{\n  "mcpServers": {}\n}\n';
    write('.mcp.json', skeleton);
    git('add', '.mcp.json');
    git('commit', '-q', '-m', 'track empty mcp skeleton');

    const legacyStart = createRawCommit({
      '.mcp.json': JSON.stringify({ mcpServers: { clubhouse: legacyBridgeEntry() } }, null, 2),
      'src/app.ts': 'export const version = 1;\n',
    }, 'legacy start');
    const legacyEnd = createRawCommit({
      '.mcp.json': `${JSON.stringify({ mcpServers: { docs: userServer('2.0'), clubhouse: legacyBridgeEntry() } }, null, 2)}\n`,
      'src/app.ts': 'export const version = 2;\n',
    }, 'legacy end');
    write('.mcp.json', { mcpServers: { docs: userServer('2.0'), clubhouse: legacyBridgeEntry() } });
    write('src/app.ts', 'export const version = 2;\n');

    const revertSkel = await revertChanges(repo, legacyStart, legacyEnd);
    expect(revertSkel.conflicts).toEqual([]);
    expect(revertSkel.skipped).toEqual([]);
    expect(read('.mcp.json')).toBe(skeleton);
    expect(read('src/app.ts')).toBe('export const version = 1;\n');
  });

  it('preserves hooks enabled/empty containers and never lets protection overwrite pure user hooks files', async () => {
    const userHooks = JSON.stringify({ hooks: { enabled: true, Stop: [] } }, null, 2) + '\n';
    write('.claude/settings.local.json', userHooks);
    const ckpt = await createCheckpoint(repo, checkpointRef('a', 's', 't-hooks', 'start'), 'hooks');
    expect(gitRaw('show', `${ckpt}:.claude/settings.local.json`)).toBe(userHooks);

    // If .claude/settings.local.json is gitignored (not in backup) and holds pure user hooks,
    // revertChanges must treat it as unsafe (skipped), never overwriting it.
    write('.gitignore', '.claude/settings.local.json\n');
    const s1 = createRawCommit({ '.claude/settings.local.json': JSON.stringify({ permissions: { allow: ['Read'] } }) }, 's1');
    const s2 = createRawCommit({ '.claude/settings.local.json': null }, 's2');
    const result = await revertChanges(repo, s1, s2, { force: true });
    expect(result.skipped).toEqual(['.claude/settings.local.json']);
    expect(read('.claude/settings.local.json')).toBe(userHooks);
  });

  it('preserves comment-only edits in tracked JSONC and records deletion of comment-only TOML', async () => {
    const initialJsonc = [
      '{',
      '  // initial workspace note',
      '  "mcpServers": {',
      '    "docs": { "command": "npx", "args": ["-y", "@example/mcp-server"] }',
      '  }',
      '}',
      '',
    ].join('\n');
    write('.agents/mcp_config.json', initialJsonc);
    write('.codex/config.toml', '# user codex note\n');
    git('add', '.agents/mcp_config.json', '.codex/config.toml');
    git('commit', '-q', '-m', 'track commented configs');

    // User edits only the comment while Clubhouse also injects its bridge entry.
    const editedJsonc = [
      '{',
      '  // updated workspace note',
      '  "mcpServers": {',
      '    "docs": { "command": "npx", "args": ["-y", "@example/mcp-server"] },',
      `    "clubhouse": ${JSON.stringify(currentBridgeEntry())}`,
      '  }',
      '}',
      '',
    ].join('\n');
    write('.agents/mcp_config.json', editedJsonc);

    // Comment-only tracked TOML replaced by app-only bridge must record deletion rather than restoring HEAD.
    write('.codex/config.toml', `[mcp_servers.clubhouse]\ncommand = "node"\nargs = [${JSON.stringify(SYNTHETIC_BRIDGE_PATH)}]\n`);

    const ckpt = await createCheckpoint(repo, checkpointRef('a', 's', 't-comments', 'start'), 'comments');
    const capturedJsonc = gitRaw('show', `${ckpt}:.agents/mcp_config.json`);
    expect(capturedJsonc).toContain('// updated workspace note');
    expect(capturedJsonc).not.toContain('clubhouse-mcp-bridge.js');

    const files = git('ls-tree', '-r', '--name-only', ckpt).split('\n');
    expect(files).not.toContain('.codex/config.toml');
  });
});
