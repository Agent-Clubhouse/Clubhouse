import * as path from 'path';
import { execFile } from 'child_process';
import { shell } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as fileService from '../services/file-service';
import * as searchService from '../services/search-service';
import { startWatch, stopWatch } from '../services/file-watch-service';
import { appLog } from '../services/log-service';
import { assertAllowedPath } from '../services/path-sandbox';
import { editorSettings } from './settings-handlers';
import type { FileAccessOptions, FileSearchOptions, FileTreeOptions } from '../../shared/types';
import { booleanArg, numberArg, objectArg, stringArg } from './validation';
import { assertHumanWindow, handle, handleWithEvent } from './handle';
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
 * Runs a file-service call. Its failure is logged and rethrown as `sentence` with the
 * errno code, kept on the Error too so fileOp can count by code.
 */
async function explained<T>(logged: string, sentence: string, paths: Record<string, string>, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    appLog('core:file', 'error', logged, { meta: { ...paths, code, error: message } });
    throw Object.assign(new Error(`${sentence}: ${code} - ${message}`), { code });
  }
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
  handleWithEvent(IPC.FILE.PREVIEW, [stringArg({ maxLength: 1024 })], async (event, candidate) => {
    assertHumanWindow(event, 'File previews can only be opened from a local Clubhouse window');
    if (!path.isAbsolute(candidate) && !/^~[\\/]/.test(candidate) && !/^file:\/\//i.test(candidate)) {
      throw new Error('An absolute local file path is required');
    }
    const { resolveChatFile, readChatFilePreview } = await import('../services/agent-runtime/chat-files');
    // No agent base: relative paths cannot silently resolve against main's cwd.
    const real = await resolveChatFile('', candidate);
    return { path: real, preview: await readChatFilePreview('', real) };
  });

  handleWithEvent(IPC.FILE.READ_TREE, [
    stringArg(),
    objectArg<FileTreeOptions>({
      optional: true,
      validate: (value, argName) => {
        validateFileAccessOptions(value, argName);
        if (value.includeHidden !== undefined) booleanArg()(value.includeHidden, `${argName}.includeHidden`);
        if (value.depth !== undefined) numberArg({ integer: true, min: 0 })(value.depth, `${argName}.depth`);
      },
    }),
  ], (event, dirPath, options) => fileOp('read_tree', () =>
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
    })));

  handle(IPC.FILE.READ, [stringArg(), fileAccessOptionsArg()], (filePath, options) => fileOp('read', async () => {
    await assertFileAccess(filePath, options);
    return explained('Failed to read file', `Failed to read file "${filePath}"`, { filePath },
      () => options?.withinRoot !== undefined ? fileService.readFile(filePath, options) : fileService.readFile(filePath));
  }));

  handle(IPC.FILE.WRITE, [stringArg(), stringArg({ minLength: 0 }), fileAccessOptionsArg()], (filePath, content, options) => fileOp('write', async () => {
    await assertFileAccess(filePath, options);
    return explained('Failed to write file', `Failed to write file "${filePath}"`, { filePath },
      () => options?.withinRoot !== undefined ? fileService.writeFile(filePath, content, options) : fileService.writeFile(filePath, content));
  }));

  handle(IPC.FILE.READ_BINARY, [stringArg()], (filePath) => fileOp('read_binary', async () => {
    await assertAllowedPath(filePath);
    return explained('Failed to read binary file', `Failed to read binary file "${filePath}"`, { filePath }, () => fileService.readBinary(filePath));
  }));

  handle(IPC.FILE.SHOW_IN_FOLDER, [stringArg()], async (filePath) => {
    await assertAllowedPath(filePath);
    shell.showItemInFolder(filePath);
  });

  handle(IPC.FILE.MKDIR, [stringArg()], (dirPath) => fileOp('mkdir', async () => {
    await assertAllowedPath(dirPath);
    return explained('Failed to create directory', `Failed to create directory "${dirPath}"`, { dirPath }, () => fileService.mkdir(dirPath));
  }));

  handle(IPC.FILE.DELETE, [stringArg()], (filePath) => fileOp('delete', async () => {
    // A delete removes a link itself, not what it points at (#3177).
    await assertAllowedPath(filePath, { linkItself: true });
    return explained('Failed to delete file', `Failed to delete file "${filePath}"`, { filePath }, () => fileService.deleteFile(filePath));
  }));

  // The same path checks as a delete: a link goes to the Trash itself, not what it points at.
  handle(IPC.FILE.TRASH, [stringArg()], (filePath) => fileOp('trash', async () => {
    await assertAllowedPath(filePath, { linkItself: true });
    return explained('Failed to move file to the Trash', `Failed to move "${filePath}" to the Trash`, { filePath }, () => fileService.trash(filePath));
  }));

  handle(IPC.FILE.RENAME, [stringArg(), stringArg()], (oldPath, newPath) => fileOp('rename', async () => {
    // A rename moves a link itself, and replaces one at the destination (#3177).
    await assertAllowedPath(oldPath, { linkItself: true });
    await assertAllowedPath(newPath, { linkItself: true });
    return explained('Failed to rename file', `Failed to rename "${oldPath}" to "${newPath}"`, { oldPath, newPath }, () => fileService.rename(oldPath, newPath));
  }));

  handle(IPC.FILE.COPY, [stringArg(), stringArg()], (src, dest) => fileOp('copy', async () => {
    await assertAllowedPath(src);
    await assertAllowedPath(dest);
    return explained('Failed to copy file', `Failed to copy "${src}" to "${dest}"`, { src, dest }, () => fileService.copy(src, dest));
  }));

  handle(IPC.FILE.STAT, [stringArg(), fileAccessOptionsArg()], (filePath, options) => fileOp('stat', async () => {
    await assertFileAccess(filePath, options);
    return explained('Failed to stat file', `Failed to stat "${filePath}"`, { filePath },
      () => options?.withinRoot !== undefined ? fileService.stat(filePath, options) : fileService.stat(filePath));
  }));

  handleWithEvent(IPC.FILE.WATCH_START, [stringArg(), stringArg()], (event, watchId, glob) => {
    startWatch(watchId, glob, event.sender);
  });

  handleWithEvent(IPC.FILE.WATCH_STOP, [stringArg()], (event, watchId) => {
    stopWatch(watchId, event.sender.id);
  });

  handle(IPC.FILE.SEARCH, [
    stringArg(),
    stringArg({ minLength: 0 }),
    objectArg<FileSearchOptions>({ optional: true }),
  ], (rootPath, query, options) => {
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
  });

  handle(IPC.FILE.OPEN_IN_EDITOR, [stringArg()], async (filePath) => {
    await assertAllowedPath(filePath);
    const { editorCommand } = editorSettings.getSettings();
    return tel.flow('clubhouse.editor.open_external', { attrs: [ATTR.editorBucket(editorBucket(editorCommand))] }, () =>
      openInEditor(editorCommand, filePath));
  });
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
