import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    stat: vi.fn(async () => ({ isFile: () => false, mode: 0o644 })),
    readFile: vi.fn(async () => ''),
    writeFile: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    rm: vi.fn(async () => {}),
    copyFile: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
  });
});

import * as fsp from 'fs/promises';
import { addExclusions, removeExclusions, replaceExclusions } from './git-exclude-manager';
import { _setRenameSleepForTesting } from '../util/atomic-file';

function normalizedPath(value: unknown): string {
  return String(value).replace(/\\/g, '/');
}

describe('git-exclude-manager', () => {
  let restoreSleep: () => void;
  beforeEach(() => {
    restoreSleep = _setRenameSleepForTesting(async () => {});
    vi.clearAllMocks();
    vi.mocked(fsp.stat).mockResolvedValue({ isFile: () => false, mode: 0o644 } as Awaited<ReturnType<typeof fsp.stat>>);
  });

  afterEach(() => { restoreSleep(); });

  const written = (call = 0) => vi.mocked(fsp.writeFile).mock.calls[call][1] as string;

  describe('addExclusions', () => {
    it('adds the patterns in a block of their own, one pattern per line', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('');

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md', '.mcp.json']);

      expect(fsp.writeFile).toHaveBeenCalledTimes(1);
      expect(written()).toBe('# >>> clubhouse-mode\nCLAUDE.md\n.mcp.json\n# <<< clubhouse-mode\n');
      expect(fsp.rename).toHaveBeenCalledTimes(1);
      const [tempPath, excludePath] = vi.mocked(fsp.rename).mock.calls[0];
      expect(normalizedPath(tempPath)).toContain('.tmp-');
      expect(normalizedPath(excludePath)).toContain('.git/info/exclude');
    });

    it('appends to existing exclude file content', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# existing\n*.log\n');

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md']);

      expect(written()).toBe('# existing\n*.log\n# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\n');
    });

    it('keeps what the block lists and adds only new patterns', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\n');

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md', '.mcp.json']);

      expect(written()).toBe('# >>> clubhouse-mode\nCLAUDE.md\n.mcp.json\n# <<< clubhouse-mode\n');
    });

    it('does nothing when all patterns already present', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\n');

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md']);

      expect(fsp.writeFile).not.toHaveBeenCalled();
    });

    it('replaces lines in the old trailing-tag format, which git never matched', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('*.log\nCLAUDE.md # clubhouse-mode\nkeep # other\n');

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md']);

      expect(written()).toBe('*.log\n# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\nkeep # other\n');
    });

    it('creates info directory if needed', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md']);

      expect(fsp.mkdir).toHaveBeenCalled();
    });

    it('serializes concurrent additions for the same project', async () => {
      let excludeContent = '';
      const tempFiles = new Map<string, string>();
      vi.mocked(fsp.readFile).mockImplementation(async (filePath) => {
        const file = String(filePath);
        return tempFiles.get(file) ?? excludeContent;
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (filePath, content) => {
        tempFiles.set(String(filePath), String(content));
      });
      vi.mocked(fsp.rename).mockImplementation(async (oldPath, newPath) => {
        excludeContent = tempFiles.get(String(oldPath)) ?? '';
        tempFiles.delete(String(oldPath));
        expect(normalizedPath(newPath)).toContain('.git/info/exclude');
      });

      await Promise.all([
        addExclusions('/project', 'first', ['first.txt']),
        addExclusions('/project', 'second', ['second.txt']),
      ]);

      expect(excludeContent).toBe('# >>> first\nfirst.txt\n# <<< first\n# >>> second\nsecond.txt\n# <<< second\n');
    });

    it.runIf(process.platform === 'win32')('tries a refused rename again and never removes the exclude file first', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('');
      vi.mocked(fsp.rename).mockRejectedValueOnce(Object.assign(new Error('EPERM'), { code: 'EPERM' }));

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md']);

      expect(fsp.rename).toHaveBeenCalledTimes(2);
      expect(fsp.rm).not.toHaveBeenCalled();
    });

    it('copies over the exclude file when a rename keeps being refused, then removes the temporary file', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('');
      vi.mocked(fsp.rename).mockRejectedValue(Object.assign(new Error('EEXIST'), { code: 'EEXIST' }));

      await addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md']);

      expect(fsp.copyFile).toHaveBeenCalledTimes(1);
      const [from, to] = vi.mocked(fsp.copyFile).mock.calls[0];
      expect(normalizedPath(to)).toMatch(/\.git\/info\/exclude$/);
      expect(normalizedPath(from)).toContain('.git/info/.exclude.tmp-');
      expect(fsp.open).toHaveBeenCalledTimes(1); expect(fsp.writeFile).toHaveBeenCalledTimes(1);
      expect(fsp.rm).toHaveBeenCalledExactlyOnceWith(from, { force: true });
      vi.mocked(fsp.rename).mockResolvedValue(undefined);
    });

    it('keeps the temporary file, with the whole content, when nothing can replace the exclude file', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('');
      const failure = Object.assign(new Error('rename refused'), { code: 'EEXIST' });
      vi.mocked(fsp.rename).mockRejectedValue(failure);
      vi.mocked(fsp.copyFile).mockRejectedValueOnce(Object.assign(new Error('copy refused'), { code: 'EACCES' }));

      await expect(addExclusions('/project', 'clubhouse-mode', ['CLAUDE.md'])).rejects.toBe(failure);
      expect(written()).toBe('# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\n');
      const [recovery] = vi.mocked(fsp.copyFile).mock.calls[0];
      expect(fsp.rm).not.toHaveBeenCalledWith(recovery, expect.anything());

      expect(fsp.open).toHaveBeenCalledTimes(1); expect(fsp.writeFile).toHaveBeenCalledTimes(1);
      expect(fsp.rm).not.toHaveBeenCalled();
      vi.mocked(fsp.rename).mockResolvedValue(undefined);
    });

    it('flushes and closes the staging handle before publishing exclude', async () => {
      await addExclusions('/project', 'durable', ['kept']);
      const handle = await vi.mocked(fsp.open).mock.results[0].value;
      expect(fsp.open).toHaveBeenCalledWith(expect.stringContaining('.exclude.tmp-'), 'wx', expect.any(Number));
      expect(vi.mocked(fsp.writeFile).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(handle.sync).mock.invocationCallOrder[0]);
      expect(vi.mocked(handle.sync).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(handle.close).mock.invocationCallOrder[0]);
      expect(vi.mocked(handle.close).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fsp.rename).mock.invocationCallOrder[0]);
    });

    it('does not run the copy fallback for a staging permission failure', async () => {
      const failure = Object.assign(new Error('staging denied'), { code: 'EACCES' });
      vi.mocked(fsp.writeFile).mockRejectedValueOnce(failure);
      await expect(addExclusions('/project', 'durable', ['kept'])).rejects.toBe(failure);
      expect(fsp.rename).not.toHaveBeenCalled(); expect(fsp.copyFile).not.toHaveBeenCalled();
      expect(fsp.rm).toHaveBeenCalledTimes(1);
    });

    it('cleans only its staging file after a non-sharing rename failure and preserves the error', async () => {
      const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      vi.mocked(fsp.rename).mockRejectedValueOnce(failure);
      await expect(addExclusions('/project', 'durable', ['kept'])).rejects.toBe(failure);
      const [staging] = vi.mocked(fsp.rename).mock.calls[0];
      expect(fsp.rm).toHaveBeenCalledExactlyOnceWith(staging, { force: true });
      expect(fsp.copyFile).not.toHaveBeenCalled();
    });

    it('continues a queued write after an earlier write fails', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('');
      vi.mocked(fsp.writeFile)
        .mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
        .mockResolvedValue(undefined);

      const first = addExclusions('/project', 'first', ['first.txt']);
      const second = addExclusions('/project', 'second', ['second.txt']);

      await expect(first).rejects.toThrow('disk full');
      await expect(second).resolves.toBeUndefined();
      expect(fsp.rename).toHaveBeenCalledTimes(1);
    });
  });

  describe('a block whose end line was removed by hand', () => {
    it('takes only the lines up to the next blank line or comment, and keeps the person\'s lines after it', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# >>> clubhouse-managed-claude-code\n/CLAUDE.md\n/.mcp.json\n\n# mine\nsecrets/\n*.log\n');

      await replaceExclusions('/project', 'clubhouse-managed-claude-code', ['/CLAUDE.md']);

      expect(written()).toBe('# >>> clubhouse-managed-claude-code\n/CLAUDE.md\n# <<< clubhouse-managed-claude-code\n\n# mine\nsecrets/\n*.log\n');
    });

    it('stops at the next block\'s start line', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# >>> a\none\n# >>> b\ntwo\n# <<< b\n');

      await removeExclusions('/project', 'a');

      expect(written()).toBe('# >>> b\ntwo\n# <<< b\n');
    });

    it('drops a stray end line whose start was removed, and nothing else', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('mine/\n# <<< a\nalso-mine/\n');

      await removeExclusions('/project', 'a');

      expect(written()).toBe('mine/\nalso-mine/\n');
    });
  });

  describe('removeExclusions', () => {
    it('removes the tag\'s block and its old-format lines, leaving the rest', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(
        '# existing\n*.log\n# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\n.mcp.json # clubhouse-mode\n',
      );

      await removeExclusions('/project', 'clubhouse-mode');

      expect(written()).toBe('# existing\n*.log\n');
    });

    it('handles non-existent exclude file gracefully', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(new Error('ENOENT'));

      await removeExclusions('/project', 'clubhouse-mode');

      expect(fsp.writeFile).not.toHaveBeenCalled();
    });

    it('leaves file clean when all lines are removed', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# >>> clubhouse-mode\nCLAUDE.md\n# <<< clubhouse-mode\n');

      await removeExclusions('/project', 'clubhouse-mode');

      expect(written()).toBe('');
    });
  });

  describe('replaceExclusions', () => {
    // fs is mocked, so the project is only a name.
    const project = 'project';

    it('makes the block exactly the patterns, in place, leaving other lines and tags alone', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue(
        '# existing\n# >>> clubhouse-managed-claude-code\nCLAUDE.md\n.mcp.json\n# <<< clubhouse-managed-claude-code\n# >>> other\nx\n# <<< other\n',
      );

      await replaceExclusions(project, 'clubhouse-managed-claude-code', ['/CLAUDE.md', '.mcp.json']);

      expect(written()).toBe('# existing\n# >>> clubhouse-managed-claude-code\n/CLAUDE.md\n.mcp.json\n# <<< clubhouse-managed-claude-code\n# >>> other\nx\n# <<< other\n');
    });

    it('turns old trailing-tag lines into a block where they were', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('top\n/CLAUDE.md # clubhouse-managed-claude-code\n.mcp.json # clubhouse-managed-claude-code\nbottom\n');

      await replaceExclusions(project, 'clubhouse-managed-claude-code', ['.mcp.json']);

      expect(written()).toBe('top\n# >>> clubhouse-managed-claude-code\n.mcp.json\n# <<< clubhouse-managed-claude-code\nbottom\n');
    });

    it('does not touch a longer tag that starts the same', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# >>> clubhouse-managed-claude-code-extra\na\n# <<< clubhouse-managed-claude-code-extra\n');

      await replaceExclusions(project, 'clubhouse-managed-claude-code', ['b']);

      expect(written()).toBe('# >>> clubhouse-managed-claude-code-extra\na\n# <<< clubhouse-managed-claude-code-extra\n# >>> clubhouse-managed-claude-code\nb\n# <<< clubhouse-managed-claude-code\n');
    });

    it('writes nothing when the file already says it, and keeps other CRLF lines as they are', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('# existing\n# >>> t\n.mcp.json\n# <<< t\n');
      await replaceExclusions(project, 't', ['.mcp.json']);
      expect(fsp.writeFile).not.toHaveBeenCalled();

      vi.mocked(fsp.readFile).mockResolvedValue('# existing\r\n# >>> t\r\n.mcp.json\r\n# <<< t\r\n');
      await replaceExclusions(project, 't', ['.mcp.json', 'x']);
      expect(written()).toBe('# existing\r\n# >>> t\n.mcp.json\nx\n# <<< t\n');
    });

    it('creates the file when there is none, and writes nothing for no patterns', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      await replaceExclusions(project, 't', []);
      expect(fsp.writeFile).not.toHaveBeenCalled();

      await replaceExclusions(project, 't', ['.mcp.json']);
      expect(fsp.mkdir).toHaveBeenCalled();
      expect(written()).toBe('# >>> t\n.mcp.json\n# <<< t\n');
    });
  });
});
