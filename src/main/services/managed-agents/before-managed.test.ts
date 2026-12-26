import * as fs from 'node:fs';
import { writeFile } from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as atomicFile from '../../util/atomic-file';
import type { OrchestratorProvider } from '../../orchestrators/types';
import {
  backupInstructions, beforeManagedDir, clearAwaitingFirstStart, clearPendingSwitch, discardBackup,
  keepInstructionsAtFirstStart, markAwaitingFirstStart, readPendingSwitch, writePendingSwitch,
} from './before-managed';

vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof fs.promises>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});
vi.mock('./state-store', () => ({ managedStateDir: () => root }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

let root: string;
let dir: string;
const id = 'agent';
const agent = { id, name: id, color: 'blue', createdAt: '2026-01-01', worktreePath: '/work' };
const readInstructions = vi.fn<OrchestratorProvider['readInstructions']>();
const provider = { conventions: { legacyInstructionsFile: 'CLAUDE.md' }, readInstructions } as unknown as OrchestratorProvider;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'before-managed-')));
  dir = path.join(root, 'before-managed', id);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(writeFile).mockReset();
  readInstructions.mockReset();
  removeTestTempDirSync(root);
});

describe('before-managed backups', () => {
  it('keeps the original bytes and rolls back just the copy from this switch', async () => {
    const bytes = Buffer.from([0xff, 0, 0x41]);
    expect(beforeManagedDir(id)).toBe(dir);
    expect(await backupInstructions(id, 'nested/CLAUDE.md', bytes)).toBe('CLAUDE.md');
    const second = await backupInstructions(id, 'CLAUDE.md', 'next');
    expect(second).toMatch(/^CLAUDE\.md\.\d+$/);
    await discardBackup(id, second);
    expect(fs.readdirSync(dir)).toEqual(['CLAUDE.md']);
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'))).toEqual(bytes);
    await discardBackup(id, 'CLAUDE.md');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('saves a late edit once before managed delivery takes over', async () => {
    const backup = await backupInstructions(id, 'CLAUDE.md', 'original');
    await markAwaitingFirstStart(id, backup);
    readInstructions.mockResolvedValue('late edit');
    await keepInstructionsAtFirstStart(agent, provider);
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.first-start.md'), 'utf8')).toBe('late edit');
    await keepInstructionsAtFirstStart(agent, provider);
    expect(readInstructions).toHaveBeenCalledExactlyOnceWith(agent.worktreePath);
  });
});

describe('pending switch recovery', () => {
  it('preserves the old journal if publication fails and clears it after a successful retry', async () => {
    const initial = { startedAt: '2026-01-02', parts: ['one'] };
    const updated = { ...initial, parts: ['one', 'two'] };
    const writes = vi.spyOn(atomicFile, 'replaceFile');
    try {
      expect(await readPendingSwitch(id)).toBeNull();
      await writePendingSwitch(id, initial);
      expect(await readPendingSwitch(id)).toEqual(initial);

      const failure = Object.assign(new Error('rename failed'), { code: 'EIO' });
      vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure);
      await expect(writePendingSwitch(id, updated)).rejects.toBe(failure);
      expect(await readPendingSwitch(id)).toEqual(initial);
      expect(fs.readdirSync(dir)).toEqual(['.switch-pending.json']);

      await writePendingSwitch(id, updated);
      expect(await readPendingSwitch(id)).toEqual(updated);
      await clearPendingSwitch(id);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      // Drain staging writes even if the caller regresses and returns before publication.
      await Promise.allSettled(writes.mock.results.map((result) => result.value));
    }
  });

  it('distinguishes a torn journal from an absent one and recovers only string part IDs', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const journal = path.join(dir, '.switch-pending.json');
    fs.writeFileSync(journal, '{');
    expect(await readPendingSwitch(id)).toEqual({ startedAt: '', parts: [] });
    fs.writeFileSync(journal, '{"startedAt":42,"parts":[false,"valid",{"id":"other"}]}');
    expect(await readPendingSwitch(id)).toEqual({ startedAt: '', parts: ['valid'] });
    await backupInstructions(id, 'saved', 'prior');
    await clearPendingSwitch(id);
    expect(fs.readdirSync(dir)).toEqual(['saved']);
  });
});

describe('exclusive backup allocation', () => {
  it('skips empty input and uses a safe fallback for unnamed instructions', async () => {
    expect(await backupInstructions(id, '', Buffer.alloc(0))).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
    expect(await backupInstructions(id, '', 'keep')).toBe('instructions.md');
  });

  it('uses the last bounded candidate and never retries past it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    const collision = Object.assign(new Error('taken'), { code: 'EEXIST' });
    const write = vi.mocked(writeFile);
    for (let n = 0; n < 99; n++) write.mockRejectedValueOnce(collision);
    expect(await backupInstructions(id, 'CLAUDE.md', 'last')).toBe('CLAUDE.md.1234-99');
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.md.1234-99'), 'utf8')).toBe('last');

    write.mockClear().mockRejectedValue(collision);
    await expect(backupInstructions(id, 'CLAUDE.md', 'overflow')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(write).toHaveBeenCalledTimes(100);
  });
});

describe('first managed start', () => {
  const marker = '.awaiting-first-start';

  it('uses the suffixed copy from this switch and leaves both backups intact', async () => {
    await backupInstructions(id, 'CLAUDE.md', 'old');
    const current = await backupInstructions(id, 'CLAUDE.md', 'current');
    await markAwaitingFirstStart(id, current);
    readInstructions.mockResolvedValue('current');
    await keepInstructionsAtFirstStart(agent, provider);
    expect(fs.readdirSync(dir).sort()).toEqual(['CLAUDE.md', current]);
  });

  it.each(['2026-01-01', '{"backup":"../outside"}'])('falls back to the plain backup for marker %s', async (text) => {
    await backupInstructions(id, 'CLAUDE.md', 'same');
    fs.writeFileSync(path.join(dir, marker), text);
    fs.writeFileSync(path.join(dir, '..', 'outside'), 'different');
    readInstructions.mockResolvedValue('same');
    await keepInstructionsAtFirstStart(agent, provider);
    expect(fs.readdirSync(dir)).toEqual(['CLAUDE.md']);
  });

  it('keeps the marker on storage failure and retries without overwriting a prior late edit', async () => {
    await markAwaitingFirstStart(id);
    await backupInstructions(id, 'CLAUDE.first-start.md', 'old');
    readInstructions.mockResolvedValue('late');
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    vi.mocked(writeFile).mockRejectedValueOnce(failure);
    await expect(keepInstructionsAtFirstStart(agent, provider)).rejects.toBe(failure);
    expect(fs.existsSync(path.join(dir, marker))).toBe(true);

    await keepInstructionsAtFirstStart(agent, provider);
    const [original, copy] = fs.readdirSync(dir).sort();
    expect(copy).toMatch(/^CLAUDE\.first-start\.md\.\d+$/);
    expect(fs.readFileSync(path.join(dir, original), 'utf8')).toBe('old');
    expect(fs.readFileSync(path.join(dir, copy), 'utf8')).toBe('late');
  });

  it('consumes the marker without creating an empty backup when the file disappeared', async () => {
    await backupInstructions(id, 'CLAUDE.md', 'original');
    await markAwaitingFirstStart(id);
    readInstructions.mockRejectedValue(new Error('missing'));
    await keepInstructionsAtFirstStart(agent, provider);
    expect(fs.readdirSync(dir)).toEqual(['CLAUDE.md']);
  });

  it('defers without a worktree and never delivers a rolled-back switch', async () => {
    await markAwaitingFirstStart(id);
    await keepInstructionsAtFirstStart({ ...agent, worktreePath: undefined }, provider);
    expect(fs.existsSync(path.join(dir, marker))).toBe(true);
    await clearAwaitingFirstStart(id);
    await keepInstructionsAtFirstStart(agent, provider);
    expect(readInstructions).not.toHaveBeenCalled();
    await discardBackup(id, null);
    expect(fs.existsSync(dir)).toBe(false);
  });
});
