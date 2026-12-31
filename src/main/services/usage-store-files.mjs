// The usage store's files on disk (usage-attribution-store.ts): which day files
// are in retention, and how one is opened safely. Plain ESM with typings beside
// it, so scripts/usage-rollup.mjs admits exactly what the app does.
//
// What is checked, by platform:
// - macOS and Linux: the folder is a real one and the file a regular one, both
//   owned by this user (uid); the file has one link (nlink 1) and is opened with
//   O_NOFOLLOW; the open file and the folder are the ones checked (dev and inode).
// - Windows: the folder is a real one and the file a regular one with one link,
//   by lstat before opening and fstat after. No owner, dev or inode check, and
//   no O_NOFOLLOW, so a file swapped between the two checks isn't detected.
import fs from 'node:fs';
import path from 'node:path';

export const USAGE_STORE_RETENTION_DAYS = null;
/** Far past any real day (about 400,000 turns). The app writes no larger file, and no reader takes one. */
export const USAGE_DAY_FILE_MAX_BYTES = 256 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;
const DAY_FILE = /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const windows = process.platform === 'win32';
const refused = () => Object.assign(new Error('Not a plain usage file or folder'), { code: 'EUNSAFE' });
const ours = (stat) => windows || stat.uid === process.getuid();
// Windows can report another device number for a path than for an open file.
const same = (a, b) => windows || (a.dev === b.dev && a.ino === b.ino);

/** The UTC day a day file's name says, or undefined for any other name. */
export const usageFileDay = (name) => DAY_FILE.exec(name)?.[1];

export const oldestKeptUsageDay = (now, retentionDays = USAGE_STORE_RETENTION_DAYS) =>
  retentionDays === null ? undefined : new Date(now - (retentionDays - 1) * DAY_MS).toISOString().slice(0, 10);

/** The stat of a real folder of this user's. Throws for a link or anything else. */
export function requirePlainDir(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || !ours(stat)) throw refused();
  return stat;
}

function requirePlainFile(stat, maxBytes) {
  // A second name for the file would let a write or chmod here change something elsewhere.
  if (!stat.isFile() || stat.nlink !== 1 || !ours(stat) || stat.size > maxBytes) throw refused();
}

/**
 * Open a plain, single-link file of this user's, in a real folder of this
 * user's. Nothing is followed, and what was opened is what was checked. The
 * caller closes the descriptor.
 */
export function openPlainFile(file, { flags = fs.constants.O_RDONLY, mode, maxBytes = Infinity } = {}) {
  const dir = path.dirname(file);
  const parent = requirePlainDir(dir);
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (before) requirePlainFile(before, maxBytes);
  // Both flags are absent on Windows, where the checks stand alone.
  const fd = fs.openSync(file, flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), mode);
  try {
    const opened = fs.fstatSync(fd);
    requirePlainFile(opened, maxBytes);
    if ((before && !same(before, opened)) || !same(parent, requirePlainDir(dir))) throw refused();
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

/** Delete a file that passes the same checks. Throws for any other, and leaves it. */
export function removePlainFile(file) {
  requirePlainDir(path.dirname(file));
  requirePlainFile(fs.lstatSync(file), Infinity);
  fs.unlinkSync(file);
}

export const USAGE_PREFERENCES_FILE = 'ledger-preferences.json';
export const USAGE_BACKFILL_STATE_FILE = 'backfill-state.json';

/** Missing preferences mean unbounded. A present, invalid privacy marker fails closed. */
export function readUsageFilePolicy(dir) {
  let fd;
  try {
    fd = openPlainFile(path.join(dir, USAGE_PREFERENCES_FILE), { maxBytes: 4096 });
    const raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (raw && [null, 30, 90, 365].includes(raw.retentionDays)
      && (raw.clearedAt === undefined || (Number.isSafeInteger(raw.clearedAt) && raw.clearedAt >= 0))) {
      return { retentionDays: raw.retentionDays, clearedAt: raw.clearedAt };
    }
  } catch (err) {
    if (err.code === 'ENOENT') return { retentionDays: USAGE_STORE_RETENTION_DAYS };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  throw Object.assign(new Error('Usage ledger preferences are unreadable.'), { code: 'EUSAGEPOLICY' });
}

/** The day files in retention from `since` (a UTC day) on, oldest first. Throws when the folder can't be read. */
export function keptUsageFiles(dir, since, now = Date.now(), retentionDays = readUsageFilePolicy(dir).retentionDays) {
  requirePlainDir(dir);
  const oldest = oldestKeptUsageDay(now, retentionDays);
  return fs.readdirSync(dir)
    .filter((name) => { const day = usageFileDay(name); return !!day && (!oldest || day >= oldest) && (!since || day >= since); })
    .sort()
    .map((name) => path.join(dir, name));
}
