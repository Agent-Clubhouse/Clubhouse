import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { Project, ProjectAgentDefaultsPatch } from '../../shared/types';
import type { RemoteProjectDefaults, RemoteProjectResetPreview } from '../../shared/remote-project-management';
import * as settings from './agent-settings-service';
import { saveProjectUserDefaults } from './config-provenance-service';
import { validateCommandPrefix } from './command-prefix-validation';
import { auditChanged, projectAuditTarget } from './settings-audit';

/** The same .clubhouse deletion used by local Reset project. Never follows symlinks. */
export async function resetProjectDirectory(projectPath: string): Promise<void> {
  await auditChanged('project', 'project.reset', projectAuditTarget(projectPath));
  await fs.rm(path.join(projectPath, '.clubhouse'), { recursive: true, force: true });
}

/** Full metadata digest, bounded display list. Read-only; symlinks are listed, not traversed. */
export async function previewProjectReset(project: Project): Promise<RemoteProjectResetPreview> {
  const root = path.join(project.path, '.clubhouse');
  const hash = createHash('sha256');
  const files: string[] = [];
  let totalFiles = 0;
  let exists = true;
  const walk = async (relative: string): Promise<void> => {
    const full = path.join(root, relative);
    const stat = await fs.lstat(full, { bigint: true });
    hash.update(JSON.stringify([relative, String(stat.dev), String(stat.ino), String(stat.mode), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]));
    if (stat.isSymbolicLink()) hash.update(await fs.readlink(full));
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(full)).sort()) await walk(path.join(relative, name));
    } else { totalFiles++; if (files.length < 200) files.push(relative || '.clubhouse'); }
  };
  try { await walk(''); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Only an absent root is an empty reset. A disappearing child invalidates the preview.
    try { await fs.lstat(root); throw error; } catch (rootError) {
      if ((rootError as NodeJS.ErrnoException).code !== 'ENOENT') throw rootError;
      exists = false; hash.update('missing');
    }
  }
  return { projectId: project.id, projectName: project.displayName || project.name, path: project.path, exists, files, totalFiles, truncated: totalFiles > files.length, digest: hash.digest('hex'), effects: 'Permanently delete .clubhouse (including agents, worktrees, canvases and settings), then close this project. Other files stay.' };
}

export async function readRemoteProjectDefaults(projectPath: string): Promise<RemoteProjectDefaults> {
  const [agentDefaults, wrapper, catalog, defaultMcps, catalogSnapshot] = await Promise.all([
    settings.readProjectAgentDefaults(projectPath, { strict: true }), settings.readLaunchWrapper(projectPath, { strict: true }),
    settings.readMcpCatalog(projectPath), settings.readDefaultMcps(projectPath, { strict: true }), settings.readWrapperCatalogSnapshot(projectPath),
  ]);
  return { agentDefaults, wrapper: wrapper ?? null, catalog, defaultMcps, catalogSnapshot: catalogSnapshot ?? null };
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
