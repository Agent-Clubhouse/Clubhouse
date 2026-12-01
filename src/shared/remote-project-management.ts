/** Additive REST contract; Annex and MobileCommand versions stay unchanged. */
export const PROJECT_MANAGEMENT_CAPABILITY = {
  version: 1,
  add: '/api/v1/mobile/projects/add',
  preview: '/api/v1/mobile/projects/{projectId}/close-preview',
  close: '/api/v1/mobile/projects/{projectId}/close',
  settings: '/api/v1/mobile/projects/{projectId}/settings',
  approval: 'grant.answer',
} as const;
export type ProjectManagementOperation = 'add' | 'preview' | 'close' | 'settings' | 'update';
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
  project?: RemoteProjectSettings;
  orchestrators?: Array<{ id: string; name: string }>;
}
