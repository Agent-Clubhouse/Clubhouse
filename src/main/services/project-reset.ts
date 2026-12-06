import * as fs from 'fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { Project } from '../../shared/types';
import { PROJECT_RESET_EFFECTS, type RemoteProjectResetPreview } from '../../shared/remote-project-management';
import { auditChanged, projectAuditTarget } from './settings-audit';

/** The same .clubhouse deletion used by local Reset project. Never follows symlinks. */
export async function resetProjectDirectory(
  projectPath: string,
  precondition?: () => void,
  onDeleteStarted?: () => void,
): Promise<void> {
  precondition?.();
  await auditChanged('project', 'project.reset', projectAuditTarget(projectPath));
  precondition?.();
  onDeleteStarted?.();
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
  return { projectId: project.id, projectName: project.displayName || project.name, path: project.path, exists, files, totalFiles, truncated: totalFiles > files.length, digest: hash.digest('hex'), effects: PROJECT_RESET_EFFECTS };
}

