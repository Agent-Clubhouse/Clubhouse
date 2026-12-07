import { resetProjectDirectory } from '../services/project-reset';
import { hydrateProjectLinks, changeProjectLinks, projectLinksStore } from '../services/project-links-store';
import { getHandoffTransferBounds, setHandoffTransferBounds } from '../services/handoff-transfer-settings';
import { getHandoffSecretSettings, setHandoffSecretSettings } from '../services/handoff-secret-settings';
import { HANDOFF_SECRET_MAX_PATHS } from '../../shared/handoff-secret-settings';
import { ipcMain, dialog, BrowserWindow } from 'electron';
import { execSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { IPC } from '../../shared/ipc-channels';
import { ICON_DATA_URL_MAX_LENGTH } from '../../shared/icon-limits';
import * as projectStore from '../services/project-store';
import { repoKeysFor } from '../services/project-repo-keys';
import { registerProjectFolder } from '../services/project-add';
import { readLaunchWrapper, writeLaunchWrapper, readMcpCatalog, writeMcpCatalog, readDefaultMcps, writeDefaultMcps, readWrapperCatalogSnapshot, writeWrapperCatalogSnapshot } from '../services/agent-settings-service';
import { appLog } from '../services/log-service';
import { isInsideGitRepo } from '../services/git-service';
import { tel } from '../telemetry/facade';
import { arrayArg, numberArg, objectArg, stringArg, withHostSender, withHostValidatedArgs } from './validation';
import { assertAllowedPath } from '../services/path-sandbox';
import type { IpcResponse } from '../../shared/ipc-types';
import { applyProjectStateChange, hydrateProjectState, onProjectStateChange } from '../services/project-state-store';
import { startLinkedProjectStateService } from '../services/linked-project-state-service';
import { parseProjectStateOp } from '../../shared/project-state';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { registerProjectImportHandlers } from './project-import-handlers';
import { registerHandoffArtifactHandlers } from './handoff-artifact-handlers';

/** How long project list writes are gathered into one renderer event. */
export const PROJECTS_CHANGE_DEBOUNCE_MS = 150;

/** Tell the windows when the project list is written, so a change made outside them shows at once (#2597). */
function forwardProjectChanges(): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  projectStore.onProjectsChanged(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      broadcastToAllWindows(IPC.PROJECT.CHANGED);
    }, PROJECTS_CHANGE_DEBOUNCE_MS);
  });
}

export function registerProjectHandlers(): void {
  registerProjectImportHandlers();
  projectLinksStore().onChange(() => broadcastToAllWindows(IPC.PROJECT.LINKS_CHANGED, projectLinksStore().view()));
  ipcMain.handle(IPC.PROJECT.LINKS_HYDRATE, withHostValidatedArgs([objectArg()], (_event, legacy) => hydrateProjectLinks(legacy), IPC.PROJECT.LINKS_HYDRATE));
  ipcMain.handle(IPC.PROJECT.LINKS_APPLY, withHostValidatedArgs([objectArg()], (_event, op) => changeProjectLinks(op), IPC.PROJECT.LINKS_APPLY));
  ipcMain.handle(IPC.PROJECT.GET_HANDOFF_TRANSFER_BOUNDS, withHostValidatedArgs([stringArg({ maxLength: 128 })], (_event, id) => getHandoffTransferBounds(id), IPC.PROJECT.GET_HANDOFF_TRANSFER_BOUNDS));
  ipcMain.handle(IPC.PROJECT.SET_HANDOFF_TRANSFER_BOUNDS, withHostValidatedArgs([stringArg({ maxLength: 128 }), objectArg()], (_event, id, bounds) => setHandoffTransferBounds(id, bounds), IPC.PROJECT.SET_HANDOFF_TRANSFER_BOUNDS));
  ipcMain.handle(IPC.PROJECT.GET_HANDOFF_SECRET_SETTINGS, withHostValidatedArgs([stringArg({ maxLength: 128 })], (_event, id) => getHandoffSecretSettings(id), IPC.PROJECT.GET_HANDOFF_SECRET_SETTINGS));
  ipcMain.handle(IPC.PROJECT.SET_HANDOFF_SECRET_SETTINGS, withHostValidatedArgs([stringArg({ maxLength: 128 }), arrayArg(stringArg({ maxLength: 1024 }), { maxLength: HANDOFF_SECRET_MAX_PATHS })], (_event, id, names) => setHandoffSecretSettings(id, names), IPC.PROJECT.SET_HANDOFF_SECRET_SETTINGS));
  // Pins, inactive marks and activity (#2458). Every window, and Annex, hears each change.
  onProjectStateChange((change) => broadcastToAllWindows(IPC.PROJECT.STATE_CHANGED, change));
  // Linked copies on other computers share Pin and Mark inactive.
  startLinkedProjectStateService();
  forwardProjectChanges();

  ipcMain.handle(IPC.PROJECT.STATE_HYDRATE, withHostValidatedArgs([objectArg()], (_event, legacy: unknown) =>
    hydrateProjectState(legacy), IPC.PROJECT.STATE_HYDRATE,
  ));

  ipcMain.handle(IPC.PROJECT.STATE_APPLY, withHostValidatedArgs(
    [stringArg({ maxLength: 128 }), numberArg({ integer: true, min: 1 }), objectArg()],
    (_event, clientId: string, seq: number, rawOp: unknown) => {
      const op = parseProjectStateOp(rawOp);
      if (!op) throw new Error('Invalid project state op');
      applyProjectStateChange(op, { clientId, seq });
    }, IPC.PROJECT.STATE_APPLY,
  ));

  ipcMain.handle(IPC.PROJECT.LIST, withHostSender(async () => {
    return projectStore.list();
  }, IPC.PROJECT.LIST));

  // A folder that's already a project returns that project (#3236), which the window selects.
  ipcMain.handle(IPC.PROJECT.ADD, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) =>
    (await registerProjectFolder(dirPath)).project, IPC.PROJECT.ADD,
  ));

  ipcMain.handle(IPC.PROJECT.REMOVE, withHostValidatedArgs([stringArg()], (_event, id: string) =>
    tel.flow('clubhouse.project.remove', {}, () => projectStore.remove(id)), IPC.PROJECT.REMOVE,
  ));

  ipcMain.handle(IPC.PROJECT.PICK_DIR, withHostSender(async (): Promise<IpcResponse<typeof IPC.PROJECT.PICK_DIR>> => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Project Directory',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  }, IPC.PROJECT.PICK_DIR));

  ipcMain.handle(IPC.PROJECT.REPO_KEYS, withHostSender(async () => repoKeysFor(await projectStore.list()), IPC.PROJECT.REPO_KEYS));

  ipcMain.handle(IPC.PROJECT.CHECK_GIT, withHostValidatedArgs([stringArg()], async (_event, dirPath: string) => {
    return isInsideGitRepo(dirPath);
  }, IPC.PROJECT.CHECK_GIT));

  // execSync blocks the main process; the span makes that cost visible (spec §4.7).
  ipcMain.handle(IPC.PROJECT.GIT_INIT, withHostValidatedArgs([stringArg()], (_event, dirPath: string) =>
    tel.flow('clubhouse.project.git_init', {}, () => {
      try {
        execSync('git init', { cwd: dirPath, encoding: 'utf-8' });
        return true;
      } catch (err) {
        appLog('core:project', 'error', 'git init failed', {
          meta: { dirPath, error: err instanceof Error ? err.message : String(err) },
        });
        return false;
      }
    }, { classify: (ok) => (ok ? 'ok' : { error: 'git_init_failed' }) }), IPC.PROJECT.GIT_INIT,
  ));

  ipcMain.handle(IPC.PROJECT.UPDATE, withHostValidatedArgs([stringArg(), objectArg<Record<string, unknown>>()], async (_event, id: string, updates: Record<string, unknown>) => {
    return projectStore.update(id, updates as any);
  }, IPC.PROJECT.UPDATE));

  ipcMain.handle(IPC.PROJECT.PICK_ICON, withHostValidatedArgs([stringArg()], async (_event, projectId: string) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: 'Choose Project Icon',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return projectStore.setIcon(projectId, result.filePaths[0]);
  }, IPC.PROJECT.PICK_ICON));

  ipcMain.handle(IPC.PROJECT.REORDER, withHostValidatedArgs([arrayArg(stringArg())], async (_event, orderedIds: string[]) => {
    return projectStore.reorder(orderedIds);
  }, IPC.PROJECT.REORDER));

  ipcMain.handle(IPC.PROJECT.READ_ICON, withHostValidatedArgs([stringArg()], async (_event, filename: string) => {
    return projectStore.readIconData(filename);
  }, IPC.PROJECT.READ_ICON));

  ipcMain.handle(IPC.PROJECT.PICK_IMAGE, withHostSender(async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: 'Choose Image',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    };
    const mime = mimeMap[ext] || 'image/png';
    const data = await fsp.readFile(filePath);
    return `data:${mime};base64,${data.toString('base64')}`;
  }, IPC.PROJECT.PICK_IMAGE));

  ipcMain.handle(IPC.PROJECT.SAVE_CROPPED_ICON, withHostValidatedArgs([stringArg(), stringArg({ maxLength: ICON_DATA_URL_MAX_LENGTH })], async (_event, projectId: string, dataUrl: string) => {
    return projectStore.saveCroppedIcon(projectId, dataUrl);
  }, IPC.PROJECT.SAVE_CROPPED_ICON));

  ipcMain.handle(IPC.PROJECT.LIST_CLUBHOUSE_FILES, withHostValidatedArgs([stringArg()], async (_event, projectPath: string): Promise<string[]> => {
    await assertAllowedPath(projectPath);
    const clubhouseDir = path.join(projectPath, '.clubhouse');
    try {
      await fsp.access(clubhouseDir);
    } catch {
      return []; // Directory does not exist — expected path
    }
    try {
      const results: string[] = [];
      const walk = async (dir: string, prefix: string) => {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            results.push(rel + '/');
            await walk(path.join(dir, entry.name), rel);
          } else {
            results.push(rel);
          }
        }
      };
      await walk(clubhouseDir, '');
      return results;
    } catch (err) {
      appLog('core:project', 'error', 'Failed to list .clubhouse files', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }
  }, IPC.PROJECT.LIST_CLUBHOUSE_FILES));

  ipcMain.handle(IPC.PROJECT.RESET_PROJECT, withHostValidatedArgs([stringArg()], async (_event, projectPath: string): Promise<boolean> => {
    await assertAllowedPath(projectPath);
    const clubhouseDir = path.join(projectPath, '.clubhouse');
    try { await fsp.access(clubhouseDir); } catch { return true; }
    appLog('core:project', 'warn', 'Resetting project .clubhouse directory', { meta: { projectPath } });
    try { await resetProjectDirectory(projectPath); return true; }
    catch (err) {
      appLog('core:project', 'error', 'Failed to reset project directory', { meta: { projectPath, error: err instanceof Error ? err.message : String(err) } });
      return false;
    }
  }, IPC.PROJECT.RESET_PROJECT));

  ipcMain.handle(IPC.PROJECT.READ_LAUNCH_WRAPPER, withHostValidatedArgs([stringArg()], async (_event, projectPath: string) => {
    await assertAllowedPath(projectPath);
    try {
      return await readLaunchWrapper(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read launch wrapper', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return undefined;
    }
  }, IPC.PROJECT.READ_LAUNCH_WRAPPER));

  ipcMain.handle(IPC.PROJECT.WRITE_LAUNCH_WRAPPER, withHostValidatedArgs([stringArg(), objectArg({ optional: true })], async (_event, projectPath: string, wrapper: unknown) => {
    await assertAllowedPath(projectPath);
    try {
      if (wrapper && (typeof wrapper !== 'object' || !('binary' in wrapper) || !('orchestratorMap' in wrapper))) {
        throw new Error('Invalid launch wrapper config: must have binary and orchestratorMap');
      }
      await writeLaunchWrapper(projectPath, (wrapper as any) || undefined);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write launch wrapper', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  }, IPC.PROJECT.WRITE_LAUNCH_WRAPPER));

  ipcMain.handle(IPC.PROJECT.READ_MCP_CATALOG, withHostValidatedArgs([stringArg()], async (_event, projectPath: string) => {
    await assertAllowedPath(projectPath);
    try {
      return await readMcpCatalog(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read MCP catalog', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }
  }, IPC.PROJECT.READ_MCP_CATALOG));

  ipcMain.handle(IPC.PROJECT.WRITE_MCP_CATALOG, withHostValidatedArgs([stringArg(), arrayArg(objectArg())], async (_event, projectPath: string, catalog: unknown[]) => {
    await assertAllowedPath(projectPath);
    try {
      await writeMcpCatalog(projectPath, catalog as any[]);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write MCP catalog', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  }, IPC.PROJECT.WRITE_MCP_CATALOG));

  ipcMain.handle(IPC.PROJECT.READ_DEFAULT_MCPS, withHostValidatedArgs([stringArg()], async (_event, projectPath: string) => {
    await assertAllowedPath(projectPath);
    try {
      return await readDefaultMcps(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read default MCPs', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }
  }, IPC.PROJECT.READ_DEFAULT_MCPS));

  ipcMain.handle(IPC.PROJECT.WRITE_DEFAULT_MCPS, withHostValidatedArgs([stringArg(), arrayArg(stringArg())], async (_event, projectPath: string, mcpIds: string[]) => {
    await assertAllowedPath(projectPath);
    try {
      await writeDefaultMcps(projectPath, mcpIds);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write default MCPs', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  }, IPC.PROJECT.WRITE_DEFAULT_MCPS));

  ipcMain.handle(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT, withHostValidatedArgs([stringArg()], async (_event, projectPath: string) => {
    try {
      return await readWrapperCatalogSnapshot(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read wrapper catalog snapshot', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return undefined;
    }
  }, IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT));

  ipcMain.handle(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT, withHostValidatedArgs([stringArg(), objectArg({ optional: true })], async (_event, projectPath: string, snapshot: unknown) => {
    try {
      await writeWrapperCatalogSnapshot(projectPath, (snapshot as any) || undefined);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write wrapper catalog snapshot', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  }, IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT));
  registerHandoffArtifactHandlers();
}
