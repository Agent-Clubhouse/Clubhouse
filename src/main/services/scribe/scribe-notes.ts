/**
 * A Scribe's notes: one Markdown file each, `<baseDir>/scribe/notes/<id>.md`.
 * Notes are only ever added, with this computer's time and without secrets.
 * The Scribe names no file: its own id decides which one it is.
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { pathKey } from '../../util/same-path';
import { keyedSerialQueue } from '../../util/serial-queue';
import { ensureContainedPrivateDir, getScribeRootPath, validateScribeId, verifyExistingContainedDir } from './scribe-paths';
import { scrubScribeText } from './scribe-scrubber';

export const MAX_NOTE_CHARS = 4000;
export const MAX_NOTES_FILE_BYTES = 1024 * 1024;

const notesDir = (root: string) => path.join(root, 'notes');
const noteWrites = keyedSerialQueue();

/** Where a Scribe's notes are, whether or not it has written any. */
export function scribeNotesPath(scribeId: string, root = getScribeRootPath()): string {
  return path.join(notesDir(root), `${validateScribeId(scribeId, 'scribeId')}.md`);
}

/** The notes file of a Scribe that has one: a plain file in its own folder, never a link to another. */
export async function existingScribeNotes(scribeId: string, root = getScribeRootPath()): Promise<string | null> {
  const file = scribeNotesPath(scribeId, root);
  if (!await verifyExistingContainedDir(root, notesDir(root))) return null;
  const stat = await fsp.lstat(file).catch((err: NodeJS.ErrnoException): null => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('The notes file is not a plain file.');
  return file;
}

/** Add one note. Refused, never cut short, when it or the file would be too long. */
export async function addScribeNote(scribeId: string, title: string, text: string, root = getScribeRootPath()): Promise<void> {
  const file = scribeNotesPath(scribeId, root);
  if (text.length > MAX_NOTE_CHARS) throw new Error(`A note can have at most ${MAX_NOTE_CHARS} characters. Write a shorter one.`);
  const clean = (value: string) => scrubScribeText(value, { maxChars: MAX_NOTE_CHARS * 2, mode: 'prose' }).text.trim();
  // A heading in a note can't pass for one of the times written here.
  const body = clean(text).replace(/^(\s*)#/gm, '$1\\#');
  if (!body) throw new Error('The note is empty.');
  const heading = clean(title);
  await noteWrites(pathKey(file), async () => {
    await ensureContainedPrivateDir(root, notesDir(root));
    const existing = await existingScribeNotes(scribeId, root);
    const entry = `${existing ? '' : `# ${heading}\n\n`}## ${new Date().toISOString()}\n\n${body}\n\n`;
    // Never follows a link put there since the check above (Windows has no such flag).
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
    const handle = await fsp.open(file, flags, 0o600);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink > 1) throw new Error('The notes file is not a plain file.');
      if (stat.size + Buffer.byteLength(entry) > MAX_NOTES_FILE_BYTES) throw new Error('Your notes file is full. Send the Dispatcher anything it must know with message_parent.');
      await handle.appendFile(entry, 'utf8');
    } finally {
      await handle.close();
    }
  });
}
