/** Agents' picture files. */
import { assertRemoteManagementAuthority } from './remote-management-authority';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { app } from 'electron';
import { pathExists } from './fs-utils';

// --- Agent icon storage ---

export async function getAgentIconsDir(): Promise<string> {
  const dirName = app.isPackaged ? '.clubhouse' : '.clubhouse-dev';
  const dir = path.join(app.getPath('home'), dirName, 'agent-icons');
  assertRemoteManagementAuthority();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Stage a uniquely named image; `updateDurable` owns postcommit cleanup.
 * The name follows the content and upload, so a
 * window can tell a new image from the old without reading it.
 */
export async function writeAgentIconFile(agentId: string, bytes: Uint8Array, extension: string): Promise<string> {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const filename = `${agentId}.${hash}.${randomUUID()}.${extension}`;
  const destination = path.join(await getAgentIconsDir(), filename);
  assertRemoteManagementAuthority();
  await fsp.writeFile(destination, bytes, { flag: 'wx' });
  // Old images remain until the referencing metadata has committed.

  return filename;
}

const AGENT_ICON_MIME: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

/** Where an agent icon file is, or null for a name outside the icons folder. */
export async function agentIconFilePath(filename: string): Promise<string | null> {
  const iconsDir = await getAgentIconsDir();
  const filePath = path.resolve(iconsDir, filename);
  return filePath.startsWith(iconsDir + path.sep) ? filePath : null;
}

/** Read an agent icon file and return a data URL, or null if not found. */
export async function readAgentIconData(filename: string): Promise<string | null> {
  const filePath = await agentIconFilePath(filename);
  if (!filePath || !(await pathExists(filePath))) return null;
  const data = await fsp.readFile(filePath);
  const mime = AGENT_ICON_MIME[path.extname(filename).toLowerCase()] ?? 'image/png';
  return `data:${mime};base64,${data.toString('base64')}`;
}

/** Remove the icon file for an agent, except `keep` if given. */
export async function removeAgentIconFile(agentId: string, keep?: string): Promise<void> {
  const iconsDir = await getAgentIconsDir();
  try {
    const files = await fsp.readdir(iconsDir);
    for (const file of files) {
      if (file.startsWith(agentId + '.') && file !== keep) {
        assertRemoteManagementAuthority();
        await fsp.unlink(path.join(iconsDir, file));
      }
    }
  } catch {
    assertRemoteManagementAuthority();
    // icons dir may not exist yet
  }
}
