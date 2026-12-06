import type { ProjectAgentDefaultsPatch } from '../../shared/types';
import type { RemoteProjectDefaults } from '../../shared/remote-project-management';
import * as settings from './agent-settings-service';
import { saveProjectUserDefaults } from './config-provenance-service';
import { validateCommandPrefix } from './command-prefix-validation';
export { previewProjectReset, resetProjectDirectory } from './project-reset';

export async function readRemoteProjectDefaults(projectPath: string): Promise<RemoteProjectDefaults> {
  const [agentDefaults, wrapper, catalog, defaultMcps, catalogSnapshot] = await Promise.all([
    settings.readProjectAgentDefaults(projectPath, { strict: true }), settings.readLaunchWrapper(projectPath, { strict: true }),
    settings.readMcpCatalog(projectPath), settings.readDefaultMcps(projectPath, { strict: true }), settings.readWrapperCatalogSnapshot(projectPath),
  ]);
  // Never echo stored launch wrapper env values in remote defaults responses.
  const sanitizedWrapper = wrapper
    ? (() => {
        const { env: _env, ...rest } = wrapper;
        return rest;
      })()
    : null;
  return { agentDefaults, wrapper: sanitizedWrapper, catalog, defaultMcps, catalogSnapshot: catalogSnapshot ?? null };
}

export function validateRemoteDefaultsPatch(input: unknown, baseline: RemoteProjectDefaults): asserts input is Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Give changed project defaults as an object.');
  const patch = input as Record<string, unknown>;
  const allowed = ['agentDefaults', 'defaultMcps', 'removeWrapper', 'acknowledgeCatalog'];
  if (Object.keys(patch).some(key => !allowed.includes(key))) throw new Error('Unknown project default setting.');
  if (patch.agentDefaults !== undefined) {
    const defaults = patch.agentDefaults;
    if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) throw new Error('Agent defaults must be an object.');
    for (const [key, value] of Object.entries(defaults)) {
      if (key === 'sourceControlProvider' && (value === null || value === 'github' || value === 'azure-devops')) continue;
      if (key === 'helperAuto' && (value === null || value === 'off')) continue;
      if (key === 'commandPrefix' && (value === null || typeof value === 'string')) { if (value) validateCommandPrefix(value); continue; }
      if (key === 'freeAgentMode' && value === null) continue; // The local page can clear this retired default.
      throw new Error(`The project settings page cannot edit ${key}. Legacy defaults stay read-only.`);
    }
  }
  if (patch.defaultMcps !== undefined) {
    const eligible = new Set([...baseline.catalog.map(item => item.id), ...(baseline.catalogSnapshot?.lastSeenCatalog.map(item => item.id) ?? []), ...baseline.defaultMcps]);
    if (!Array.isArray(patch.defaultMcps) || !patch.defaultMcps.every(id => typeof id === 'string' && eligible.has(id)) || new Set(patch.defaultMcps).size !== patch.defaultMcps.length) throw new Error('Choose MCP IDs from the receiving project catalog.');
  }
  for (const key of ['removeWrapper', 'acknowledgeCatalog']) if (patch[key] !== undefined && typeof patch[key] !== 'boolean') throw new Error(`${key} must be a boolean.`);
  if (patch.removeWrapper === true && Object.keys(patch).some(key => key !== 'removeWrapper')) throw new Error('Remove the wrapper separately from other changes.');
}

/** Local writers preserve plugin-owned/legacy fields and the settings write queue. */
export async function saveRemoteProjectDefaults(projectPath: string, patch: Record<string, unknown>, current: RemoteProjectDefaults): Promise<void> {
  validateRemoteDefaultsPatch(patch, current);
  if (patch.agentDefaults) await saveProjectUserDefaults(projectPath, patch.agentDefaults as ProjectAgentDefaultsPatch);
  if (patch.defaultMcps) await settings.writeDefaultMcps(projectPath, patch.defaultMcps as string[]);
  if (patch.acknowledgeCatalog === true) await settings.writeWrapperCatalogSnapshot(projectPath, { lastSeenCatalog: current.catalog, lastSeenAt: new Date().toISOString() });
  if (patch.removeWrapper === true) {
    await settings.writeLaunchWrapper(projectPath, undefined); await settings.writeMcpCatalog(projectPath, []);
    await settings.writeDefaultMcps(projectPath, []); await settings.writeWrapperCatalogSnapshot(projectPath, undefined);
  }
}
