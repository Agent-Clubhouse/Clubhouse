import * as fs from 'node:fs';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { appLog } from '../log-service';
import { withRemoteManagementAuthority } from '../remote-management-authority';
import {
  ANTIGRAVITY_BLOCK_BEGIN as begin, ANTIGRAVITY_BLOCK_END as end,
  antigravityInstructionsTooLargeMessage, antigravityPlainResults, commitAntigravityInstructions,
  evaluateAntigravityInstructionsBudget, parseAntigravityInstructions, planAntigravityInstructions,
  removeAntigravityInstructionsBlock, writeAntigravityInstructionsFile,
} from './antigravity-instructions';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs/promises', async (original) => ({ ...await original<typeof import('fs/promises')>() }));

const atLimit = 'é'.repeat(12_000);
const fits = 'within_per_file_limit_aggregate_unverified';
const changed = { code: 'antigravity_instructions_changed' };
const unsafe = { code: 'antigravity_instructions_unsafe' };
const posix = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('Antigravity legacy markers', () => {
  it.each(['\n', '\r\n'])('splits whole lines with %j endings without decoding outside bytes', (eol) => {
    const before = Buffer.from([0xff, 0x0a]);
    const after = Buffer.from('tail');
    const file = Buffer.concat([before, Buffer.from([begin, 'rules', end, ''].join(eol)), after]);
    expect(parseAntigravityInstructions(file)).toEqual({ before, after, hasBlock: true });
    expect(parseAntigravityInstructions(Buffer.from(begin + eol + end))).toEqual({
      before: Buffer.alloc(0), after: Buffer.alloc(0), hasBlock: true,
    });
  });

  it('ignores inline examples', () => {
    const file = Buffer.from('Example ' + begin + '\n  ' + end);
    expect(parseAntigravityInstructions(file)).toEqual({ before: file, after: Buffer.alloc(0), hasBlock: false });
  });

  it.each([
    begin, end, [end, begin].join('\n'), [begin, begin, end].join('\n'), [begin, end, end].join('\n'),
    begin + ' changed\n' + end, begin + '\n' + end.slice(0, -2), begin + '\rnot LF\n' + end,
  ])('refuses ambiguous or edited markers %#', (text) => {
    expect(() => parseAntigravityInstructions(Buffer.from(text))).toThrow(expect.objectContaining({ code: 'antigravity_instructions_markers' }));
  });
});

describe('instruction delivery', () => {
  let root: string, work: string, file: string;
  const read = () => fs.readFileSync(file, 'utf8');
  const seed = (text: string) => fs.writeFileSync(file, text);
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-instructions-')));
    work = path.join(root, 'agent');
    fs.mkdirSync(work);
    file = path.join(work, 'AGENTS.md');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTestTempDirSync(root);
  });

  it('previews the exact UTF-8 boundary and refuses oversized starts without truncation', async () => {
    const contributions = [{ source: 'block' as const, id: 'x', name: 'Rules', bytes: 24_000 }];
    expect(evaluateAntigravityInstructionsBudget(atLimit, contributions, { estimated: true })).toEqual({
      file: 'AGENTS.md', bytes: 24_000, maxBytes: 24_000, remainingBytes: 0, estimated: true, fits: true, status: fits, contributions,
    });
    expect(evaluateAntigravityInstructionsBudget(atLimit + '!')).toMatchObject({
      bytes: 24_001, remainingBytes: -1, estimated: false, fits: false, status: 'exceeds_per_file_limit',
    });
    expect(antigravityInstructionsTooLargeMessage(24_001, 'save')).toContain('Nothing was saved');
    seed('original');
    await expect(planAntigravityInstructions(work, atLimit + '!')).rejects.toMatchObject({
      code: 'antigravity_instructions_too_large', message: expect.stringMatching(/24,001.*24,000.*did not start/),
    });
    expect(read()).toBe('original');
    const plan = await planAntigravityInstructions(work, atLimit);
    expect(plan.receipt).toEqual({ file: 'AGENTS.md', bytes: 24_000, maxBytes: 24_000, status: fits });
    expect(read()).toBe('original');
    await commitAntigravityInstructions(plan);
    expect(read()).toBe(atLimit);
  });

  it('replaces the whole managed file, even if its old markers were damaged', async () => {
    const prior = 'preamble\n' + begin;
    seed(prior);
    const plan = await planAntigravityInstructions(work, 'new\n');
    expect(plan).toMatchObject({ file, expected: Buffer.from(prior), write: Buffer.from('new\n') });
    expect(read()).toBe(prior);
    await commitAntigravityInstructions(plan);
    expect(read()).toBe('new\n');
    expect(fs.readdirSync(work)).toEqual(['AGENTS.md']);
    const same = await planAntigravityInstructions(work, 'new\n');
    expect(same.write).toBeNull();
    seed('edit');
    await expect(commitAntigravityInstructions(same)).rejects.toMatchObject(changed);
    expect(read()).toBe('edit');
  });

  it('does not create empty instructions and refuses an unexpected file at commit', async () => {
    const empty = await planAntigravityInstructions(work, '');
    expect(empty.write).toBeNull();
    await commitAntigravityInstructions(empty);
    expect(fs.existsSync(file)).toBe(false);
    const plan = await planAntigravityInstructions(work, 'rules');
    expect(plan.expected).toBeNull();
    seed('new user file');
    await expect(commitAntigravityInstructions(plan)).rejects.toMatchObject(changed);
    expect(read()).toBe('new user file');
  });

  it('leaves a directory in place across delivery, cleanup and preview', async () => {
    fs.mkdirSync(file);
    const open = vi.spyOn(fsp, 'open');
    await expect(planAntigravityInstructions(work, 'rules')).rejects.toMatchObject(unsafe);
    const tracked = vi.fn();
    await removeAntigravityInstructionsBlock(work, tracked);
    expect(tracked).not.toHaveBeenCalled();
    expect(await antigravityPlainResults(work)).toBeNull();
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses an identity swap before open even when both files have identical contents', async () => {
    seed('same');
    const open = fsp.open;
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (...args) => {
      fs.renameSync(file, file + '.orig');
      seed('same');
      return open(...args);
    });
    await expect(planAntigravityInstructions(work, 'new')).rejects.toMatchObject(unsafe);
    expect(read()).toBe('same');
  });

  it('treats a disappearing file as unsafe but propagates unexpected read failures', async () => {
    seed('original');
    const open = vi.spyOn(fsp, 'open');
    for (const code of ['ENOENT', 'ELOOP', 'EISDIR']) {
      open.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      await expect(planAntigravityInstructions(work, 'new')).rejects.toMatchObject(unsafe);
    }
    open.mockRejectedValue(new Error('disk failure'));
    await expect(antigravityPlainResults(work)).rejects.toThrow('disk failure');
    await expect(removeAntigravityInstructionsBlock(work, async () => false)).rejects.toThrow('disk failure');
    expect(read()).toBe('original');
  });

  it.runIf(posix)('refuses a symlink substituted between plan and commit without touching its target', async () => {
    const outside = path.join(root, 'outside');
    seed('original');
    const plan = await planAntigravityInstructions(work, 'new');
    fs.renameSync(file, outside);
    fs.symlinkSync(outside, file);
    await expect(commitAntigravityInstructions(plan)).rejects.toMatchObject(unsafe);
    await expect(planAntigravityInstructions(work, 'new')).rejects.toMatchObject(unsafe);
    await removeAntigravityInstructionsBlock(work, async () => false);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, 'utf8')).toBe('original');
  });

  it.runIf(posix)('retains the prior file mode on replacement', async () => {
    seed('old');
    fs.chmodSync(file, 0o640);
    const open = vi.spyOn(fsp, 'open');
    await commitAntigravityInstructions(await planAntigravityInstructions(work, 'new'));
    for (const [, flags] of open.mock.calls) {
      expect(Number(flags) & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    }
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  it('stages exclusively and rechecks the original after staging, preserving a concurrent edit', async () => {
    seed('old');
    const write = fsp.writeFile;
    const stage = vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(...args);
      seed('edited');
    });
    await expect(writeAntigravityInstructionsFile(work, Buffer.from('old'), Buffer.from('plain'))).rejects.toMatchObject(changed);
    expect(stage).toHaveBeenCalledWith(expect.any(String), Buffer.from('plain'), expect.objectContaining({ flag: 'wx' }));
    expect(read()).toBe('edited');
    expect(fs.readdirSync(work)).toEqual(['AGENTS.md']);
  });

  it('honors revocation before deletion and between staging and rename', async () => {
    seed('old');
    const deny = () => { throw new Error('revoked'); };
    await expect(withRemoteManagementAuthority(deny, () => removeAntigravityInstructionsBlock(work, async () => false)))
      .rejects.toThrow('revoked');
    const plan = await planAntigravityInstructions(work, 'replacement');
    const whileUnstaged = () => {
      if (fs.readdirSync(work).some(name => name.endsWith('.tmp'))) deny();
    };
    await expect(withRemoteManagementAuthority(whileUnstaged, () => commitAntigravityInstructions(plan))).rejects.toThrow('revoked');
    expect(read()).toBe('old');
    expect(fs.readdirSync(work)).toEqual(['AGENTS.md']);
  });

  it('serializes commits to one file and admits the next writer after a failed check', async () => {
    const first = await planAntigravityInstructions(work, 'first');
    const second = await planAntigravityInstructions(work, 'second');
    let fail!: (error: Error) => void;
    const blocked = new Promise<never>((_, reject) => { fail = reject; });
    const checks = vi.spyOn(fsp, 'lstat').mockReturnValueOnce(blocked);
    const writers = Promise.allSettled([commitAntigravityInstructions(first), commitAntigravityInstructions(second)]);
    await setImmediate(); // Let both writers reach the lock while the first check is held.
    const started = checks.mock.calls.length;
    fail(new Error('disk failure'));
    expect(await writers).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ message: 'disk failure' }) },
      { status: 'fulfilled', value: undefined },
    ]);
    expect(started).toBe(1);
    expect(read()).toBe('second');
  });

  it('cleans up the staged file and propagates a failed rename', async () => {
    seed('old');
    const plan = await planAntigravityInstructions(work, 'new');
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(commitAntigravityInstructions(plan)).rejects.toThrow('rename failed');
    expect(fs.readdirSync(work)).toEqual(['AGENTS.md']);
    expect(read()).toBe('old');
    await commitAntigravityInstructions(plan);
    expect(read()).toBe('new');
  });

  it.each([true, null])('strips only the block when tracking is %s and offers a separate plain conversion', async (tracked) => {
    const current = ['before', begin, 'keep this', end, 'after'].join('\r\n');
    seed(current);
    const outside = Buffer.from('before\r\nafter');
    expect(await antigravityPlainResults(work)).toEqual({
      current: Buffer.from(current), outside, unwrapped: Buffer.from('before\r\nkeep this\r\nafter'),
    });
    expect(read()).toBe(current);
    const isTracked = vi.fn().mockResolvedValue(tracked);
    await removeAntigravityInstructionsBlock(work, isTracked);
    expect(isTracked).toHaveBeenCalledWith('AGENTS.md');
    expect(fs.readFileSync(file)).toEqual(outside);
    expect(await antigravityPlainResults(work)).toBeNull();
  });

  it('retains inline marker examples during conversion and avoids rewriting tracked text with no block', async () => {
    const body = 'Example ' + end + '\n';
    seed(begin + '\n' + body + end);
    const result = await antigravityPlainResults(work);
    expect(result?.unwrapped).toEqual(Buffer.from(body));
    await writeAntigravityInstructionsFile(work, result!.current, result!.unwrapped);
    const rename = vi.spyOn(fsp, 'rename');
    await removeAntigravityInstructionsBlock(work, async () => true);
    expect(rename).not.toHaveBeenCalled();
    expect(read()).toBe(body);
  });

  it('warns and preserves ambiguous tracked text but removes stale untracked instructions', async () => {
    seed(begin);
    expect(await antigravityPlainResults(work)).toBeNull();
    await removeAntigravityInstructionsBlock(work, async () => true);
    expect(read()).toBe(begin);
    expect(appLog).toHaveBeenCalledWith('core:managed', 'warn', expect.any(String), { meta: { code: 'antigravity_instructions_markers' } });
    await removeAntigravityInstructionsBlock(work, async () => false);
    expect(fs.existsSync(file)).toBe(false);
    expect(await antigravityPlainResults(work)).toBeNull();
  });

  it('preserves an edit made during tracking lookup and rejects stale plain conversion bytes', async () => {
    seed('initial');
    await expect(removeAntigravityInstructionsBlock(work, async () => {
      seed('edited');
      return false;
    })).rejects.toMatchObject(changed);
    await expect(writeAntigravityInstructionsFile(work, Buffer.from('initial'), Buffer.from('plain'))).rejects.toMatchObject(changed);
    expect(read()).toBe('edited');
  });
});
