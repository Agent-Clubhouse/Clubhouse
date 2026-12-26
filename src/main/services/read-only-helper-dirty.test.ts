import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as delivery from './clubhouse-delivered-files';
import { HelperTransformUnavailable, readOnlyHelperDirty } from './read-only-helper-dirty';
import * as repository from './read-only-repository-changes';
import { ReadOnlyGitError } from './read-only-repository-changes';
import * as worktree from './read-only-worktree-file';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const head = 'a'.repeat(40);
const blob = (text: string | Buffer, format = 'sha1') => {
  const bytes = Buffer.from(text);
  return createHash(format).update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
};
const entry = (file: string, oid: string, mode = '100644', stage = 0, flag = 'H') =>
  `${flag} ${mode} ${oid} ${stage}\t${file}\0`;
const attrs = (file: string, key = 'text', value = 'unspecified') => [file, key, value, ''].join('\0');

interface Evidence {
  format?: string;
  index?: string;
  secondIndex?: string;
  staged?: string;
  untracked?: string;
  expanded?: string;
  attributes?: string;
  crlf?: string | Error;
  fileMode?: string;
  tree?: string;
  blobs?: Record<string, string | Error>;
}

let root: string;
let receipts: Map<string, delivery.DeliveredFile>;
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dirty-helper-')));
  receipts = new Map();
  vi.spyOn(delivery, 'readDeliveredFiles').mockResolvedValue(receipts);
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

// Feed raw Git evidence to the real index parser, object hashing and ownership checks.
function gitEvidence(data: Evidence) {
  let indexReads = 0;
  return vi.spyOn(repository, 'readOnlyGit').mockImplementation(async (cwd, args) => {
    if (cwd !== root) throw new Error('Unexpected repository');
    switch (args[0]) {
      case 'rev-parse': return Buffer.from((data.format ?? 'sha1') + '\n');
      case 'ls-files':
        if (args.includes('--stage')) {
          indexReads++;
          return Buffer.from(indexReads > 1 ? data.secondIndex ?? data.index ?? '' : data.index ?? '');
        }
        return Buffer.from((args.includes('--directory') ? data.untracked : data.expanded) ?? '');
      case 'diff': return Buffer.from(data.staged ?? '');
      case 'check-attr': return Buffer.from(data.attributes ?? '');
      case 'config': {
        const value = args[3] === 'core.autocrlf' ? data.crlf : data.fileMode;
        if (value instanceof Error) throw value;
        if (value === undefined) throw new ReadOnlyGitError(1, '');
        return Buffer.from(value + '\n');
      }
      case 'ls-tree': return Buffer.from(data.tree ?? '');
      case 'cat-file': {
        const value = data.blobs?.[args[2]];
        if (value instanceof Error) throw value;
        if (value !== undefined) return Buffer.from(value);
      }
    }
    throw new Error('Unexpected Git read: ' + args.join(' '));
  });
}

const count = (ref: string | null = head) => readOnlyHelperDirty(root, ref, () => true);
const tracked = { index: entry('file', blob('original')), attributes: attrs('file') };

describe('passive dirty counts', () => {
  it('compares detached HEAD to the index and reads the file without rewriting it', async () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, 'original');
    const git = gitEvidence(tracked);
    expect(await count()).toBe(0);
    expect(git.mock.calls.map(([, args]) => args)).toEqual([
      ['rev-parse', '--show-object-format'], ['ls-files', '--stage', '-v', '-z'],
      ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--name-status', '-z', head, '--'],
      ['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z'],
      ['check-attr', '-z', '--stdin', 'text', 'eol', 'filter', 'ident', 'working-tree-encoding'],
      ['config', '--bool-or-str', '--get', 'core.autocrlf'], ['config', '--bool-or-str', '--get', 'core.fileMode'],
      ['ls-files', '--stage', '-v', '-z'],
    ]);
    expect(git.mock.calls.find(([, args]) => args[0] === 'check-attr')?.[3]).toBe('file\0');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(root)).toEqual(['file']);
  });

  it('counts edits and missing files once each while skipping assume-unchanged and skip-worktree entries', async () => {
    fs.writeFileSync(path.join(root, 'file'), 'edited');
    const oid = blob('original');
    gitEvidence({
      index: tracked.index + entry('gone', oid) + entry('sparse', oid, '100644', 0, 'S') + entry('ignored', oid, '100644', 0, 'h'),
      attributes: tracked.attributes + attrs('gone'),
    });
    expect(await count()).toBe(2);
  });

  it('counts staged rename destinations once and a deletion plus replacement twice', async () => {
    gitEvidence({
      index: entry('new', blob('staged')), staged: 'R100\0old\0new\0D\0gone\0',
      untracked: 'gone\0other/\0',
    });
    expect(await count()).toBe(4);
  });

  it('expands config directories, filters owned files and preserves user additions on an unborn branch', async () => {
    fs.mkdirSync(path.join(root, '.github'));
    fs.writeFileSync(path.join(root, '.github', 'mcp.json'), '{}');
    fs.writeFileSync(path.join(root, '.mcp.json'), '{"user":true}');
    const git = gitEvidence({ untracked: '.github/\0.mcp.json\0', expanded: '.github/mcp.json\0.github/a\0.github/b\0' });
    expect(await count(null)).toBe(3);
    expect(git.mock.calls.find(([, args]) => args[0] === 'diff')?.[1]).toEqual([
      'diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--name-status', '-z', '--',
    ]);
  });

  it('inspects delivered files even if Git hides them, without double-counting listed files', async () => {
    for (const file of ['AGENTS.md', 'CLAUDE.md']) receipts.set(file, { kind: 'exact', sha256: delivery.sha256('sent') });
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'sent');
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'edited');
    gitEvidence({ untracked: 'AGENTS.md\0' });
    expect(await count()).toBe(1);
  });

  it('compares staged and working config against the committed blob', async () => {
    const original = '{"user":1}';
    const oid = blob(original);
    fs.writeFileSync(path.join(root, '.mcp.json'), '{"user":1,"mcpServers":{}}');
    gitEvidence({
      index: entry('.mcp.json', oid), attributes: attrs('.mcp.json'),
      tree: `100644 blob ${oid}\t.mcp.json\0`, blobs: { [oid]: original },
    });
    expect(await count()).toBe(0);
  });

  it('counts a tracked config replaced with a directory as work', async () => {
    fs.mkdirSync(path.join(root, '.mcp.json'));
    gitEvidence({ index: entry('.mcp.json', blob('{}')), attributes: attrs('.mcp.json') });
    expect(await count()).toBe(1);
  });
});

describe('generated and delivered evidence', () => {
  const file = 'AGENTS.md';
  const oid = blob('base');
  const tree = `100644 blob ${oid}\t${file}\0`;

  it.each(['H', 'h'])('trusts an exact match to the index only when unflagged (%s)', async (flag) => {
    receipts.set(file, { kind: 'exact', sha256: delivery.sha256('sent') });
    fs.writeFileSync(path.join(root, file), 'base');
    gitEvidence({
      index: entry(file, oid, '100644', 0, flag), tree, blobs: { [oid]: 'base' },
      attributes: attrs(file, 'filter', 'custom'),
    });
    expect(await count()).toBe(flag === 'H' ? 0 : 1);
  });

  it('counts both deletion and replacement of a delivered file, even when the replacement matches', async () => {
    receipts.set(file, { kind: 'exact', sha256: delivery.sha256('sent') });
    fs.writeFileSync(path.join(root, file), 'sent');
    gitEvidence({ staged: 'D\0AGENTS.md\0', untracked: 'AGENTS.md\0' });
    expect(await count()).toBe(2);
  });

  it('keeps a user edit staged under a restored config', async () => {
    const base = blob('{}');
    const edited = '{"user":true}';
    fs.writeFileSync(path.join(root, '.mcp.json'), '{}');
    gitEvidence({
      index: entry('.mcp.json', blob(edited)), staged: 'M\0.mcp.json\0', attributes: attrs('.mcp.json'),
      tree: `100644 blob ${base}\t.mcp.json\0`, blobs: { [base]: '{}', [blob(edited)]: edited },
    });
    expect(await count()).toBe(1);
  });

  it('counts an oversized committed blob as work instead of discarding the comparison', async () => {
    receipts.set(file, { kind: 'exact', sha256: delivery.sha256('sent') });
    fs.writeFileSync(path.join(root, file), 'changed');
    gitEvidence({
      index: entry(file, oid), tree, attributes: attrs(file),
      blobs: { [oid]: new ReadOnlyGitError('ERR_CHILD_PROCESS_STDIO_MAXBUFFER', '') },
    });
    expect(await count()).toBe(1);
  });
});

describe('file and transform evidence', () => {
  it.each(['filter', 'ident', 'working-tree-encoding'])('refuses %s transforms before reading the file', async (key) => {
    gitEvidence({ ...tracked, attributes: attrs('file', key, 'set') });
    await expect(count()).rejects.toBeInstanceOf(HelperTransformUnavailable);
  });

  it('normalizes only CRLF pairs in explicit text while preserving non-UTF8 bytes', async () => {
    fs.writeFileSync(path.join(root, 'file'), Buffer.from([255, 13, 10, 13]));
    gitEvidence({
      format: 'sha256', index: entry('file', blob(Buffer.from([255, 10, 13]), 'sha256')),
      attributes: attrs('file', 'text', 'set'),
    });
    expect(await count()).toBe(0);
  });

  it('does not normalize binary content under autocrlf', async () => {
    fs.writeFileSync(path.join(root, 'file'), 'a\0\r\n');
    gitEvidence({ index: entry('file', blob('a\0\n')), attributes: attrs('file'), crlf: 'true' });
    expect(await count()).toBe(1);
  });

  it.each([
    [attrs('file', 'text', 'unset'), 'true', 1],
    [attrs('file', 'eol', 'lf'), 'false', 0],
    [attrs('file', 'text', 'auto'), 'false', 0],
    [attrs('file'), 'input', 0],
  ] as const)('compares CRLF under attributes %j and autocrlf=%s', async (attributes, crlf, expected) => {
    fs.writeFileSync(path.join(root, 'file'), 'a\r\n');
    gitEvidence({ index: entry('file', blob('a\n')), attributes, crlf });
    expect(await count()).toBe(expected);
  });

  it('refuses missing attribute evidence even for a missing file', async () => {
    gitEvidence({ index: tracked.index });
    await expect(count()).rejects.toBeInstanceOf(HelperTransformUnavailable);
  });

  it.each([undefined, 'false'])('honors core.fileMode=%s when only the executable bit differs', async (fileMode) => {
    fs.writeFileSync(path.join(root, 'file'), 'original', { mode: 0o644 });
    gitEvidence({ ...tracked, index: entry('file', blob('original'), '100755'), fileMode });
    expect(await count()).toBe(fileMode === 'false' ? 0 : 1);
  });
});

describe('unavailable or revoked evidence', () => {
  it('stops on revocation immediately after an asynchronous read', async () => {
    const git = gitEvidence({});
    await expect(readOnlyHelperDirty(root, head, () => false)).rejects.toThrow('revoked');
    expect(git).toHaveBeenCalledTimes(1);
  });

  it('does not query config after losing authority during a receipt read', async () => {
    const git = gitEvidence({});
    await expect(readOnlyHelperDirty(root, head, () => !vi.mocked(delivery.readDeliveredFiles).mock.calls.length))
      .rejects.toThrow('revoked');
    expect(git.mock.calls.some(([, args]) => args[0] === 'config')).toBe(false);
  });

  it('does not read a second file or recheck the index after revocation during a file read', async () => {
    const read = vi.spyOn(worktree, 'readOnlyWorktreeFile');
    const git = gitEvidence({ index: tracked.index + entry('next', head), attributes: tracked.attributes + attrs('next') });
    await expect(readOnlyHelperDirty(root, head, () => !read.mock.calls.length)).rejects.toThrow('revoked');
    expect(read).toHaveBeenCalledTimes(1);
    expect(git.mock.calls.filter(([, args]) => args.includes('--stage'))).toHaveLength(1);
  });

  it('stops before the next Git command when authorization expires during a blob read', async () => {
    const oid = blob('{}');
    const git = gitEvidence({
      untracked: '.mcp.json\0', tree: `100644 blob ${oid}\t.mcp.json\0`, blobs: { [oid]: '{}' },
    });
    const authorized = () => !git.mock.calls.some(([, args]) => args[0] === 'cat-file');
    await expect(readOnlyHelperDirty(root, head, authorized)).rejects.toThrow('revoked');
    expect(git.mock.lastCall?.[1]).toEqual(['cat-file', 'blob', oid]);
  });

  it('admits 2,000 paths and refuses an additional staged path', async () => {
    const data = { untracked: Array.from({ length: 2000 }, (_, i) => `new-${i}\0`).join(''), staged: '' };
    gitEvidence(data);
    expect(await count()).toBe(2000);
    data.staged = 'D\0old\0';
    await expect(count()).rejects.toThrow('Helper work read limit');
  });

  it('refuses an ordinary file over one MiB', async () => {
    fs.writeFileSync(path.join(root, 'file'), Buffer.alloc(1024 * 1024 + 1));
    gitEvidence(tracked);
    await expect(count()).rejects.toThrow('Helper file unavailable');
  });

  it('shares the 32 MiB budget across worktree and blob reads, including the last byte', async () => {
    // Reuse one buffer to exercise the limit without writing a large fixture.
    const bytes = Buffer.alloc(1024 * 1024);
    const oid = blob(bytes);
    vi.spyOn(worktree, 'readOnlyWorktreeFile').mockResolvedValue({ state: 'ok', bytes, mode: '100644' });
    const paths = Array.from({ length: 31 }, (_, i) => 'file-' + i);
    receipts.set('AGENTS.md', { kind: 'exact', sha256: delivery.sha256(bytes) });
    const data = {
      index: paths.map((file) => entry(file, oid)).join('') + entry('AGENTS.md', blob('')),
      attributes: paths.map((file) => attrs(file)).join('') + attrs('AGENTS.md'),
      tree: `100644 blob ${blob('')}\tAGENTS.md\0`, blobs: { [blob('')]: '', [blob('x')]: 'x' },
    };
    gitEvidence(data);
    expect(await count()).toBe(0);
    data.index = paths.map((file) => entry(file, oid)).join('') + entry('AGENTS.md', blob('x'));
    data.tree = `100644 blob ${blob('x')}\tAGENTS.md\0`;
    await expect(count()).rejects.toThrow('Helper comparison read limit');
  });

  it.each([
    [{ format: 'md5' }, 'Unsupported object format'],
    [{ index: 'broken\0' }, 'Index unavailable'],
    [{ staged: 'R100\0old\0' }, 'Staged evidence unavailable'],
    [{ staged: 'Z\0file\0' }, 'Staged evidence unavailable'],
    [{ ...tracked, attributes: 'file\0text\0' }, 'Attributes unavailable'],
    [{ ...tracked, attributes: 'file\0text\0set\0trailing' }, 'Attributes unavailable'],
    [{ index: entry('submodule', head, '160000') }, 'Helper index entry unavailable'],
    [{ index: entry('conflict', head, '100644', 2) }, 'Helper index entry unavailable'],
    [{ crlf: 'invalid' }, 'Line ending setting unavailable'],
    [{ fileMode: 'input' }, 'File mode setting unavailable'],
    [{ secondIndex: tracked.index }, 'Index changed during read'],
    [{ untracked: '.mcp.json\0', tree: '160000 commit invalid\0' }, 'Committed generated file unavailable'],
  ] as const)('rejects inconclusive evidence %j with %s', async (data, reason) => {
    gitEvidence(data);
    await expect(count()).rejects.toThrow(reason);
  });

  it('propagates Git config failures other than missing values', async () => {
    const error = new ReadOnlyGitError(128, 'sensitive path');
    gitEvidence({ crlf: error });
    await expect(count()).rejects.toBe(error);
  });
});
