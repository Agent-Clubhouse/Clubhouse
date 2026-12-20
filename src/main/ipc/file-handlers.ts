import * as path from 'path';
import { execFile } from 'child_process';
import { BrowserWindow, ipcMain, shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as fileService from '../services/file-service';
import * as searchService from '../services/search-service';
import { startWatch, stopWatch } from '../services/file-watch-service';
import { appLog } from '../services/log-service';
import { assertAllowedPath } from '../services/path-sandbox';
import { editorSettings } from './settings-handlers';
import type { FileAccessOptions, FileSearchOptions, FileTreeOptions } from '../../shared/types';
import { booleanArg, numberArg, objectArg, stringArg, withHostValidatedArgs } from './validation';
import { tel } from '../telemetry/facade';
import { classifyFsError, classifySearchError, editorBucket, flowClassifyingThrows } from '../telemetry/workspace';
import { ATTR, countBucket } from '../../shared/telemetry/attributes';

type FileOp = Parameters<typeof ATTR.fileOp>[0];

function validateFileAccessOptions(value: FileAccessOptions, argName: string): void {
  if (value.withinRoot !== undefined) stringArg()(value.withinRoot, `${argName}.withinRoot`);
}
const fileAccessOptionsArg = () => objectArg<FileAccessOptions>({ optional: true, validate: validateFileAccessOptions });

async function assertFileAccess(filePath: string, options?: FileAccessOptions): Promise<void> {
  if (options?.withinRoot !== undefined) await assertAllowedPath(options.withinRoot);
  await assertAllowedPath(filePath);
}

/**
 * The handlers rethrow a friendlier Error; keep the errno code on it so
 * fileOp can count by code. The message (what the renderer sees) is unchanged.
 */
function withErrno(err: Error, code: string): Error {
  return Object.assign(err, { code });
}

/**
 * Count a file-service operation by result (spec §4.9). Errors are counted by
 * errno code (or `path_denied`) and rethrown unchanged.
 */
async function fileOp<T>(op: FileOp, fn: () => Promise<T>): Promise<T> {
  try {
    const result = await fn();
    tel.count('clubhouse.file.ops', 1, [ATTR.fileOp(op), ATTR.fileResult('ok')]);
    return result;
  } catch (err) {
    tel.count('clubhouse.file.ops', 1, [ATTR.fileOp(op), ATTR.fileResult('error'), ATTR.errorType(classifyFsError(err))]);
    throw err;
  }
}

export function registerFileHandlers(): void {
  // Explicit desktop viewing only. Plugin FilesAPI, agent and Annex file APIs
  // keep their existing scopes; this never authorizes editing or shell actions.
  ipcMain.handle(IPC.FILE.PREVIEW, withHostValidatedArgs([stringArg({ maxLength: 1024 })], async (event, candidate: string) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('File previews can only be opened from a local Clubhouse window');
    }
    if (!path.isAbsolute(candidate) && !/^~[\\/]/.test(candidate) && !/^file:\/\//i.test(candidate)) {
      throw new Error('An absolute local file path is required');
    }
    const { resolveChatFile, readChatFilePreview } = await import('../services/agent-runtime/chat-files');
    // No agent base: relative paths cannot silently resolve against main's cwd.
    const real = await resolveChatFile('', candidate);
    return { path: real, preview: await readChatFilePreview('', real) };
  }, IPC.FILE.PREVIEW));

  ipcMain.handle(IPC.FILE.READ_TREE, withHostValidatedArgs(
    [
      stringArg(),
      objectArg<FileTreeOptions>({
        optional: true,
        validate: (value, argName) => {
          validateFileAccessOptions(value, argName);
          if (value.includeHidden !== undefined) booleanArg()(value.includeHidden, `${argName}.includeHidden`);
          if (value.depth !== undefined) numberArg({ integer: true, min: 0 })(value.depth, `${argName}.depth`);
        },
      }),
    ],
    (event, dirPath: string, options?: FileTreeOptions) => fileOp('read_tree', () =>
    tel.flow('clubhouse.file.tree.read', {}, async (span) => {
    await assertFileAccess(dirPath, options);
    const controller = new AbortController();
    const abort = () => controller.abort();
    event.sender.once('destroyed', abort);
    const stats = { nodeCount: 0, hitCap: false };
    try {
      return await fileService.readTree(dirPath, { ...options, signal: controller.signal, stats });
    } finally {
      span.set(ATTR.treeNodeCount(countBucket(stats.nodeCount)), ATTR.treeHitCap(stats.hitCap));
      try { event.sender.off('destroyed', abort); } catch { /* telemetry-exempt: sender already destroyed; cleanup cannot restore its listener. */ }
    }
    })),
    IPC.FILE.READ_TREE,
  ));

  ipcMain.handle(IPC.FILE.READ, withHostValidatedArgs([stringArg(), fileAccessOptionsArg()], (_event, filePath: string, options?: FileAccessOptions) => fileOp('read', async () => {
    await assertFileAccess(filePath, options);
    try {
      return await (options?.withinRoot !== undefined ? fileService.readFile(filePath, options) : fileService.readFile(filePath));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to read file', {
        meta: { filePath, code, error: message },
      });
      throw withErrno(new Error(`Failed to read file "${filePath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.READ));

  ipcMain.handle(IPC.FILE.WRITE, withHostValidatedArgs([stringArg(), stringArg({ minLength: 0 }), fileAccessOptionsArg()], (_event, filePath: string, content: string, options?: FileAccessOptions) => fileOp('write', async () => {
    await assertFileAccess(filePath, options);
    try {
      await (options?.withinRoot !== undefined ? fileService.writeFile(filePath, content, options) : fileService.writeFile(filePath, content));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to write file', {
        meta: { filePath, code, error: message },
      });
      throw withErrno(new Error(`Failed to write file "${filePath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.WRITE));

  ipcMain.handle(IPC.FILE.READ_BINARY, withHostValidatedArgs([stringArg()], (_event, filePath: string) => fileOp('read_binary', async () => {
    await assertAllowedPath(filePath);
    try {
      return await fileService.readBinary(filePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to read binary file', {
        meta: { filePath, code, error: message },
      });
      throw withErrno(new Error(`Failed to read binary file "${filePath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.READ_BINARY));

  ipcMain.handle(IPC.FILE.SHOW_IN_FOLDER, withHostValidatedArgs([stringArg()], async (_event, filePath: string) => {
    await assertAllowedPath(filePath);
    shell.showItemInFolder(filePath);
  }, IPC.FILE.SHOW_IN_FOLDER));

  ipcMain.handle(IPC.FILE.MKDIR, withHostValidatedArgs([stringArg()], (_event, dirPath: string) => fileOp('mkdir', async () => {
    await assertAllowedPath(dirPath);
    try {
      await fileService.mkdir(dirPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to create directory', {
        meta: { dirPath, code, error: message },
      });
      throw withErrno(new Error(`Failed to create directory "${dirPath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.MKDIR));

  ipcMain.handle(IPC.FILE.DELETE, withHostValidatedArgs([stringArg()], (_event, filePath: string) => fileOp('delete', async () => {
    // A delete removes a link itself, not what it points at (#3177).
    await assertAllowedPath(filePath, { linkItself: true });
    try {
      await fileService.deleteFile(filePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to delete file', {
        meta: { filePath, code, error: message },
      });
      throw withErrno(new Error(`Failed to delete file "${filePath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.DELETE));

  // The same path checks as a delete: a link goes to the Trash itself, not what it points at.
  ipcMain.handle(IPC.FILE.TRASH, withHostValidatedArgs([stringArg()], (_event, filePath: string) => fileOp('trash', async () => {
    await assertAllowedPath(filePath, { linkItself: true });
    try {
      await fileService.trash(filePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to move file to the Trash', {
        meta: { filePath, code, error: message },
      });
      throw withErrno(new Error(`Failed to move "${filePath}" to the Trash: ${code} - ${message}`), code);
    }
  }), IPC.FILE.TRASH));

  ipcMain.handle(IPC.FILE.RENAME, withHostValidatedArgs([stringArg(), stringArg()], (_event, oldPath: string, newPath: string) => fileOp('rename', async () => {
    // A rename moves a link itself, and replaces one at the destination (#3177).
    await assertAllowedPath(oldPath, { linkItself: true });
    await assertAllowedPath(newPath, { linkItself: true });
    try {
      await fileService.rename(oldPath, newPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to rename file', {
        meta: { oldPath, newPath, code, error: message },
      });
      throw withErrno(new Error(`Failed to rename "${oldPath}" to "${newPath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.RENAME));

  ipcMain.handle(IPC.FILE.COPY, withHostValidatedArgs([stringArg(), stringArg()], (_event, src: string, dest: string) => fileOp('copy', async () => {
    await assertAllowedPath(src);
    await assertAllowedPath(dest);
    try {
      await fileService.copy(src, dest);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to copy file', {
        meta: { src, dest, code, error: message },
      });
      throw withErrno(new Error(`Failed to copy "${src}" to "${dest}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.COPY));

  ipcMain.handle(IPC.FILE.STAT, withHostValidatedArgs([stringArg(), fileAccessOptionsArg()], (_event, filePath: string, options?: FileAccessOptions) => fileOp('stat', async () => {
    await assertFileAccess(filePath, options);
    try {
      return await (options?.withinRoot !== undefined ? fileService.stat(filePath, options) : fileService.stat(filePath));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      appLog('core:file', 'error', 'Failed to stat file', {
        meta: { filePath, code, error: message },
      });
      throw withErrno(new Error(`Failed to stat "${filePath}": ${code} - ${message}`), code);
    }
  }), IPC.FILE.STAT));

  ipcMain.handle(IPC.FILE.WATCH_START, withHostValidatedArgs([stringArg(), stringArg()], (event, watchId: string, glob: string) => {
    startWatch(watchId, glob, event.sender);
  }, IPC.FILE.WATCH_START));

  ipcMain.handle(IPC.FILE.WATCH_STOP, withHostValidatedArgs([stringArg()], (event, watchId: string) => {
    stopWatch(watchId, event.sender.id);
  }, IPC.FILE.WATCH_STOP));

  ipcMain.handle(IPC.FILE.SEARCH, withHostValidatedArgs([
    stringArg(),
    stringArg({ minLength: 0 }),
    objectArg<FileSearchOptions>({ optional: true }),
  ], (_event, rootPath: string, query: string, options?: FileSearchOptions) => {
    // The query text and globs are never sent (spec §4.9), only engine, flags and outcome.
    return flowClassifyingThrows('clubhouse.search.query', {
      attrs: [
        ATTR.searchRegex(options?.regex === true),
        ATTR.searchCaseSensitive(options?.caseSensitive === true),
        ATTR.searchWholeWord(options?.wholeWord === true),
      ],
    }, async (span) => {
      await assertAllowedPath(rootPath);
      const result = await searchService.searchFiles(rootPath, query, options, (engine) => span.set(ATTR.searchEngine(engine)));
      span.set(ATTR.searchTruncated(result.truncated), ATTR.searchMatchCount(countBucket(result.totalMatches)));
      return result;
    }, classifySearchError);
  }, IPC.FILE.SEARCH));

  ipcMain.handle(IPC.FILE.OPEN_IN_EDITOR, withHostValidatedArgs([stringArg()], async (_event, filePath: string) => {
    await assertAllowedPath(filePath);
    const { editorCommand } = editorSettings.getSettings();
    return tel.flow('clubhouse.editor.open_external', { attrs: [ATTR.editorBucket(editorBucket(editorCommand))] }, () =>
      openInEditor(editorCommand, filePath));
  }, IPC.FILE.OPEN_IN_EDITOR));
}

function openInEditor(editorCommand: string, filePath: string): Promise<void> {
  // LB-M15: Wait for process to complete before returning so errors are detected
  return new Promise<void>((resolve, reject) => {
    execFile(editorCommand, [filePath], (err) => {
      if (err) {
        appLog('core:file', 'error', 'Failed to open file in editor', {
          meta: { filePath, editorCommand, error: err.message },
        });
        reject(new Error(`Failed to open in editor: ${err.message}`));
      } else {
        resolve();
      }
    });
  });
}
