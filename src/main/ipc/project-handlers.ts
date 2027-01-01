import { resetProjectDirectory } from '../services/project-reset';
import { hydrateProjectLinks, changeProjectLinks, projectLinksStore } from '../services/project-links-store';
import { getHandoffTransferBounds, setHandoffTransferBounds } from '../services/handoff-transfer-settings';
import { getHandoffSecretSettings, setHandoffSecretSettings } from '../services/handoff-secret-settings';
import { HANDOFF_SECRET_MAX_PATHS } from '../../shared/handoff-secret-settings';
import { dialog, BrowserWindow } from 'electron';
import { execSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { IPC } from '../../shared/ipc-channels';
import { ICON_DATA_URL_MAX_LENGTH } from '../../shared/icon-limits';
import { reservedAgentFolders } from '../services/agent-durable-creation';
import { reviewUntrackedAgentFolders } from '../services/agent-folder-review';
import { deleteLeftoverFolder, lastChanged } from '../services/agent-folder-removal';
import { assertNoQuickAgentsIn } from '../services/agent-delete';
import { agentsDir } from '../services/agent-worktree-plan';
import { peekDurableConfigsChecked, peekCachedDurableConfigs } from '../services/agent-config-queries';
import * as projectStore from '../services/project-store';
import { repoKeysFor } from '../services/project-repo-keys';
import { registerProjectFolder } from '../services/project-add';
import { readLaunchWrapper, writeLaunchWrapper, readMcpCatalog, writeMcpCatalog, readDefaultMcps, writeDefaultMcps, readWrapperCatalogSnapshot, writeWrapperCatalogSnapshot } from '../services/agent-settings-service';
import { appLog } from '../services/log-service';
import { isInsideGitRepo } from '../services/git-service';
import { tel } from '../telemetry/facade';
import { arrayArg, booleanArg, numberArg, objectArg, stringArg } from './validation';
import { handle, handleNoArgs } from './handle';
import { pickImageDataUrl } from './pick-image';
import { assertAllowedPath } from '../services/path-sandbox';
import { errorText } from '../../shared/error-text';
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

/** Runs `work` for a project, logging a failure as `message` before passing it on. */
async function loggingFailure<T>(message: string, projectPath: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    appLog('core:project', 'error', message, { meta: { projectPath, error: errorText(err) } });
    throw err;
  }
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

  handleNoArgs(IPC.PROJECT.LIST, async () => projectStore.list());

  // A folder that's already a project returns that project (#3236), which the window selects.
  handle(IPC.PROJECT.ADD, [stringArg()], async (dirPath) => (await registerProjectFolder(dirPath)).project);
  handle(IPC.PROJECT.REMOVE, [stringArg()], (id) => tel.flow('clubhouse.project.remove', {}, () => projectStore.remove(id)));

  handleNoArgs(IPC.PROJECT.PICK_DIR, async (): Promise<IpcResponse<typeof IPC.PROJECT.PICK_DIR>> => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Project Directory',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  handleNoArgs(IPC.PROJECT.REPO_KEYS, async () => repoKeysFor(await projectStore.list()));

  handle(IPC.PROJECT.CHECK_GIT, [stringArg()], isInsideGitRepo);

  // execSync blocks the main process; the span makes that cost visible (spec §4.7).
  handle(IPC.PROJECT.GIT_INIT, [stringArg()], (dirPath) => tel.flow('clubhouse.project.git_init', {}, () => {
      try {
        execSync('git init', { cwd: dirPath, encoding: 'utf-8' });
        return true;
      } catch (err) {
        // telemetry-exempt: logged, and the git_init flow records it as git_init_failed
        appLog('core:project', 'error', 'git init failed', {
          meta: { dirPath, error: errorText(err) },
        });
        return false;
      }
    }, { classify: (ok) => (ok ? 'ok' : { error: 'git_init_failed' }) }));

  handle(IPC.PROJECT.UPDATE, [stringArg(), objectArg()], projectStore.update);

  handle(IPC.PROJECT.REORDER, [arrayArg(stringArg())], projectStore.reorder);
  handle(IPC.PROJECT.READ_ICON, [stringArg()], projectStore.readIconData);

  handleNoArgs(IPC.PROJECT.PICK_IMAGE, () => pickImageDataUrl('Choose Image'));

  handle(IPC.PROJECT.SAVE_CROPPED_ICON, [stringArg(), stringArg({ maxLength: ICON_DATA_URL_MAX_LENGTH })], projectStore.saveCroppedIcon);

  const localProject = async (projectId: string) => {
    const registry = await projectStore.peekProjectsChecked({ strict: true });
    const project = registry.readable && registry.projects.find(item => item.id === projectId);
    if (!project) throw new Error('The local project could not be verified.');
    await assertAllowedPath(project.path, { redactPath: true });
    return project;
  };

  /** Every folder a saved, loaded or in-progress agent of this project uses, or null when that isn't certain. */
  const agentFoldersInUse = (project: { id: string; path: string }) => async () => {
    const current = await projectStore.peekProjectsChecked({ strict: true });
    if (!current.readable || !current.projects.some(item => item.id === project.id && item.path === project.path)) return null;
    // The worktree belongs to the store of the project it runs in, including
    // helpers whose parent is in another project. Dispatcher helper storage
    // is separate. Keep paths from every row, including failed and disposed.
    const saved = await peekDurableConfigsChecked(project.path, { strict: true, confined: true });
    const loaded = peekCachedDurableConfigs(project.path);
    if (!saved.readable || loaded.state === 'too_large' || !loaded.current()) return null;
    const agents = loaded.state === 'loaded' ? [...saved.agents, ...loaded.agents] : saved.agents;
    const tracked = new Set(reservedAgentFolders(project.path));
    for (const agent of agents) {
      if (agent.worktreePath === undefined) continue;
      const folder = agent.worktreePath;
      // Collapsing a parent component across a link can identify a different
      // directory. An uncertain spelling makes the inventory incomplete.
      if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder !== path.resolve(folder)) return null;
      tracked.add(folder);
    }
    return tracked;
  };

  handle(IPC.PROJECT.REVIEW_AGENT_FOLDERS, [stringArg({ maxLength: 128 })], async (projectId): Promise<IpcResponse<typeof IPC.PROJECT.REVIEW_AGENT_FOLDERS>> => {
    const project = await localProject(projectId);
    const inventory = await reviewUntrackedAgentFolders(project.path, agentFoldersInUse(project));
    // One allowance for the whole list; a folder reached too late is shown without a date.
    const until = Date.now() + 4000;
    for (const row of inventory.rows) {
      const { changed, more } = await lastChanged(path.join(agentsDir(project.path), row.name), 20_000, until);
      Object.assign(row, { changed }, more && { changedPartial: true });
    }
    return inventory;
  });

  handle(IPC.PROJECT.DELETE_AGENT_FOLDER, [stringArg({ maxLength: 128 }), stringArg({ maxLength: 1024 }), booleanArg()],
    async (projectId, name, permanent): Promise<IpcResponse<typeof IPC.PROJECT.DELETE_AGENT_FOLDER>> => {
      const project = await localProject(projectId);
      return deleteLeftoverFolder(project.path, name, permanent, agentFoldersInUse(project), assertNoQuickAgentsIn);
    });

  handle(IPC.PROJECT.LIST_CLUBHOUSE_FILES, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    const clubhouseDir = path.join(projectPath, '.clubhouse');
    try {
      await fsp.access(clubhouseDir);
    } catch {
      return []; // telemetry-exempt: the directory does not exist — expected path
    }
    return loggingFailure('Failed to list .clubhouse files', projectPath, async () => {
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
    }).catch((): string[] => []);
  });

  handle(IPC.PROJECT.RESET_PROJECT, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    const clubhouseDir = path.join(projectPath, '.clubhouse');
    try { await fsp.access(clubhouseDir); } catch { /* telemetry-exempt: no .clubhouse directory is already reset */ return true; }
    appLog('core:project', 'warn', 'Resetting project .clubhouse directory', { meta: { projectPath } });
    return loggingFailure('Failed to reset project directory', projectPath, async () => {
      await resetProjectDirectory(projectPath);
      return true;
    }).catch((): boolean => false);
  });

  handle(IPC.PROJECT.READ_LAUNCH_WRAPPER, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    return loggingFailure('Failed to read launch wrapper', projectPath, () => readLaunchWrapper(projectPath)).catch((): undefined => undefined);
  });

  handle(IPC.PROJECT.WRITE_LAUNCH_WRAPPER, [stringArg(), objectArg({ optional: true })], async (projectPath, wrapper: unknown) => {
    await assertAllowedPath(projectPath);
    await loggingFailure('Failed to write launch wrapper', projectPath, async () => {
      if (wrapper && (typeof wrapper !== 'object' || !('binary' in wrapper) || !('orchestratorMap' in wrapper))) {
        throw new Error('Invalid launch wrapper config: must have binary and orchestratorMap');
      }
      await writeLaunchWrapper(projectPath, (wrapper as any) || undefined);
    });
  });

  handle(IPC.PROJECT.READ_MCP_CATALOG, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    return loggingFailure('Failed to read MCP catalog', projectPath, () => readMcpCatalog(projectPath)).catch((): [] => []);
  });

  handle(IPC.PROJECT.WRITE_MCP_CATALOG, [stringArg(), arrayArg(objectArg())], async (projectPath, catalog: unknown[]) => {
    await assertAllowedPath(projectPath);
    await loggingFailure('Failed to write MCP catalog', projectPath, () => writeMcpCatalog(projectPath, catalog as any[]));
  });

  handle(IPC.PROJECT.READ_DEFAULT_MCPS, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    return loggingFailure('Failed to read default MCPs', projectPath, () => readDefaultMcps(projectPath)).catch((): [] => []);
  });

  handle(IPC.PROJECT.WRITE_DEFAULT_MCPS, [stringArg(), arrayArg(stringArg())], async (projectPath, mcpIds: string[]) => {
    await assertAllowedPath(projectPath);
    await loggingFailure('Failed to write default MCPs', projectPath, () => writeDefaultMcps(projectPath, mcpIds));
  });

  handle(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT, [stringArg()], async (projectPath) => {
    await assertAllowedPath(projectPath);
    return loggingFailure('Failed to read wrapper catalog snapshot', projectPath, () => readWrapperCatalogSnapshot(projectPath)).catch((): undefined => undefined);
  });

  handle(IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT, [stringArg(), objectArg({ optional: true })], async (projectPath, snapshot: unknown) => {
    await assertAllowedPath(projectPath);
    await loggingFailure('Failed to write wrapper catalog snapshot', projectPath, () => writeWrapperCatalogSnapshot(projectPath, (snapshot as any) || undefined));
  });
  registerHandoffArtifactHandlers();
}
