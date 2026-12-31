import type { HandoffTransferBounds } from '../shared/handoff-manifest';
import type { HandoffSecretSettings } from '../shared/handoff-secret-settings';
import type { ArtifactPreviewValue } from '../shared/received-artifact-previews';
import type { ArtifactHumanResult, ArtifactOfferView, ArtifactPickRequest, ArtifactPickValue, ArtifactSaveRequest, ArtifactSaveValue } from '../shared/handoff-artifacts';
import type { ProjectLinksOp, ProjectLinksView } from '../shared/project-links';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { LaunchWrapperConfig, McpCatalogEntry, WrapperCatalogSnapshot } from '../shared/types';
import { typedInvoke, type IpcResponse } from '../shared/ipc-types';
import type { ProjectState, ProjectStateChange, ProjectStateOp } from '../shared/project-state';

export const project = {
  project: {
  list: request<[]>(IPC.PROJECT.LIST, 0),
  add: request<[path: string]>(IPC.PROJECT.ADD, 1),
  remove: request<[id: string]>(IPC.PROJECT.REMOVE, 1),
  pickDirectory: () =>
    typedInvoke(
      (channel, ...args) => ipcRenderer.invoke(channel, ...args),
      IPC.PROJECT.PICK_DIR,
    ),
  checkGit: request<[dirPath: string]>(IPC.PROJECT.CHECK_GIT, 1),
  /** Each project's git remote as a key, by project id (#3066). */
  hydrateProjectLinks: request<[legacy: unknown], ProjectLinksView>(IPC.PROJECT.LINKS_HYDRATE, 1),
  changeProjectLinks: request<[op: ProjectLinksOp], ProjectLinksView>(IPC.PROJECT.LINKS_APPLY, 1),
  onProjectLinksChanged: subscription<[view: ProjectLinksView]>(IPC.PROJECT.LINKS_CHANGED),
  getHandoffTransferBounds: request<[projectId: string], HandoffTransferBounds>(IPC.PROJECT.GET_HANDOFF_TRANSFER_BOUNDS, 1),
  setHandoffTransferBounds: request<[projectId: string, bounds: HandoffTransferBounds], HandoffTransferBounds>(
    IPC.PROJECT.SET_HANDOFF_TRANSFER_BOUNDS, 2),
  getHandoffSecretSettings: request<[projectId: string], HandoffSecretSettings>(IPC.PROJECT.GET_HANDOFF_SECRET_SETTINGS, 1),
  setHandoffSecretSettings: request<[projectId: string, paths: string[]], HandoffSecretSettings>(IPC.PROJECT.SET_HANDOFF_SECRET_SETTINGS, 2),
  getRepoKeys: request<[], Record<string, string>>(IPC.PROJECT.REPO_KEYS, 0),
  gitInit: request<[dirPath: string]>(IPC.PROJECT.GIT_INIT, 1),
  update: request<[id: string, updates: Record<string, unknown>]>(IPC.PROJECT.UPDATE, 2),
  reorder: request<[orderedIds: string[]]>(IPC.PROJECT.REORDER, 1),
  readIcon: request<[filename: string]>(IPC.PROJECT.READ_ICON, 1),
  pickImage: request<[]>(IPC.PROJECT.PICK_IMAGE, 0),
  saveCroppedIcon: request<[projectId: string, dataUrl: string]>(IPC.PROJECT.SAVE_CROPPED_ICON, 2),
  reviewAgentFolders: request<[projectId: string], IpcResponse<typeof IPC.PROJECT.REVIEW_AGENT_FOLDERS>>(IPC.PROJECT.REVIEW_AGENT_FOLDERS, 1),
  deleteAgentFolder: request<[projectId: string, name: string, permanent: boolean], IpcResponse<typeof IPC.PROJECT.DELETE_AGENT_FOLDER>>(IPC.PROJECT.DELETE_AGENT_FOLDER, 3),
  listClubhouseFiles: request<[projectPath: string], string[]>(IPC.PROJECT.LIST_CLUBHOUSE_FILES, 1),
  resetProject: request<[projectPath: string], boolean>(IPC.PROJECT.RESET_PROJECT, 1),
  readLaunchWrapper: request<[projectPath: string]>(IPC.PROJECT.READ_LAUNCH_WRAPPER, 1),
  writeLaunchWrapper: request<[projectPath: string, wrapper: LaunchWrapperConfig]>(IPC.PROJECT.WRITE_LAUNCH_WRAPPER, 2),
  readMcpCatalog: request<[projectPath: string]>(IPC.PROJECT.READ_MCP_CATALOG, 1),
  writeMcpCatalog: request<[projectPath: string, catalog: McpCatalogEntry[]]>(IPC.PROJECT.WRITE_MCP_CATALOG, 2),
  readDefaultMcps: request<[projectPath: string]>(IPC.PROJECT.READ_DEFAULT_MCPS, 1),
  writeDefaultMcps: request<[projectPath: string, mcpIds: string[]]>(IPC.PROJECT.WRITE_DEFAULT_MCPS, 2),
  readWrapperCatalogSnapshot: request<[projectPath: string], WrapperCatalogSnapshot | undefined>(IPC.PROJECT.READ_WRAPPER_CATALOG_SNAPSHOT, 1),
  writeWrapperCatalogSnapshot: request<[projectPath: string, snapshot: WrapperCatalogSnapshot | undefined], void>(
    IPC.PROJECT.WRITE_WRAPPER_CATALOG_SNAPSHOT, 2),
  /** The stored pins, inactive marks and activity; the first window ever hands over `legacy`, its localStorage copy (#2458). */
  hydrateState: request<[legacy: ProjectState], ProjectState>(IPC.PROJECT.STATE_HYDRATE, 1),
  /** Apply one op in main. `seq` counts up per window; broadcasts acknowledge it. */
  applyStateOp: request<[clientId: string, seq: number, op: ProjectStateOp], void>(IPC.PROJECT.STATE_APPLY, 3),
  onStateChanged: subscription<[change: ProjectStateChange]>(IPC.PROJECT.STATE_CHANGED),
  /** The project list was written, by this window or anything else (#2597). */
  onChanged: subscription(IPC.PROJECT.CHANGED),
  /** A repository import here may read differently; list them again (#5470). */
  onImportsChanged: subscription(IPC.PROJECT.IMPORTS_CHANGED),
  listImports: () => typedInvoke((channel, ...args) => ipcRenderer.invoke(channel, ...args), IPC.PROJECT.IMPORT_LIST),
  cancelImport: (importId: string, destination: string) => typedInvoke(
    (channel, ...args) => ipcRenderer.invoke(channel, ...args), IPC.PROJECT.IMPORT_CANCEL, importId, destination),
  pickHandoffArtifact: request<[request: ArtifactPickRequest], ArtifactHumanResult<ArtifactPickValue>>(IPC.PROJECT.PICK_HANDOFF_ARTIFACT, 1),
  listHandoffArtifactOffers: request<[refresh?: string], ArtifactHumanResult<ArtifactOfferView[]>>(IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS, 1),
  saveHandoffArtifact: request<[request: ArtifactSaveRequest], ArtifactHumanResult<ArtifactSaveValue>>(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, 1),
  previewHandoffArtifact: request<[request: { id: string }], ArtifactHumanResult<ArtifactPreviewValue>>(IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT, 1),
  },
};
