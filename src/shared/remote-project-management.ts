import type { ProjectAgentDefaults, LaunchWrapperConfig, McpCatalogEntry, WrapperCatalogSnapshot } from './types';
import type { ImportStatus } from './project-import';
/** What Reset project deletes, said the same way for this computer and another one. */
export const PROJECT_RESET_EFFECTS = 'Permanently delete .clubhouse (including agents, their worktrees and any uncommitted work in them, canvases, saved connections and settings), then close this project. Other files stay.';
/** Leave room for base64 expansion and the remaining fields within the 1 MiB REST body cap. */
export const REMOTE_PROJECT_ICON_MAX_BYTES = 700 * 1024;
export const REMOTE_PROJECT_ICON_MAX_DATA_URL_CHARS = Math.ceil(REMOTE_PROJECT_ICON_MAX_BYTES / 3) * 4 + 'data:image/webp;base64,'.length;
/** Additive REST contract; Annex and MobileCommand versions stay unchanged. */
export const PROJECT_MANAGEMENT_CAPABILITY = {
  version: 1,
  add: '/api/v1/mobile/projects/add',
  preview: '/api/v1/mobile/projects/{projectId}/close-preview',
  close: '/api/v1/mobile/projects/{projectId}/close',
  settings: '/api/v1/mobile/projects/{projectId}/settings',
  defaults: '/api/v1/mobile/projects/{projectId}/defaults',
  resetPreview: '/api/v1/mobile/projects/{projectId}/reset-preview',
  reset: '/api/v1/mobile/projects/{projectId}/reset',
  imports: '/api/v1/mobile/projects/imports',
  cancelImport: '/api/v1/mobile/projects/imports/cancel',
  approval: 'grant.answer',
} as const;
export type ProjectManagementOperation = 'add' | 'preview' | 'close' | 'settings' | 'update' | 'defaults' | 'save-defaults' | 'reset-preview' | 'reset' | 'imports' | 'cancel-import';
export interface RemoteProjectSettings {
  id: string; name: string; displayName?: string; path: string; color?: string; icon?: string; orchestrator?: string;
}
export interface ProjectManagementResult {
  status: 'completed' | 'queued' | 'needs_approval' | 'refused' | 'unavailable' | 'indeterminate';
  computer: string;
  message?: string;
  reason?: string;
  requestId?: string;
  preview?: unknown;
  defaults?: RemoteProjectDefaults;
  reset?: RemoteProjectResetPreview;
  imports?: ImportStatus[];
  importCancellation?: { status: string; receipt: ImportStatus };
  project?: RemoteProjectSettings;
  orchestrators?: Array<{ id: string; name: string }>;
}

export interface RemoteProjectDefaults {
  agentDefaults: ProjectAgentDefaults;
  wrapper: LaunchWrapperConfig | null;
  catalog: McpCatalogEntry[];
  defaultMcps: string[];
  catalogSnapshot: WrapperCatalogSnapshot | null;
}
export interface RemoteProjectResetPreview {
  projectId: string; projectName: string; path: string; exists: boolean; files: string[]; totalFiles: number; truncated: boolean; digest: string; effects: string;
}

export type RemoteLaunchWrapperWriteResult =
  | { configured: false }
  | { configured: true; binary: string; separator: string; envNames: string[]; hasEnv: boolean };
