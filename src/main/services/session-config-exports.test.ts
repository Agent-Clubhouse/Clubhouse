import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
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
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  write('src/app.ts', 'export const x = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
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
      files: snapshot.manifest.files.length,
      deletions: snapshot.manifest.deletions.length,
      total_bytes: snapshot.manifest.total_bytes,
      manifest_sha256: snapshot.manifest.manifest_sha256,
    });
    expect(verified.manifest.files.map((f) => f.path).sort()).toEqual(['.mcp.json', 'notes.txt', 'src/app.ts']);
  });
});
