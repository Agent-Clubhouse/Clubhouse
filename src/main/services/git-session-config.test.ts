import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { MAX_SESSION_CONFIG_BYTES, SessionConfigRefusalError } from './clubhouse-session-config';

const mockGitExec = vi.fn();
const mockReadBlobBytes = vi.fn();
const mockSessionGitText = vi.fn();
const mockSessionGitBlob = vi.fn();
const mockSessionGitHasCommit = vi.fn();
const mockReadSessionConfigTreeBlob = vi.fn();
const mockReadSessionConfigIndexEntries = vi.fn();
const mockReadSessionConfigDiskFile = vi.fn();

vi.mock('./git-exec', () => ({
  gitExec: (...args: unknown[]) => mockGitExec(...args),
  readBlobBytes: (...args: unknown[]) => mockReadBlobBytes(...args),
}));

vi.mock('./git-repo', () => ({
  sessionGit: () => ({
    text: (...args: unknown[]) => mockSessionGitText(...args),
    blob: (...args: unknown[]) => mockSessionGitBlob(...args),
    hasCommit: (...args: unknown[]) => mockSessionGitHasCommit(...args),
  }),
}));

vi.mock('./session-config-git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-config-git')>();
  return {
    ...actual,
    readSessionConfigTreeBlob: (...args: unknown[]) => mockReadSessionConfigTreeBlob(...args),
    readSessionConfigIndexEntries: (...args: unknown[]) => mockReadSessionConfigIndexEntries(...args),
    readSessionConfigDiskFile: (...args: unknown[]) => mockReadSessionConfigDiskFile(...args),
  };
});

import {
  classifyStatusSessionConfigRow,
  isBehindFolderLink,
  readSessionConfigSide,
  readSessionConfigTreeSide,
  readSessionConfigWorkingBlob,
  reconcileSessionConfigSides,
  touchesSessionConfig,
} from './git-session-config';

const ROOT = path.resolve('/repo');
const OID = 'a'.repeat(40);
const BRIDGE_SCRIPT = '/opt/Clubhouse/clubhouse-mcp-bridge.js';
const CLUBHOUSE_ONLY_JSON = JSON.stringify({
  mcpServers: { clubhouse: { command: 'node', args: [BRIDGE_SCRIPT] } },
});
const USER_ONLY_JSON = JSON.stringify({
  mcpServers: { user: { command: 'npx', args: ['-y', '@example/mcp'] } },
});
const MIXED_JSON = JSON.stringify({
  mcpServers: {
    user: { command: 'npx', args: ['-y', '@example/mcp'] },
    clubhouse: { command: 'node', args: [BRIDGE_SCRIPT] },
  },
});
// Single-line TOML (no leading `{` and no `\r`/`\n`) so linkTextSide distinguishes omit/replace from regex fallback.
const CLUBHOUSE_ONLY_TOML_INLINE = `mcp_servers = { clubhouse = { command = "node", args = ["${BRIDGE_SCRIPT}"] } }`;
const MIXED_TOML_INLINE = `mcp_servers = { clubhouse = { command = "node", args = ["${BRIDGE_SCRIPT}"] }, user = { command = "npx", args = ["u"] } }`;

function expectRefusalReason(promise: Promise<unknown>, reason: string, relPath?: string) {
  return expect(promise).rejects.toSatisfy((err: unknown) => {
    expect(err).toBeInstanceOf(SessionConfigRefusalError);
    const refusal = err as SessionConfigRefusalError;
    expect(refusal.reason).toBe(reason);
    if (relPath !== undefined) expect(refusal.relPath).toBe(relPath);
    return true;
  });
}

describe('git-session-config', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('touchesSessionConfig', () => {
    it('matches either current path or rename origin path', () => {
      expect(touchesSessionConfig('.mcp.json')).toBe(true);
      expect(touchesSessionConfig('docs/readme.md', '.codex/config.toml')).toBe(true);
      expect(touchesSessionConfig('src/app.ts', 'src/other.ts')).toBe(false);
      expect(touchesSessionConfig('src/app.ts')).toBe(false);
    });
  });

  describe('readSessionConfigTreeSide', () => {
    it('returns null when the tree blob is absent and attaches link: null for regular blobs', async () => {
      mockReadSessionConfigTreeBlob.mockResolvedValueOnce(null);
      expect(await readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).toBeNull();

      const raw = Buffer.from(USER_ONLY_JSON, 'utf8');
      mockReadSessionConfigTreeBlob.mockResolvedValueOnce({ mode: '100644', oid: OID, raw });
      expect(await readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).toEqual({
        mode: '100644',
        oid: OID,
        raw,
        link: null,
      });
    });

    it('rethrows non-refusal errors, other refusal reasons, and non-symlink unsupported modes', async () => {
      const boom = new Error('unexpected failure');
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(boom);
      await expect(readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).rejects.toBe(boom);

      const tooLarge = new SessionConfigRefusalError('session_config_too_large', '.mcp.json');
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(tooLarge);
      await expect(readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).rejects.toBe(tooLarge);

      const gitlinkErr = new SessionConfigRefusalError('session_config_unsupported_mode', '.mcp.json');
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(gitlinkErr);
      mockSessionGitText.mockResolvedValueOnce(`160000 commit ${OID}       -\t.mcp.json\0`);
      await expect(readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).rejects.toBe(gitlinkErr);
    });

    it('reads mode 120000 tree entries as symlinks or text-checked-out config files and fails closed on read errors', async () => {
      const unsupported = () => new SessionConfigRefusalError('session_config_unsupported_mode', '.mcp.json');

      // Plain symlink target path -> { link, raw: null }
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(unsupported());
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      18\t.mcp.json\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('../shared/mcp.json', 'utf8'));
      expect(await readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).toEqual({
        mode: '120000',
        oid: OID,
        link: '../shared/mcp.json',
        raw: null,
      });

      // Link blob carrying valid JSON text -> treated as file { link: null, raw }
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(unsupported());
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      50\t.mcp.json\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(USER_ONLY_JSON, 'utf8'));
      expect(await readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json')).toEqual({
        mode: '120000',
        oid: OID,
        link: null,
        raw: USER_ONLY_JSON,
      });

      // Link blob carrying malformed file-like text (leading `{` or newline) -> refuses
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(unsupported());
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      10\t.mcp.json\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('{ broken', 'utf8'));
      await expectRefusalReason(readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json'), 'invalid_json', '.mcp.json');

      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(unsupported());
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      10\t.mcp.json\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('not-json\nline2', 'utf8'));
      await expectRefusalReason(readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json'), 'invalid_json', '.mcp.json');

      // Link blob carrying single-line TOML omit or replace (no `{` prefix, no newline) -> treated as file
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_unsupported_mode', '.codex/config.toml'));
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      80\t.codex/config.toml\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(CLUBHOUSE_ONLY_TOML_INLINE, 'utf8'));
      expect(await readSessionConfigTreeSide(ROOT, 'HEAD', '.codex/config.toml')).toEqual({
        mode: '120000',
        oid: OID,
        link: null,
        raw: CLUBHOUSE_ONLY_TOML_INLINE,
      });

      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_unsupported_mode', '.codex/config.toml'));
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}     110\t.codex/config.toml\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(MIXED_TOML_INLINE, 'utf8'));
      expect(await readSessionConfigTreeSide(ROOT, 'HEAD', '.codex/config.toml')).toEqual({
        mode: '120000',
        oid: OID,
        link: null,
        raw: MIXED_TOML_INLINE,
      });

      // Blob read failure -> session_config_git_read_failed
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(unsupported());
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      18\t.mcp.json\0`);
      mockReadBlobBytes.mockRejectedValueOnce(new Error('cat-file failed'));
      await expectRefusalReason(readSessionConfigTreeSide(ROOT, 'HEAD', '.mcp.json'), 'session_config_git_read_failed', '.mcp.json');
    });
  });

  describe('reconcileSessionConfigSides', () => {
    it('delegates directly to diff reconciliation when neither side is a link (preserving empty-file creation)', () => {
      // Absent -> empty TOML file has original === modified === '' yet changed === true!
      expect(reconcileSessionConfigSides('.codex/config.toml', null, { link: null, raw: '' })).toMatchObject({
        original: '',
        modified: '',
        changed: true,
        afterPresent: true,
      });

      expect(reconcileSessionConfigSides('.mcp.json', { link: null, raw: USER_ONLY_JSON }, { link: null, raw: MIXED_JSON })).toMatchObject({
        original: USER_ONLY_JSON,
        modified: USER_ONLY_JSON,
        changed: false,
        afterPresent: true,
      });
    });

    it('compares symlink targets directly and handles transitions between symlinks, files, and absence', () => {
      // Same symlink target -> unchanged, present
      expect(reconcileSessionConfigSides('.mcp.json', { link: '../a', raw: null }, { link: '../a', raw: null })).toEqual({
        original: '../a',
        modified: '../a',
        changed: false,
        afterPresent: true,
      });

      // Different symlink targets -> changed, present
      expect(reconcileSessionConfigSides('.mcp.json', { link: '../a', raw: null }, { link: '../b', raw: null })).toEqual({
        original: '../a',
        modified: '../b',
        changed: true,
        afterPresent: true,
      });

      // Symlink -> regular file (afterPresent comes from diff.afterPresent)
      expect(reconcileSessionConfigSides('.mcp.json', { link: '../a', raw: null }, { link: null, raw: USER_ONLY_JSON })).toEqual({
        original: '../a',
        modified: USER_ONLY_JSON,
        changed: true,
        afterPresent: true,
      });

      // Symlink -> deleted (afterPresent is false)
      expect(reconcileSessionConfigSides('.mcp.json', { link: '../a', raw: null }, null)).toEqual({
        original: '../a',
        modified: '',
        changed: true,
        afterPresent: false,
      });

      // Regular file -> symlink (afterPresent comes from to !== null)
      expect(reconcileSessionConfigSides('.mcp.json', { link: null, raw: USER_ONLY_JSON }, { link: '../b', raw: null })).toEqual({
        original: USER_ONLY_JSON,
        modified: '../b',
        changed: true,
        afterPresent: true,
      });
    });
  });

  describe('readSessionConfigSide and readSessionConfigWorkingBlob', () => {
    it('reads regular (100644 and 100755), absent, and symlink (120000) entries from the index', async () => {
      // Absent in index
      mockReadSessionConfigIndexEntries.mockResolvedValue([]);
      expect(await readSessionConfigSide(ROOT, '.mcp.json', 'index')).toEqual({ link: null, raw: null });

      // Executable regular file (100755) at exact MAX_SESSION_CONFIG_BYTES boundary
      const raw = Buffer.from(USER_ONLY_JSON, 'utf8');
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '100755', oid: OID, stage: '0' }]);
      mockGitExec.mockResolvedValueOnce(`${MAX_SESSION_CONFIG_BYTES}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(raw);
      expect(await readSessionConfigSide(ROOT, '.mcp.json', 'index')).toEqual({ link: null, raw });

      // Mode 120000 symlink in index (using configPath for rename-out refusal attribution)
      mockReadSessionConfigIndexEntries.mockResolvedValueOnce([{ mode: '120000', oid: OID, stage: '0' }]);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('../target.json', 'utf8'));
      expect(await readSessionConfigSide(ROOT, 'renamed.json', 'index', '.mcp.json')).toEqual({
        link: '../target.json',
        raw: null,
      });

      // Mode 120000 holding malformed JSON text refuses naming `rel` (not `configPath`)
      mockReadSessionConfigIndexEntries.mockResolvedValueOnce([{ mode: '120000', oid: OID, stage: '0' }]);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('{ broken', 'utf8'));
      await expectRefusalReason(
        readSessionConfigSide(ROOT, 'renamed.json', 'index', '.mcp.json'),
        'invalid_json',
        'renamed.json',
      );
    });

    it('refuses conflicted, unsupported-mode, oversized, non-numeric-size, and unreadable index entries', async () => {
      // Multiple stages (conflicted)
      mockReadSessionConfigIndexEntries.mockResolvedValue([
        { mode: '100644', oid: OID, stage: '2' },
        { mode: '100644', oid: OID, stage: '3' },
      ]);
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_conflicted', '.mcp.json');

      // Single non-zero stage (even if mode 120000 -> must NOT take symlink fast-path)
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '120000', oid: OID, stage: '2' }]);
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_conflicted', '.mcp.json');

      // Unsupported mode (160000 gitlink)
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '160000', oid: OID, stage: '0' }]);
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_unsupported_mode', '.mcp.json');

      // cat-file -s failure
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '100644', oid: OID, stage: '0' }]);
      mockGitExec.mockRejectedValueOnce(new Error('cat-file -s failed'));
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_git_read_failed', '.mcp.json');

      // Non-numeric size output
      mockGitExec.mockResolvedValueOnce('not-a-number\n');
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_too_large', '.mcp.json');

      // Over MAX_SESSION_CONFIG_BYTES by 1 byte
      mockGitExec.mockResolvedValueOnce(`${MAX_SESSION_CONFIG_BYTES + 1}\n`);
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_too_large', '.mcp.json');

      // readBlobBytes failure after size check succeeds
      mockGitExec.mockResolvedValueOnce('128\n');
      mockReadBlobBytes.mockRejectedValueOnce(new Error('blob read failed'));
      await expectRefusalReason(readSessionConfigSide(ROOT, '.mcp.json', 'index'), 'session_config_git_read_failed', '.mcp.json');
    });

    it('reads regular files and symlinks from worktree, rethrows other refusals, and refuses unreadable symlinks', async () => {
      const raw = Buffer.from(USER_ONLY_JSON, 'utf8');
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw });
      expect(await readSessionConfigWorkingBlob(ROOT, '.mcp.json')).toBe(raw);

      mockReadSessionConfigDiskFile.mockResolvedValueOnce(null);
      expect(await readSessionConfigWorkingBlob(ROOT, '.mcp.json')).toBeNull();

      // Worktree symlink -> reads link target
      const readlinkSpy = vi.spyOn(fs.promises, 'readlink');
      mockReadSessionConfigDiskFile.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_symlink', '.codex/config.toml'));
      readlinkSpy.mockResolvedValueOnce('../shared/config.toml');
      expect(await readSessionConfigSide(ROOT, '.codex/config.toml', 'worktree')).toEqual({
        link: '../shared/config.toml',
        raw: null,
      });
      expect(readlinkSpy).toHaveBeenCalledWith(path.join(ROOT, '.codex', 'config.toml'));

      // Worktree symlink where readlink fails -> session_config_unreadable
      mockReadSessionConfigDiskFile.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_symlink', '.codex/config.toml'));
      readlinkSpy.mockRejectedValueOnce(new Error('EACCES'));
      await expectRefusalReason(
        readSessionConfigSide(ROOT, '.codex/config.toml', 'worktree'),
        'session_config_unreadable',
        '.codex/config.toml',
      );

      // Non-symlink refusal error -> rethrown unchanged without calling readlink
      readlinkSpy.mockClear();
      const tooLarge = new SessionConfigRefusalError('session_config_too_large', '.mcp.json');
      mockReadSessionConfigDiskFile.mockRejectedValueOnce(tooLarge);
      await expect(readSessionConfigSide(ROOT, '.mcp.json', 'worktree')).rejects.toBe(tooLarge);
      expect(readlinkSpy).not.toHaveBeenCalled();

      // Non-SessionConfigRefusalError -> rethrown unchanged
      const ioErr = new Error('EIO');
      mockReadSessionConfigDiskFile.mockRejectedValueOnce(ioErr);
      await expect(readSessionConfigSide(ROOT, '.mcp.json', 'worktree')).rejects.toBe(ioErr);
    });
  });

  describe('isBehindFolderLink', () => {
    it('returns false for root files or real directories and true when any ancestor folder is a symlink', async () => {
      const lstatSpy = vi.spyOn(fs.promises, 'lstat');

      expect(await isBehindFolderLink(ROOT, '.mcp.json')).toBe(false);
      expect(lstatSpy).not.toHaveBeenCalled();

      const fakeStat = (isSymlink: boolean) => ({ isSymbolicLink: () => isSymlink }) as fs.Stats;
      lstatSpy.mockResolvedValueOnce(fakeStat(false)).mockResolvedValueOnce(fakeStat(false));
      expect(await isBehindFolderLink(ROOT, 'a/b/.mcp.json')).toBe(false);

      lstatSpy.mockResolvedValueOnce(fakeStat(false)).mockResolvedValueOnce(fakeStat(true));
      expect(await isBehindFolderLink(ROOT, 'a/b/.mcp.json')).toBe(true);

      lstatSpy.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      expect(await isBehindFolderLink(ROOT, 'missing/.mcp.json')).toBe(false);
    });
  });

  describe('classifyStatusSessionConfigRow', () => {
    it('refuses conflicted status codes immediately', async () => {
      await expectRefusalReason(
        classifyStatusSessionConfigRow(ROOT, 'U', 'U', 'UU', '.mcp.json'),
        'session_config_conflicted',
        '.mcp.json',
      );
    });

    it('validates destination index and worktree when renamed out of a session config path', async () => {
      // Staged rename only (x='R', y=' '): checks index, skips worktree, returns true
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '100644', oid: OID, stage: '0' }]);
      mockGitExec.mockResolvedValueOnce(`${Buffer.byteLength(USER_ONLY_JSON)}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(USER_ONLY_JSON, 'utf8'));
      expect(await classifyStatusSessionConfigRow(ROOT, 'R', ' ', 'R', 'moved.json', '.mcp.json')).toBe(true);
      expect(mockReadSessionConfigDiskFile).not.toHaveBeenCalled();

      // Staged rename with malformed destination in index -> refuses naming destination
      mockGitExec.mockResolvedValueOnce('10\n');
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('{ broken', 'utf8'));
      await expectRefusalReason(
        classifyStatusSessionConfigRow(ROOT, 'R', ' ', 'R', 'moved.json', '.mcp.json'),
        'invalid_json',
        'moved.json',
      );

      // Staged rename + worktree modification (x='R', y='M'): checks both; malformed worktree refuses
      mockGitExec.mockResolvedValueOnce(`${Buffer.byteLength(USER_ONLY_JSON)}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(USER_ONLY_JSON, 'utf8'));
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw: Buffer.from('{ broken', 'utf8') });
      await expectRefusalReason(
        classifyStatusSessionConfigRow(ROOT, 'R', 'M', 'RM', 'moved.json', '.mcp.json'),
        'invalid_json',
        'moved.json',
      );

      // Staged rename + deleted from worktree (x='R', y='D'): does NOT read worktree disk file
      mockReadSessionConfigDiskFile.mockClear();
      mockGitExec.mockResolvedValueOnce(`${Buffer.byteLength(USER_ONLY_JSON)}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(USER_ONLY_JSON, 'utf8'));
      expect(await classifyStatusSessionConfigRow(ROOT, 'R', 'D', 'RD', 'moved.json', '.mcp.json')).toBe(true);
      expect(mockReadSessionConfigDiskFile).not.toHaveBeenCalled();

      // Worktree-only rename out (x=' ', y='R'): skips index, checks worktree
      mockReadSessionConfigIndexEntries.mockClear();
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw: Buffer.from(USER_ONLY_JSON, 'utf8') });
      expect(await classifyStatusSessionConfigRow(ROOT, ' ', 'R', 'R', 'moved.json', '.mcp.json')).toBe(true);
      expect(mockReadSessionConfigIndexEntries).not.toHaveBeenCalled();

      // Untracked row with origRel set (x='?', y='?'): skips index, validates worktree
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw: Buffer.from('{ broken', 'utf8') });
      await expectRefusalReason(
        classifyStatusSessionConfigRow(ROOT, '?', '?', '??', 'moved.json', '.mcp.json'),
        'invalid_json',
        'moved.json',
      );
      expect(mockReadSessionConfigIndexEntries).not.toHaveBeenCalled();
    });

    it('classifies untracked, staged, deleted, and renamed session config rows and checks both sides for refusal', async () => {
      // Untracked Clubhouse-only file (x='?', y='?'): does NOT read HEAD or index, returns false
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw: Buffer.from(CLUBHOUSE_ONLY_JSON, 'utf8') });
      expect(await classifyStatusSessionConfigRow(ROOT, '?', '?', '??', '.mcp.json')).toBe(false);
      expect(mockReadSessionConfigTreeBlob).not.toHaveBeenCalled();
      expect(mockReadSessionConfigIndexEntries).not.toHaveBeenCalled();

      // Untracked user file (x='?', y='?'): returns true
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw: Buffer.from(USER_ONLY_JSON, 'utf8') });
      expect(await classifyStatusSessionConfigRow(ROOT, '?', '?', '??', '.mcp.json')).toBe(true);

      // Deleted from worktree (x=' ', y='D'): does NOT read worktree disk; HEAD had user config -> returns true
      mockReadSessionConfigDiskFile.mockClear();
      mockReadSessionConfigTreeBlob.mockResolvedValueOnce({ mode: '100644', oid: OID, raw: Buffer.from(USER_ONLY_JSON, 'utf8') });
      expect(await classifyStatusSessionConfigRow(ROOT, ' ', 'D', 'D', '.mcp.json')).toBe(true);
      expect(mockReadSessionConfigDiskFile).not.toHaveBeenCalled();

      // Both staged and worktree modified (x='M', y='M'): even when index differs cleanly, malformed worktree still refuses
      mockReadSessionConfigTreeBlob.mockResolvedValueOnce({ mode: '100644', oid: OID, raw: Buffer.from(USER_ONLY_JSON, 'utf8') });
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '100644', oid: OID, stage: '0' }]);
      const editedUser = JSON.stringify({ mcpServers: { user2: { command: 'npx', args: ['u2'] } } });
      mockGitExec.mockResolvedValueOnce(`${Buffer.byteLength(editedUser)}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(editedUser, 'utf8'));
      mockReadSessionConfigDiskFile.mockResolvedValueOnce({ mode: '100644', raw: Buffer.from('{ broken', 'utf8') });
      await expectRefusalReason(
        classifyStatusSessionConfigRow(ROOT, 'M', 'M', 'MM', '.mcp.json'),
        'invalid_json',
        '.mcp.json',
      );
    });

    it('reads HEAD at origRel on session-to-session rename and detects moved symlinks vs unmoved links or moved regular files', async () => {
      // Rename .mcp.json -> .github/mcp.json: HEAD is read at origRel ('.mcp.json'), not rel
      mockReadSessionConfigTreeBlob.mockImplementationOnce(async (_git: unknown, _ref: string, target: string) => {
        expect(target).toBe('.mcp.json');
        return { mode: '100644', oid: OID, raw: Buffer.from(USER_ONLY_JSON, 'utf8') };
      });
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '100644', oid: OID, stage: '0' }]);
      mockGitExec.mockResolvedValueOnce(`${Buffer.byteLength(CLUBHOUSE_ONLY_JSON)}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(CLUBHOUSE_ONLY_JSON, 'utf8'));
      expect(await classifyStatusSessionConfigRow(ROOT, 'R', ' ', 'R', '.github/mcp.json', '.mcp.json')).toBe(true);

      // Moved regular file with identical Clubhouse-only content on both sides -> returns false (not a link)
      mockReadSessionConfigTreeBlob.mockResolvedValueOnce({ mode: '100644', oid: OID, raw: Buffer.from(CLUBHOUSE_ONLY_JSON, 'utf8') });
      mockReadSessionConfigIndexEntries.mockResolvedValue([{ mode: '100644', oid: OID, stage: '0' }]);
      mockGitExec.mockResolvedValueOnce(`${Buffer.byteLength(CLUBHOUSE_ONLY_JSON)}\n`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from(CLUBHOUSE_ONLY_JSON, 'utf8'));
      expect(await classifyStatusSessionConfigRow(ROOT, 'R', ' ', 'R', '.github/mcp.json', '.mcp.json')).toBe(false);

      // Moved symlink with same target -> staged=false, edited=false, but origRel + head.link => true!
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_unsupported_mode', '.mcp.json'));
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      10\t.mcp.json\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('../shared', 'utf8'));
      mockReadSessionConfigIndexEntries.mockResolvedValueOnce([{ mode: '120000', oid: OID, stage: '0' }]);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('../shared', 'utf8'));
      expect(await classifyStatusSessionConfigRow(ROOT, 'R', ' ', 'R', '.github/mcp.json', '.mcp.json')).toBe(true);

      // Unmoved unchanged symlink (no origRel) -> returns false
      mockReadSessionConfigTreeBlob.mockRejectedValueOnce(new SessionConfigRefusalError('session_config_unsupported_mode', '.mcp.json'));
      mockSessionGitText.mockResolvedValueOnce(`120000 blob ${OID}      10\t.mcp.json\0`);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('../shared', 'utf8'));
      mockReadSessionConfigIndexEntries.mockResolvedValueOnce([{ mode: '120000', oid: OID, stage: '0' }]);
      mockReadBlobBytes.mockResolvedValueOnce(Buffer.from('../shared', 'utf8'));
      expect(await classifyStatusSessionConfigRow(ROOT, 'M', ' ', 'M', '.mcp.json')).toBe(false);
    });
  });
});
