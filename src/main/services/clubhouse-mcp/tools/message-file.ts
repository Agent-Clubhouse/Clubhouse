import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';

/** Caller-controlled task ids and filename hints are metadata, never storage paths. */
export async function createMessageFile(content: string, storageRoot: string, checkRoot?: () => Promise<void>): Promise<string> {
  await checkRoot?.();
  const directory = await fs.mkdtemp(path.join(storageRoot, `clubhouse-a2a-${Date.now()}-`));
  const file = path.join(directory, `${randomUUID()}.md`);
  try {
    await checkRoot?.();
    // Exclusive creation rejects existing files and symlinks atomically on every platform.
    await fs.writeFile(file, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return file;
  } catch (error) {
    // Remove only an empty directory; never follow or overwrite an unexpected entry.
    await (async () => {
      await checkRoot?.();
      await fs.rmdir(directory);
    })().catch(() => {});
    throw error;
  }
}

export async function removeMessageFile(file: string): Promise<void> {
  await fs.unlink(file).catch(() => {});
  await fs.rmdir(path.dirname(file)).catch(() => {});
}
