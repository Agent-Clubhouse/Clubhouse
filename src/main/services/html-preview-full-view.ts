import { app, shell } from 'electron';
import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import { pathToFileURL } from 'url';
import { verifyWindowsQuarantineRoot } from './handoff-quarantine-windows';
import { HTML_PREVIEW_LIMITS } from '../../shared/html-preview';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { logFailure } from './log-failure';
const TTL = 24 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');
const root = () =>
  path.join(app.getPath(process.platform === 'win32' ? 'userData' : 'temp'), 'clubhouse-html-full-view');
async function privateRoot(create: boolean): Promise<string | undefined> {
  const folder = root();
  let created = false;
  if (create)
    try {
      await fs.mkdir(folder, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('Private HTML copy folder unavailable.');
    }
  const stat = await fs.lstat(folder).catch((): undefined => undefined);
  if (
    !stat ||
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
  )
    return undefined;
  if (process.platform === 'win32')
    try {
      await verifyWindowsQuarantineRoot(folder, created);
    } catch {
      // telemetry-exempt: a failed owner-only DACL/ancestor check refuses browser export without logging paths or native command details.
      return undefined;
    }
  return folder;
}
/** Sweep only our expired, unchanged two-file copies. User edits/extra files/links are retained. */
export async function sweepHtmlFullViews(now = Date.now()): Promise<void> {
  const folder = await privateRoot(false);
  if (!folder) return;
  const entries = await fs.readdir(folder);
  if (entries.length > 512) return;
  for (const id of entries) {
    if (!uuid.test(id)) continue;
    const dir = path.join(folder, id),
      stat = await fs.lstat(dir, { bigint: true }).catch((): undefined => undefined);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    try {
      const names = (await fs.readdir(dir)).sort();
      if (JSON.stringify(names) !== JSON.stringify(['.owner.json', 'index.html'])) continue;
      const marker = path.join(dir, '.owner.json'),
        file = path.join(dir, 'index.html');
      const [ownerStat, fileStat] = await Promise.all([fs.lstat(marker, { bigint: true }), fs.lstat(file, { bigint: true })]);
      if (
        !ownerStat.isFile() ||
        ownerStat.isSymbolicLink() ||
        ownerStat.nlink !== 1n ||
        ownerStat.size > 1024n ||
        !fileStat.isFile() ||
        fileStat.isSymbolicLink() ||
        fileStat.nlink !== 1n ||
        fileStat.size > BigInt(HTML_PREVIEW_LIMITS.sourceBytes)
      )
        continue;
      const owner = JSON.parse(await fs.readFile(marker, 'utf8')) as {
        version?: unknown;
        id?: unknown;
        createdAt?: unknown;
        sha256?: unknown;
      };
      if (
        owner.version !== 1 ||
        owner.id !== id ||
        typeof owner.createdAt !== 'number' ||
        !Number.isFinite(owner.createdAt) ||
        now - owner.createdAt < TTL ||
        owner.createdAt < 0
      )
        continue;
      if (digest(await fs.readFile(file)) !== owner.sha256) continue;
      const after = await fs.lstat(file, { bigint: true }),
        parent = await fs.lstat(dir, { bigint: true }),
        markerAfter = await fs.lstat(marker, { bigint: true });
      if (
        !sameExactFileIdentity(after, fileStat) ||
        after.mtimeNs !== fileStat.mtimeNs ||
        after.size !== fileStat.size ||
        !sameExactFileIdentity(markerAfter, ownerStat) ||
        markerAfter.mtimeNs !== ownerStat.mtimeNs ||
        markerAfter.size !== ownerStat.size ||
        markerAfter.isSymbolicLink() ||
        !sameExactFileIdentity(parent, stat) ||
        parent.isSymbolicLink()
      )
        continue;
      await fs.unlink(file);
      await fs.unlink(marker);
      await fs.rmdir(dir);
    } catch (err) {
      // telemetry-exempt: unknown/changed/locked copies are retained, never recovered or followed.
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        logFailure('core:file', 'Failed to remove expired HTML full-view copy', err);
      }
    }
  }
}
/** Only a main-frame, explicit UI action reaches here; the guest has no such API. */
export async function openHtmlFullView(source: string): Promise<void> {
  if (Buffer.byteLength(source, 'utf8') > HTML_PREVIEW_LIMITS.sourceBytes)
    throw new Error('This loaded snapshot is too large to open as a temporary HTML copy.');
  const folder = await privateRoot(true);
  if (!folder) throw new Error('A private temporary HTML-copy folder is unavailable. Source is still available.');
  await sweepHtmlFullViews();
  const id = randomUUID(),
    dir = path.join(folder, id);
  await fs.mkdir(dir, { mode: 0o700 });
  const file = path.join(dir, 'index.html');
  await fs.writeFile(file, source, { flag: 'wx', mode: 0o600 });
  await fs.writeFile(
    path.join(dir, '.owner.json'),
    JSON.stringify({ version: 1, id, createdAt: Date.now(), sha256: digest(source) }),
    { flag: 'wx', mode: 0o600 },
  );
  try {
    await shell.openExternal(pathToFileURL(file).href);
  } catch {
    // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
    throw new Error('The system HTML/browser handler could not open this copy. Source is still available.');
  }
}
