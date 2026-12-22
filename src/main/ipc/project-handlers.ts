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
import { arrayArg, numberArg, objectArg, stringArg, withHostSender } from './validation';
import { handle } from './handle';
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
  handle(IPC.PROJECT.LINKS_HYDRATE, [objectArg()], hydrateProjectLinks);
  handle(IPC.PROJECT.LINKS_APPLY, [objectArg()], changeProjectLinks);
  handle(IPC.PROJECT.GET_HANDOFF_TRANSFER_BOUNDS, [stringArg({ maxLength: 128 })], getHandoffTransferBounds);
  handle(IPC.PROJECT.SET_HANDOFF_TRANSFER_BOUNDS, [stringArg({ maxLength: 128 }), objectArg()], setHandoffTransferBounds);
  handle(IPC.PROJECT.GET_HANDOFF_SECRET_SETTINGS, [stringArg({ maxLength: 128 })], getHandoffSecretSettings);
  handle(IPC.PROJECT.SET_HANDOFF_SECRET_SETTINGS,
    [stringArg({ maxLength: 128 }), arrayArg(stringArg({ maxLength: 1024 }), { maxLength: HANDOFF_SECRET_MAX_PATHS })],
    setHandoffSecretSettings);
  // Pins, inactive marks and activity (#2458). Every window, and Annex, hears each change.
  onProjectStateChange((change) => broadcastToAllWindows(IPC.PROJECT.STATE_CHANGED, change));
  // Linked copies on other computers share Pin and Mark inactive.
  startLinkedProjectStateService();
  forwardProjectChanges();

  handle(IPC.PROJECT.STATE_HYDRATE, [objectArg()], hydrateProjectState);

  handle(IPC.PROJECT.STATE_APPLY, [stringArg({ maxLength: 128 }), numberArg({ integer: true, min: 1 }), objectArg()], (clientId, seq, rawOp: unknown) => {
    const op = parseProjectStateOp(rawOp);
    if (!op) throw new Error('Invalid project state op');
    applyProjectStateChange(op, { clientId, seq });
  });

  ipcMain.handle(IPC.PROJECT.LIST, withHostSender(async () => {
    return projectStore.list();
  }, IPC.PROJECT.LIST));

  // A folder that's already a project returns that project (#3236), which the window selects.
  handle(IPC.PROJECT.ADD, [stringArg()], async (dirPath) => (await registerProjectFolder(dirPath)).project);
  handle(IPC.PROJECT.REMOVE, [stringArg()], (id) => tel.flow('clubhouse.project.remove', {}, () => projectStore.remove(id)));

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

  handle(IPC.PROJECT.CHECK_GIT, [stringArg()], isInsideGitRepo);

  // execSync blocks the main process; the span makes that cost visible (spec §4.7).
  handle(IPC.PROJECT.GIT_INIT, [stringArg()], (dirPath) => tel.flow('clubhouse.project.git_init', {}, () => {
      try {
        execSync('git init', { cwd: dirPath, encoding: 'utf-8' });
        return true;
      } catch (err) {
        appLog('core:project', 'error', 'git init failed', {
          meta: { dirPath, error: err instanceof Error ? err.message : String(err) },
        });
        return false;
      }
    }, { classify: (ok) => (ok ? 'ok' : { error: 'git_init_failed' }) }));

  handle(IPC.PROJECT.UPDATE, [stringArg(), objectArg()], projectStore.update);

  handle(IPC.PROJECT.PICK_ICON, [stringArg()], async (projectId) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: 'Choose Project Icon',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return projectStore.setIcon(projectId, result.filePaths[0]);
  });

  handle(IPC.PROJECT.REORDER, [arrayArg(stringArg())], projectStore.reorder);
  handle(IPC.PROJECT.READ_ICON, [stringArg()], projectStore.readIconData);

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

  handle(IPC.PROJECT.SAVE_CROPPED_ICON, [stringArg(), stringArg({ maxLength: ICON_DATA_URL_MAX_LENGTH })], projectStore.saveCroppedIcon);

  handle(IPC.PROJECT.LIST_CLUBHOUSE_FILES, [stringArg()], async (projectPath) => {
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
  });

  handle(IPC.PROJECT.RESET_PROJECT, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    const clubhouseDir = path.join(projectPath, '.clubhouse');
    try { await fsp.access(clubhouseDir); } catch { return true; }
    appLog('core:project', 'warn', 'Resetting project .clubhouse directory', { meta: { projectPath } });
    try { await resetProjectDirectory(projectPath); return true; }
    catch (err) {
      appLog('core:project', 'error', 'Failed to reset project directory', { meta: { projectPath, error: err instanceof Error ? err.message : String(err) } });
      return false;
    }
  });

  handle(IPC.PROJECT.READ_LAUNCH_WRAPPER, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    try {
      return await readLaunchWrapper(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read launch wrapper', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return undefined;
    }
  });

  handle(IPC.PROJECT.WRITE_LAUNCH_WRAPPER, [stringArg(), objectArg({ optional: true })], async (projectPath, wrapper: unknown) => {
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
  });

  handle(IPC.PROJECT.READ_MCP_CATALOG, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    try {
      return await readMcpCatalog(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read MCP catalog', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }
  });

  handle(IPC.PROJECT.WRITE_MCP_CATALOG, [stringArg(), arrayArg(objectArg())], async (projectPath, catalog: unknown[]) => {
    await assertAllowedPath(projectPath);
    try {
      await writeMcpCatalog(projectPath, catalog as any[]);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write MCP catalog', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  });

  handle(IPC.PROJECT.READ_DEFAULT_MCPS, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    try {
      return await readDefaultMcps(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read default MCPs', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }
  });

  handle(IPC.PROJECT.WRITE_DEFAULT_MCPS, [stringArg(), arrayArg(stringArg())], async (projectPath, mcpIds: string[]) => {
    await assertAllowedPath(projectPath);
    try {
      await writeDefaultMcps(projectPath, mcpIds);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write default MCPs', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  });

  handle(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT, [stringArg()], async (projectPath) => {
    try {
      return await readWrapperCatalogSnapshot(projectPath);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to read wrapper catalog snapshot', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      return undefined;
    }
  });

  handle(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT, [stringArg(), objectArg({ optional: true })], async (projectPath, snapshot: unknown) => {
    try {
      await writeWrapperCatalogSnapshot(projectPath, (snapshot as any) || undefined);
    } catch (err) {
      appLog('core:project', 'error', 'Failed to write wrapper catalog snapshot', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }
  });
  registerHandoffArtifactHandlers();
}
