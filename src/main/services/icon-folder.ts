/** Picture files of the agents or the projects, each kind in its own folder of the Clubhouse base dir. */
import { createHash, randomUUID } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { getBaseDirPath } from './base-dir';
import { pathExists } from './fs-utils';
import { assertRemoteManagementAuthority } from './remote-management-authority';

const ICON_MIME: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

export function iconFolder(name: 'agent-icons' | 'project-icons') {
  /** Makes the folder when it isn't there. */
  const dir = async (): Promise<string> => {
    const folder = path.join(getBaseDirPath(), name);
    assertRemoteManagementAuthority();
    await fsp.mkdir(folder, { recursive: true });
    return folder;
  };
  /** Where an icon file is, or null for a name outside the folder. */
  const filePath = async (filename: string): Promise<string | null> => {
    const folder = await dir();
    const file = path.resolve(folder, filename);
    return file.startsWith(folder + path.sep) ? file : null;
  };
  /** An icon file as a data URL, or null if not found. */
  const read = async (filename: string): Promise<string | null> => {
    const file = await filePath(filename);
    if (!file || !(await pathExists(file))) return null;
    const mime = ICON_MIME[path.extname(filename).toLowerCase()] ?? 'image/png';
    return `data:${mime};base64,${(await fsp.readFile(file)).toString('base64')}`;
  };
  /**
   * Stage an exclusively named image for the owner's record to name. The name
   * follows the content and upload, so a window can tell a new image from the
   * old without reading it. Old images stay until that record is committed.
   */
  const write = async (id: string, bytes: Uint8Array, extension: string): Promise<string> => {
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    const filename = `${id}.${hash}.${randomUUID()}.${extension}`;
    const file = path.join(await dir(), filename);
    assertRemoteManagementAuthority();
    await fsp.writeFile(file, bytes, { flag: 'wx' });
    return filename;
  };
  return { dir, filePath, read, write };
}
