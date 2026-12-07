import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => ({})) },
}));

vi.mock('../services/agent-runtime/chat-files', () => ({
  resolveChatFile: vi.fn(async (_agent: string, candidate: string) => candidate),
  readChatFilePreview: vi.fn(async () => ({ kind: 'text', name: 'scratch.md', size: 7, text: '# Notes' })),
}));

vi.mock('../services/file-service', () => ({
  readTree: vi.fn(async () => [{ name: 'file.ts', type: 'file' }]),
  readFile: vi.fn(async () => 'file content'),
  writeFile: vi.fn(),
  readBinary: vi.fn(async () => 'base64data'),
  mkdir: vi.fn(),
  deleteFile: vi.fn(),
  trash: vi.fn(),
  rename: vi.fn(),
  copy: vi.fn(),
  stat: vi.fn(async () => ({ size: 100, isFile: true })),
}));

vi.mock('../services/search-service', () => ({
  searchFiles: vi.fn(async () => []),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../services/file-watch-service', () => ({
  startWatch: vi.fn(),
  stopWatch: vi.fn(),
}));

vi.mock('../services/path-sandbox', () => ({
  assertAllowedPath: vi.fn(),
}));

vi.mock('./settings-handlers', () => ({
  editorSettings: {
    getSettings: vi.fn(() => ({ editorCommand: 'code', editorName: 'VS Code' })),
  },
}));

vi.mock('child_process', () => ({
  execFile: vi.fn((_cmd: string, _args: string[], cb: (err: Error | null) => void) => { cb(null); }),
}));

import { execFile } from 'child_process';
import { resolveChatFile, readChatFilePreview } from '../services/agent-runtime/chat-files';
import { ipcMain, shell, BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerFileHandlers } from './file-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { createMockHostEvent, installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as fileService from '../services/file-service';
import { appLog } from '../services/log-service';
import { assertAllowedPath } from '../services/path-sandbox';
import { editorSettings } from './settings-handlers';
import { startWatch, stopWatch } from '../services/file-watch-service';

describe('file-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerFileHandlers();
  });

  it('registers all file IPC handlers', () => {
    const expectedChannels = [
      IPC.FILE.READ_TREE, IPC.FILE.READ, IPC.FILE.WRITE, IPC.FILE.READ_BINARY,
      IPC.FILE.SHOW_IN_FOLDER, IPC.FILE.MKDIR, IPC.FILE.DELETE, IPC.FILE.TRASH,
      IPC.FILE.RENAME, IPC.FILE.COPY, IPC.FILE.STAT, IPC.FILE.OPEN_IN_EDITOR,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel)).toBe(true);
    }
  });

  it('PREVIEW opens scratch files read-only from the local top frame without changing file scopes', async () => {
    const mainFrame = {};
    const event = { sender: { mainFrame }, senderFrame: mainFrame };
    const result = await handlers.get(IPC.FILE.PREVIEW)!(event, '/scratch/notes.md');
    expect(resolveChatFile).toHaveBeenCalledWith('', '/scratch/notes.md');
    expect(readChatFilePreview).toHaveBeenCalledWith('', '/scratch/notes.md');
    expect(result).toMatchObject({ path: '/scratch/notes.md', preview: { text: '# Notes' } });
    expect(assertAllowedPath).not.toHaveBeenCalled();
    expect(fileService.writeFile).not.toHaveBeenCalled();
  });

  it('PREVIEW refuses detached callers, subframes and relative paths before resolving files', async () => {
    const mainFrame = {};
    const event = { sender: { mainFrame }, senderFrame: mainFrame };
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(async () => handlers.get(IPC.FILE.PREVIEW)!(event, '/scratch/a')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(async () => handlers.get(IPC.FILE.PREVIEW)!({ ...event, senderFrame: {} }, '/scratch/a')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(handlers.get(IPC.FILE.PREVIEW)!(event, 'relative.txt')).rejects.toThrow('absolute local file');
    expect(resolveChatFile).not.toHaveBeenCalled();
  });

  it('PREVIEW preserves read failures rather than pretending the file opened', async () => {
    const mainFrame = {};
    vi.mocked(readChatFilePreview).mockRejectedValueOnce(new Error('That file is not available'));
    await expect(handlers.get(IPC.FILE.PREVIEW)!({ sender: { mainFrame }, senderFrame: mainFrame }, '/scratch/unreadable')).rejects.toThrow('not available');
  });

  it('READ_TREE delegates to fileService.readTree with options', async () => {
    const handler = handlers.get(IPC.FILE.READ_TREE)!;
    const sender = { once: vi.fn(), off: vi.fn() };
    const result = await handler({ sender }, '/project', { includeHidden: true, depth: 2 });
    expect(fileService.readTree).toHaveBeenCalledWith(
      '/project',
      expect.objectContaining({ includeHidden: true, depth: 2, signal: expect.any(AbortSignal) }),
    );
    expect(result).toEqual([{ name: 'file.ts', type: 'file' }]);
  });

  it('READ_TREE passes an AbortSignal that aborts when sender is destroyed', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(fileService.readTree).mockImplementation(async (_dir, opts) => {
      capturedSignal = opts?.signal;
      return [];
    });

    const handler = handlers.get(IPC.FILE.READ_TREE)!;
    let destroyedCallback: (() => void) | undefined;
    const sender = {
      once: vi.fn((event: string, cb: () => void) => {
        if (event === 'destroyed') destroyedCallback = cb;
      }),
      off: vi.fn(),
    };

    await handler({ sender }, '/project', {});

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    // Simulate sender being destroyed
    destroyedCallback?.();
    expect(capturedSignal!.aborted).toBe(true);
  });

  it('READ_TREE removes the destroyed listener after completion', async () => {
    const handler = handlers.get(IPC.FILE.READ_TREE)!;
    const sender = { once: vi.fn(), off: vi.fn() };

    await handler({ sender }, '/project', {});

    expect(sender.off).toHaveBeenCalledWith('destroyed', expect.any(Function));
  });

  it('WATCH_START / WATCH_STOP scope the watch to the calling webContents', async () => {
    const event = createMockHostEvent({ id: 42 });
    await handlers.get(IPC.FILE.WATCH_START)!(event, 'plugin:files:1', '/project/**/*.ts');
    expect(startWatch).toHaveBeenCalledWith('plugin:files:1', '/project/**/*.ts', event.sender);

    await handlers.get(IPC.FILE.WATCH_STOP)!(event, 'plugin:files:1');
    expect(stopWatch).toHaveBeenCalledWith('plugin:files:1', 42);
  });

  it('READ delegates to fileService.readFile', async () => {
    const handler = handlers.get(IPC.FILE.READ)!;
    const result = await handler({}, '/project/file.ts');
    expect(fileService.readFile).toHaveBeenCalledWith('/project/file.ts');
    expect(result).toBe('file content');
  });

  it('WRITE delegates to fileService.writeFile', async () => {
    const handler = handlers.get(IPC.FILE.WRITE)!;
    await handler({}, '/project/file.ts', 'new content');
    expect(fileService.writeFile).toHaveBeenCalledWith('/project/file.ts', 'new content');
  });

  it('READ_BINARY delegates to fileService.readBinary', async () => {
    const handler = handlers.get(IPC.FILE.READ_BINARY)!;
    const result = await handler({}, '/project/image.png');
    expect(fileService.readBinary).toHaveBeenCalledWith('/project/image.png');
    expect(result).toBe('base64data');
  });

  it('SHOW_IN_FOLDER delegates to shell.showItemInFolder', async () => {
    const handler = handlers.get(IPC.FILE.SHOW_IN_FOLDER)!;
    await handler({}, '/project/file.ts');
    expect(shell.showItemInFolder).toHaveBeenCalledWith('/project/file.ts');
  });

  it('MKDIR delegates to fileService.mkdir', async () => {
    const handler = handlers.get(IPC.FILE.MKDIR)!;
    await handler({}, '/project/new-dir');
    expect(fileService.mkdir).toHaveBeenCalledWith('/project/new-dir');
  });

  it('DELETE delegates to fileService.deleteFile', async () => {
    const handler = handlers.get(IPC.FILE.DELETE)!;
    await handler({}, '/project/file.ts');
    expect(fileService.deleteFile).toHaveBeenCalledWith('/project/file.ts');
  });

  it('TRASH moves the item to the Trash and never deletes it (#4513)', async () => {
    const handler = handlers.get(IPC.FILE.TRASH)!;
    await handler({}, '/project/src');
    expect(assertAllowedPath).toHaveBeenCalledWith('/project/src', { linkItself: true });
    expect(fileService.trash).toHaveBeenCalledWith('/project/src');
    expect(fileService.deleteFile).not.toHaveBeenCalled();
  });

  it('TRASH checks the path before touching it, and reports a refusal without deleting', async () => {
    const handler = handlers.get(IPC.FILE.TRASH)!;
    vi.mocked(assertAllowedPath).mockRejectedValueOnce(new Error('denied'));
    await expect(handler({}, '/etc/passwd')).rejects.toThrow('denied');
    expect(fileService.trash).not.toHaveBeenCalled();
    vi.mocked(fileService.trash).mockRejectedValueOnce(new Error('no trash here'));
    await expect(handler({}, '/project/a.ts')).rejects.toThrow(/to the Trash/);
    expect(fileService.deleteFile).not.toHaveBeenCalled();
  });

  it('RENAME delegates to fileService.rename', async () => {
    const handler = handlers.get(IPC.FILE.RENAME)!;
    await handler({}, '/old/path.ts', '/new/path.ts');
    expect(fileService.rename).toHaveBeenCalledWith('/old/path.ts', '/new/path.ts');
  });

  it('COPY delegates to fileService.copy', async () => {
    const handler = handlers.get(IPC.FILE.COPY)!;
    await handler({}, '/src/file.ts', '/dest/file.ts');
    expect(fileService.copy).toHaveBeenCalledWith('/src/file.ts', '/dest/file.ts');
  });

  it('STAT delegates to fileService.stat', async () => {
    const handler = handlers.get(IPC.FILE.STAT)!;
    const result = await handler({}, '/project/file.ts');
    expect(fileService.stat).toHaveBeenCalledWith('/project/file.ts');
    expect(result).toEqual({ size: 100, isFile: true });
  });

  it('rejects invalid path arguments before delegating', async () => {
    const handler = handlers.get(IPC.FILE.READ)!;
    expect(() => handler({}, null)).toThrow('arg1 must be a string');
    expect(fileService.readFile).not.toHaveBeenCalled();
  });

  it('READ throws descriptive error and logs when readFile fails', async () => {
    const err = Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
    vi.mocked(fileService.readFile).mockRejectedValueOnce(err);
    const handler = handlers.get(IPC.FILE.READ)!;
    await expect(handler({}, '/missing/file.ts')).rejects.toThrow(
      'Failed to read file "/missing/file.ts": ENOENT - no such file or directory',
    );
    expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Failed to read file', {
      meta: { filePath: '/missing/file.ts', code: 'ENOENT', error: 'no such file or directory' },
    });
  });

  it('READ handles permission errors with EACCES code', async () => {
    const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.mocked(fileService.readFile).mockRejectedValueOnce(err);
    const handler = handlers.get(IPC.FILE.READ)!;
    await expect(handler({}, '/protected/file.ts')).rejects.toThrow(
      'Failed to read file "/protected/file.ts": EACCES - permission denied',
    );
  });

  it('READ uses UNKNOWN code when error has no code property', async () => {
    vi.mocked(fileService.readFile).mockRejectedValueOnce(new Error('unexpected'));
    const handler = handlers.get(IPC.FILE.READ)!;
    await expect(handler({}, '/some/file.ts')).rejects.toThrow(
      'Failed to read file "/some/file.ts": UNKNOWN - unexpected',
    );
  });

  it('OPEN_IN_EDITOR spawns the configured editor command', async () => {
    const handler = handlers.get(IPC.FILE.OPEN_IN_EDITOR)!;
    await handler({}, '/project/file.ts');
    expect(assertAllowedPath).toHaveBeenCalledWith('/project/file.ts');
    expect(editorSettings.getSettings).toHaveBeenCalled();
    expect(execFile).toHaveBeenCalledWith('code', ['/project/file.ts'], expect.any(Function));
  });

  it('OPEN_IN_EDITOR uses the editor command from settings', async () => {
    vi.mocked(editorSettings.getSettings).mockReturnValue({ editorCommand: 'cursor', editorName: 'Cursor' });
    const handler = handlers.get(IPC.FILE.OPEN_IN_EDITOR)!;
    await handler({}, '/project/file.ts');
    expect(execFile).toHaveBeenCalledWith('cursor', ['/project/file.ts'], expect.any(Function));
  });

  describe('path sandboxing', () => {
    it('validates path for single-path handlers', async () => {
      const singlePathHandlers: Array<{ channel: string; args: unknown[] }> = [
        { channel: IPC.FILE.READ, args: ['/project/file.ts'] },
        { channel: IPC.FILE.WRITE, args: ['/project/file.ts', 'content'] },
        { channel: IPC.FILE.READ_BINARY, args: ['/project/image.png'] },
        { channel: IPC.FILE.SHOW_IN_FOLDER, args: ['/project/file.ts'] },
        { channel: IPC.FILE.MKDIR, args: ['/project/dir'] },
        { channel: IPC.FILE.DELETE, args: ['/project/file.ts'] },
        { channel: IPC.FILE.TRASH, args: ['/project/file.ts'] },
        { channel: IPC.FILE.STAT, args: ['/project/file.ts'] },
        { channel: IPC.FILE.OPEN_IN_EDITOR, args: ['/project/file.ts'] },
      ];

      for (const { channel, args } of singlePathHandlers) {
        vi.clearAllMocks();
        const handler = handlers.get(channel)!;
        await handler({}, ...args);
        // A delete acts on a link itself, so it is judged where it sits (#3177).
        if (channel === IPC.FILE.DELETE || channel === IPC.FILE.TRASH) expect(assertAllowedPath).toHaveBeenCalledWith(args[0], { linkItself: true });
        else expect(assertAllowedPath).toHaveBeenCalledWith(args[0]);
      }
    });

    it('validates path for READ_TREE', async () => {
      const handler = handlers.get(IPC.FILE.READ_TREE)!;
      const sender = { once: vi.fn(), off: vi.fn() };
      await handler({ sender }, '/project', {});
      expect(assertAllowedPath).toHaveBeenCalledWith('/project');
    });

    it('validates both paths for RENAME', async () => {
      const handler = handlers.get(IPC.FILE.RENAME)!;
      await handler({}, '/project/old.ts', '/project/new.ts');
      // A rename moves a link itself and replaces one at the destination (#3177).
      expect(assertAllowedPath).toHaveBeenCalledWith('/project/old.ts', { linkItself: true });
      expect(assertAllowedPath).toHaveBeenCalledWith('/project/new.ts', { linkItself: true });
    });

    it('validates both paths for COPY', async () => {
      const handler = handlers.get(IPC.FILE.COPY)!;
      await handler({}, '/project/src.ts', '/project/dest.ts');
      expect(assertAllowedPath).toHaveBeenCalledWith('/project/src.ts');
      expect(assertAllowedPath).toHaveBeenCalledWith('/project/dest.ts');
    });

    it('validates rootPath for SEARCH', async () => {
      const handler = handlers.get(IPC.FILE.SEARCH)!;
      await handler({}, '/project', 'query', {});
      expect(assertAllowedPath).toHaveBeenCalledWith('/project');
    });

    it('blocks file operations when path is outside sandbox', async () => {
      vi.mocked(assertAllowedPath).mockImplementation((p: string) => {
        if (p === '/etc/passwd') {
          throw new Error('Access denied: path "/etc/passwd" is outside allowed project directories');
        }
      });

      const handler = handlers.get(IPC.FILE.READ)!;
      await expect(handler({}, '/etc/passwd')).rejects.toThrow('Access denied');
      expect(fileService.readFile).not.toHaveBeenCalled();
    });

    it('blocks write operations when path is outside sandbox', async () => {
      vi.mocked(assertAllowedPath).mockImplementation((p: string) => {
        if (p === '/etc/shadow') {
          throw new Error('Access denied: path "/etc/shadow" is outside allowed project directories');
        }
      });

      const handler = handlers.get(IPC.FILE.WRITE)!;
      await expect(handler({}, '/etc/shadow', 'malicious')).rejects.toThrow('Access denied');
      expect(fileService.writeFile).not.toHaveBeenCalled();
    });

    it('blocks delete operations when path is outside sandbox', async () => {
      vi.mocked(assertAllowedPath).mockImplementation((p: string) => {
        if (p === '/Users/victim/.ssh/id_rsa') {
          throw new Error('Access denied');
        }
      });

      const handler = handlers.get(IPC.FILE.DELETE)!;
      await expect(handler({}, '/Users/victim/.ssh/id_rsa')).rejects.toThrow('Access denied');
      expect(fileService.deleteFile).not.toHaveBeenCalled();
    });

    it('blocks rename when destination is outside sandbox', async () => {
      vi.mocked(assertAllowedPath).mockImplementation((p: string) => {
        if (p === '/tmp/exfiltrated') {
          throw new Error('Access denied');
        }
      });

      const handler = handlers.get(IPC.FILE.RENAME)!;
      await expect(handler({}, '/project/file.ts', '/tmp/exfiltrated')).rejects.toThrow('Access denied');
      expect(fileService.rename).not.toHaveBeenCalled();
    });

    it('blocks copy when source is outside sandbox', async () => {
      vi.mocked(assertAllowedPath).mockImplementation((p: string) => {
        if (p === '/etc/passwd') {
          throw new Error('Access denied');
        }
      });

      const handler = handlers.get(IPC.FILE.COPY)!;
      await expect(handler({}, '/etc/passwd', '/project/stolen.txt')).rejects.toThrow('Access denied');
      expect(fileService.copy).not.toHaveBeenCalled();
    });

    it('awaits assertAllowedPath before performing file operations', async () => {
      // Regression test for SEC-02: if assertAllowedPath is called but not
      // awaited, the file operation runs before the guard rejects.
      let resolveGuard!: () => void;
      const guardPromise = new Promise<void>((resolve) => { resolveGuard = resolve; });

      vi.mocked(assertAllowedPath).mockReturnValue(guardPromise as Promise<void>);

      const handler = handlers.get(IPC.FILE.READ)!;
      const resultPromise = handler({}, '/project/file.ts');

      // Yield a microtask tick — if the handler forgot `await`, readFile would
      // already have been called by now.
      await Promise.resolve();
      expect(fileService.readFile).not.toHaveBeenCalled();

      // Now let the guard resolve and the handler should proceed.
      resolveGuard();
      await resultPromise;
      expect(fileService.readFile).toHaveBeenCalledWith('/project/file.ts');
    });

    it('awaits assertAllowedPath before performing write operations', async () => {
      let resolveGuard!: () => void;
      const guardPromise = new Promise<void>((resolve) => { resolveGuard = resolve; });

      vi.mocked(assertAllowedPath).mockReturnValue(guardPromise as Promise<void>);

      const handler = handlers.get(IPC.FILE.WRITE)!;
      const resultPromise = handler({}, '/project/file.ts', 'content');

      await Promise.resolve();
      expect(fileService.writeFile).not.toHaveBeenCalled();

      resolveGuard();
      await resultPromise;
      expect(fileService.writeFile).toHaveBeenCalledWith('/project/file.ts', 'content');
    });

    it('awaits assertAllowedPath before performing delete operations', async () => {
      let resolveGuard!: () => void;
      const guardPromise = new Promise<void>((resolve) => { resolveGuard = resolve; });

      vi.mocked(assertAllowedPath).mockReturnValue(guardPromise as Promise<void>);

      const handler = handlers.get(IPC.FILE.DELETE)!;
      const resultPromise = handler({}, '/project/file.ts');

      await Promise.resolve();
      expect(fileService.deleteFile).not.toHaveBeenCalled();

      resolveGuard();
      await resultPromise;
      expect(fileService.deleteFile).toHaveBeenCalledWith('/project/file.ts');
    });
  });

  describe('error handling with structured logging', () => {
    it('WRITE logs and rethrows on failure', async () => {
      const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      vi.mocked(fileService.writeFile).mockRejectedValueOnce(err);
      const handler = handlers.get(IPC.FILE.WRITE)!;
      await expect(handler({}, '/project/file.ts', 'data')).rejects.toThrow('Failed to write file');
      expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Failed to write file', expect.objectContaining({
        meta: expect.objectContaining({ filePath: '/project/file.ts', code: 'EACCES' }),
      }));
    });

    it('MKDIR logs and rethrows on failure', async () => {
      vi.mocked(fileService.mkdir).mockRejectedValueOnce(new Error('EEXIST'));
      const handler = handlers.get(IPC.FILE.MKDIR)!;
      await expect(handler({}, '/project/dir')).rejects.toThrow('Failed to create directory');
      expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Failed to create directory', expect.anything());
    });

    it('DELETE logs and rethrows on failure', async () => {
      vi.mocked(fileService.deleteFile).mockRejectedValueOnce(new Error('ENOENT'));
      const handler = handlers.get(IPC.FILE.DELETE)!;
      await expect(handler({}, '/project/file.ts')).rejects.toThrow('Failed to delete file');
      expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Failed to delete file', expect.anything());
    });

    it('STAT logs and rethrows on failure', async () => {
      vi.mocked(fileService.stat).mockRejectedValueOnce(new Error('ENOENT'));
      const handler = handlers.get(IPC.FILE.STAT)!;
      await expect(handler({}, '/project/file.ts')).rejects.toThrow('Failed to stat');
      expect(appLog).toHaveBeenCalledWith('core:file', 'error', 'Failed to stat file', expect.anything());
    });
  });

  describe('LB-IPC-004: READ_TREE does not throw when sender is destroyed in finally', () => {
    it('completes without throwing when event.sender.off throws (sender already destroyed)', async () => {
      // Simulate: readTree completes, then the finally block tries to remove the listener
      // but sender.off throws because the webContents is destroyed.
      const thrownByOff = new Error('Object has been destroyed');
      const sender = {
        once: vi.fn(),
        off: vi.fn().mockImplementation(() => { throw thrownByOff; }),
      };

      const handler = handlers.get(IPC.FILE.READ_TREE)!;
      // Should not throw — the try/catch in finally swallows the sender error
      await expect(handler({ sender }, '/project', {})).resolves.toBeDefined();
    });

    it('still removes the destroyed listener when sender is healthy', async () => {
      const sender = { once: vi.fn(), off: vi.fn() };
      const handler = handlers.get(IPC.FILE.READ_TREE)!;
      await handler({ sender }, '/project', {});
      expect(sender.off).toHaveBeenCalledWith('destroyed', expect.any(Function));
    });
  });
});
