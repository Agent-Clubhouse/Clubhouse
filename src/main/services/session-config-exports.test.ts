import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { readOnlyRepositoryChanges } from './read-only-repository-changes';
import { generateDeletePatch, generateLegacyNonignoredPatch } from './delete-patch-generator';
import { captureLegacyIgnoredSource } from './legacy-ignored-source';
import { checkHandoffSnapshot, prepareHandoffSnapshot, verifyHandoffSnapshot } from './handoff-snapshot';
import {
  CLUBHOUSE_FALLBACK_AGENT_ID_ENV,
  CLUBHOUSE_FALLBACK_PORT_ENV,
  CLUBHOUSE_NONCE_ENV,
} from './clubhouse-mcp/injection';

const posixOnly = process.platform === 'win32' ? it.skip : it;

const SYNTHETIC_SESSION_VALUE = 'fixture-export-0001-aaaa-bbbb-cccc';
const SYNTHETIC_AGENT_ID = 'fixture-export-agent';
const SYNTHETIC_PORT = '49153';
const SYNTHETIC_BRIDGE_PATH = '/Applications/Clubhouse.app/Contents/Resources/app.asar.unpacked/.webpack/main/bridge/clubhouse-mcp-bridge.js';

function legacyBridgeEntry() {
  return {
    command: 'node',
    args: [SYNTHETIC_BRIDGE_PATH],
    env: {
      CLUBHOUSE_MCP_PORT: SYNTHETIC_PORT,
      CLUBHOUSE_AGENT_ID: SYNTHETIC_AGENT_ID,
      [CLUBHOUSE_NONCE_ENV]: SYNTHETIC_SESSION_VALUE,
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

const USER_SERVER = {
  command: 'npx',
  args: ['-y', '@example/user-mcp'],
};

let tempRoot: string;
let repo: string;
let stagingRoot: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
}

function write(file: string, content: unknown): void {
  const full = path.join(repo, ...file.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-session-exports-'));
  repo = path.join(tempRoot, 'repo');
  stagingRoot = path.join(tempRoot, 'staging');
  fs.mkdirSync(repo);
  fs.mkdirSync(stagingRoot);
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'gc.auto', '0');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  write('src/app.ts', 'export const x = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('worktree exports exclude app-managed session config', { timeout: 30_000 }, () => {
  it('omits app-managed entries from passive readOnlyRepositoryChanges file lists and patches', async () => {
    const base = git('rev-parse', 'HEAD');
    write('src/app.ts', 'export const x = 2;\n');
    write('untracked.txt', 'hello\n');
    write('.github/mcp.json', { mcpServers: { clubhouse: legacyBridgeEntry() } });
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER, clubhouse: legacyBridgeEntry() } });

    const list = await readOnlyRepositoryChanges({ root: repo, from: base, identity: 'id-1' }, { scope: 'branch', offset: 0 });
    const paths = list.files.map((f) => f.path).sort();
    expect(paths).toEqual(['.mcp.json', 'src/app.ts', 'untracked.txt']);

    const mcpEntry = list.files.find((f) => f.path === '.mcp.json')!;
    const detail = await readOnlyRepositoryChanges(
      { root: repo, from: base, identity: 'id-1' },
      { scope: 'branch', offset: 0, fileKey: mcpEntry.fileKey },
    );
    expect(detail.patch?.state).toBe('text');
    expect(detail.patch?.text).toContain('@example/user-mcp');
    expect(detail.patch?.text).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(detail.patch?.text).not.toContain(SYNTHETIC_BRIDGE_PATH);
    expect(detail.patch?.text).not.toContain(SYNTHETIC_PORT);
    expect(detail.patch?.text).not.toContain(SYNTHETIC_AGENT_ID);
  });

  posixOnly('omits app-managed entries from delete-patch and legacy plain-patch exports while preserving user config', async () => {
    const base = git('rev-parse', 'HEAD');
    write('src/app.ts', 'export const x = 2;\n');
    write('notes.txt', 'keep me\n');
    write('.github/mcp.json', { mcpServers: { clubhouse: currentBridgeEntry() } });
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER, clubhouse: legacyBridgeEntry() } });

    const pkg = await generateDeletePatch(repo, () => {}, base);
    const packageText = pkg.bytes.toString('utf-8');
    const plainText = pkg.plainPatch.bytes.toString('utf-8');

    for (const exported of [packageText, plainText]) {
      expect(exported).not.toContain(SYNTHETIC_SESSION_VALUE);
      expect(exported).not.toContain(SYNTHETIC_BRIDGE_PATH);
      expect(exported).not.toContain(SYNTHETIC_PORT);
      expect(exported).not.toContain(SYNTHETIC_AGENT_ID);
    }

    const parsed = JSON.parse(packageText) as { files: Array<{ path: string; content: string }> };
    const byPath = new Map(parsed.files.map((f) => [f.path, Buffer.from(f.content, 'base64').toString('utf-8')]));
    expect(byPath.has('.github/mcp.json')).toBe(false);
    expect(byPath.get('src/app.ts')).toBe('export const x = 2;\n');
    expect(byPath.get('notes.txt')).toBe('keep me\n');
    expect(JSON.parse(byPath.get('.mcp.json')!)).toEqual({ mcpServers: { userTool: USER_SERVER } });
    expect(plainText).toContain('@example/user-mcp');
    expect(plainText).toContain('keep me');

    const ignored = await captureLegacyIgnoredSource(repo, () => {});
    const legacy = await generateLegacyNonignoredPatch(repo, () => {}, base, ignored);
    const legacyText = legacy.plainPatch.bytes.toString('utf-8');
    expect(legacyText).toContain('@example/user-mcp');
    expect(legacyText).toContain('keep me');
    expect(legacyText).not.toContain('.github/mcp.json');
    expect(legacyText).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(legacyText).not.toContain(SYNTHETIC_BRIDGE_PATH);
    expect(legacyText).not.toContain(SYNTHETIC_PORT);
    expect(legacyText).not.toContain(SYNTHETIC_AGENT_ID);
  });

  it('omits app-managed entries from handoff snapshot exports while preserving user MCP config and files', async () => {
    write('src/app.ts', 'export const x = 2;\n');
    write('notes.txt', 'keep me\n');
    write('.github/mcp.json', { mcpServers: { clubhouse: legacyBridgeEntry() } });
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER, clubhouse: legacyBridgeEntry() } });

    const preflight = await checkHandoffSnapshot({ worktreeRoot: repo });
    expect(preflight.ready).toBe(true);
    if (!preflight.ready) return;
    expect(preflight.files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'notes.txt', 'src/app.ts']);

    const handoffId = randomUUID();
    const snapshot = await prepareHandoffSnapshot({
      worktreeRoot: repo,
      stagingRoot,
      handoffId,
    });

    expect(snapshot.manifest.files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'notes.txt', 'src/app.ts']);
    const stagedMcp = fs.readFileSync(path.join(snapshot.root, 'files', '.mcp.json'), 'utf-8');
    expect(JSON.parse(stagedMcp)).toEqual({ mcpServers: { userTool: USER_SERVER } });
    expect(stagedMcp).not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(stagedMcp).not.toContain(SYNTHETIC_BRIDGE_PATH);
    expect(stagedMcp).not.toContain(SYNTHETIC_PORT);
    expect(stagedMcp).not.toContain(SYNTHETIC_AGENT_ID);
    expect(fs.existsSync(path.join(snapshot.root, 'files', '.github', 'mcp.json'))).toBe(false);

    // Receiver verification passes on the sanitized staged snapshot.
    const verified = await verifyHandoffSnapshot(snapshot.root, snapshot.manifest, {
      fileCount: snapshot.manifest.files.length,
      totalBytes: snapshot.manifest.total_bytes,
      sha256: snapshot.manifest.manifest_sha256,
    });
    expect(verified.manifest.files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'notes.txt', 'src/app.ts']);
  });

  posixOnly('refuses delete-patch and legacy plain-patch exports when app-managed session config is staged or malformed', async () => {
    const base = git('rev-parse', 'HEAD');
    write('src/app.ts', 'export const x = 2;\n');
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER, clubhouse: legacyBridgeEntry() } });
    git('add', '.mcp.json');

    await expect(generateDeletePatch(repo, () => {}, base)).rejects.toMatchObject({ code: 'patch_session_config_staged' });
    const ignored = await captureLegacyIgnoredSource(repo, () => {});
    await expect(generateLegacyNonignoredPatch(repo, () => {}, base, ignored)).rejects.toMatchObject({ code: 'patch_session_config_staged' });

    // Unstage and corrupt .mcp.json -> fails closed.
    git('reset', '-q', 'HEAD', '--', '.mcp.json');
    write('.mcp.json', '{ "mcpServers": broken');
    await expect(generateDeletePatch(repo, () => {}, base)).rejects.toThrow();
  });

  it('reconciles handoff snapshots with HEAD, omits app-only files before bounds, and refuses malformed or oversized session config', async () => {
    // 1. Tracked clean .mcp.json where Clubhouse only injected its bridge is NOT marked modified.
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER } });
    git('add', '.mcp.json');
    git('commit', '-q', '-m', 'track user mcp');

    write('src/app.ts', 'export const x = 2;\n');
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER, clubhouse: currentBridgeEntry() } });
    const cleanCheck = await checkHandoffSnapshot({ worktreeRoot: repo });
    expect(cleanCheck.ready).toBe(true);
    if (!cleanCheck.ready) return;
    expect(cleanCheck.files.map((f) => f.path)).toEqual(['src/app.ts']);
    expect(cleanCheck.deletions).toEqual([]);

    // 2. User deletes their entry from tracked .mcp.json leaving only Clubhouse bridge -> recorded as deletion.
    write('.mcp.json', { mcpServers: { clubhouse: currentBridgeEntry() } });
    const delCheck = await checkHandoffSnapshot({ worktreeRoot: repo });
    expect(delCheck.ready).toBe(true);
    if (!delCheck.ready) return;
    expect(delCheck.files.map((f) => f.path)).toEqual(['src/app.ts']);
    expect(delCheck.deletions).toEqual(['.mcp.json']);
    const delSnapshot = await prepareHandoffSnapshot({
      worktreeRoot: repo,
      stagingRoot,
      handoffId: randomUUID(),
    });
    expect(delSnapshot.manifest.deletions).toEqual(['.mcp.json']);
    const verifiedDel = await verifyHandoffSnapshot(delSnapshot.root, delSnapshot.manifest, {
      fileCount: delSnapshot.manifest.files.length + delSnapshot.manifest.deletions.length,
      totalBytes: delSnapshot.manifest.total_bytes,
      sha256: delSnapshot.manifest.manifest_sha256,
    });
    expect(verifiedDel.manifest.deletions).toEqual(['.mcp.json']);

    // 3. Wholly app-generated untracked file does not trigger totalBytes bounds overflow.
    write('.mcp.json', { mcpServers: { userTool: USER_SERVER } });
    write('.github/mcp.json', { mcpServers: { clubhouse: currentBridgeEntry() } });
    const tightCheck = await checkHandoffSnapshot({
      worktreeRoot: repo,
      bounds: { maxFiles: 10, perFileBytes: 64, totalBytes: 64 },
    });
    expect(tightCheck.ready).toBe(true);

    // 4. Malformed or oversized session config refuses (never streams raw).
    write('.github/mcp.json', '{ broken');
    await expect(checkHandoffSnapshot({ worktreeRoot: repo })).rejects.toMatchObject({ code: 'unsafe_entry' });
    write('.github/mcp.json', `{"mcpServers":{"clubhouse":${JSON.stringify(legacyBridgeEntry())},"pad":"${'x'.repeat(1024 * 1024 + 64)}"}}`);
    await expect(checkHandoffSnapshot({ worktreeRoot: repo })).rejects.toMatchObject({ code: 'unsafe_entry' });
  });

  it('sanitizes rename oldPath and newPath independently and fails closed on malformed session config in readOnlyRepositoryChanges', async () => {
    const sharedUserServers = {
      userToolA: USER_SERVER,
      userToolB: { command: 'npx', args: ['-y', '@example/second-mcp'] },
      userToolC: { command: 'npx', args: ['-y', '@example/third-mcp'] },
    };
    write('.mcp.json', { mcpServers: { ...sharedUserServers, clubhouse: legacyBridgeEntry() } });
    git('add', '.mcp.json');
    git('commit', '-q', '-m', 'add raw mcp');
    const beforeCommit = git('rev-parse', 'HEAD');

    // Rename .mcp.json -> docs/moved.json keeping user entries (no bridge in destination) so git -M detects rename.
    fs.rmSync(path.join(repo, '.mcp.json'));
    write('docs/moved.json', { mcpServers: { ...sharedUserServers, userToolD: { command: 'npx', args: ['-y', '@example/fourth-mcp'] } } });
    git('add', '-A');
    git('commit', '-q', '-m', 'rename mcp');
    const afterCommit = git('rev-parse', 'HEAD');

    const renamed = await readOnlyRepositoryChanges(
      { root: repo, from: beforeCommit, to: afterCommit, identity: 'rename-1' },
      { scope: 'turn', offset: 0 },
    );
    const moved = renamed.files.find((f) => f.path === 'docs/moved.json');
    expect(moved?.oldPath).toBe('.mcp.json');
    const movedDetail = await readOnlyRepositoryChanges(
      { root: repo, from: beforeCommit, to: afterCommit, identity: 'rename-1' },
      { scope: 'turn', offset: 0, fileKey: moved!.fileKey },
    );
    // oldPath (.mcp.json) was sanitized independently so its removed side never exposes app-managed entries.
    expect(movedDetail.patch?.text ?? '').not.toContain(SYNTHETIC_SESSION_VALUE);
    expect(movedDetail.patch?.text ?? '').not.toContain(SYNTHETIC_BRIDGE_PATH);

    // Malformed .mcp.json in live worktree is marked unsafe (never exposed raw).
    write('.mcp.json', '{ "mcpServers": broken');
    const malformedList = await readOnlyRepositoryChanges(
      { root: repo, from: afterCommit, identity: 'malformed-1' },
      { scope: 'branch', offset: 0 },
    );
    const badEntry = malformedList.files.find((f) => f.path === '.mcp.json');
    expect(badEntry?.evidence).toBe('unsafe');
  });

  it('avoids formatting-only diffs on 4-space JSON while preserving JSONC comment edits in readOnlyRepositoryChanges', async () => {
    const fourSpaceMcp = `${JSON.stringify({ mcpServers: { userTool: USER_SERVER } }, null, 4)}\n`;
    const initialJsonc = '{\n  // before note\n  "mcpServers": {\n    "userTool": { "command": "npx", "args": ["-y", "@example/user-mcp"] }\n  }\n}\n';
    write('.mcp.json', fourSpaceMcp);
    write('.agents/mcp_config.json', initialJsonc);
    git('add', '.mcp.json', '.agents/mcp_config.json');
    git('commit', '-q', '-m', 'track 4-space json and jsonc');
    const base = git('rev-parse', 'HEAD');

    write('.mcp.json', { mcpServers: { userTool: USER_SERVER, clubhouse: currentBridgeEntry() } });
    write('.agents/mcp_config.json', `{\n  // after note\n  "mcpServers": {\n    "userTool": { "command": "npx", "args": ["-y", "@example/user-mcp"] },\n    "clubhouse": ${JSON.stringify(currentBridgeEntry())}\n  }\n}\n`);

    const list = await readOnlyRepositoryChanges(
      { root: repo, from: base, identity: 'fmt-jsonc-1' },
      { scope: 'branch', offset: 0 },
    );
    expect(list.files.map((f) => f.path)).toEqual(['.agents/mcp_config.json']);
  });
});
