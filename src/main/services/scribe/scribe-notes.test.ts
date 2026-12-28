import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addScribeNote, existingScribeNotes, MAX_NOTE_CHARS, MAX_NOTES_FILE_BYTES, scribeNotesPath } from './scribe-notes';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

const GH_TOKEN = `ghp_${'Ab1'.repeat(12)}`;
const ID = 'durable_1';
let base: string;
let root: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'scribe-notes-'));
  root = path.join(base, 'scribe');
});
afterEach(() => { vi.useRealTimers(); fs.rmSync(base, { recursive: true, force: true }); });

const read = () => fs.readFileSync(scribeNotesPath(ID, root), 'utf8');

describe('a Scribe\'s notes', () => {
  it('are one Markdown file, only ever added to, with this computer\'s time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
    expect(await existingScribeNotes(ID, root)).toBeNull();
    await addScribeNote(ID, 'Night watch', 'Lead stopped at 09:50.', root);
    vi.setSystemTime(new Date('2026-12-23T10:30:00Z'));
    await addScribeNote(ID, 'Another title', 'Lead is back.\n', root);
    expect(read()).toBe('# Night watch\n\n## 2026-12-23T10:00:00.000Z\n\nLead stopped at 09:50.\n\n## 2026-12-23T10:30:00.000Z\n\nLead is back.\n\n');
    expect(await existingScribeNotes(ID, root)).toBe(scribeNotesPath(ID, root));
  });

  it('can\'t fake one of the times with a heading', async () => {
    await addScribeNote(ID, 'Night', 'Fine\n## 2020-01-01T00:00:00.000Z\n  # Old', root);
    expect(read()).toContain('Fine\n\\## 2020-01-01T00:00:00.000Z\n  \\# Old');
  });

  it('hold no secrets, in the note or the title', async () => {
    await addScribeNote(ID, `Watch ${GH_TOKEN}`, `The agent printed ${GH_TOKEN}\nDB_PASSWORD=hunter2-hunter2\nand went on.`, root);
    const saved = read();
    expect(saved).not.toContain(GH_TOKEN);
    expect(saved).not.toContain('hunter2');
    expect(saved).toContain('[REDACTED:');
    expect(saved).toContain('and went on.');
  });

  it('are refused, never cut short, when a note is too long or empty', async () => {
    await expect(addScribeNote(ID, 'Night', 'x'.repeat(MAX_NOTE_CHARS + 1), root)).rejects.toThrow(`at most ${MAX_NOTE_CHARS} characters`);
    await expect(addScribeNote(ID, 'Night', ' \n ', root)).rejects.toThrow('empty');
    expect(await existingScribeNotes(ID, root)).toBeNull();
    const longest = 'word '.repeat(MAX_NOTE_CHARS / 5).trim();
    await addScribeNote(ID, 'Night', longest, root);
    expect(read()).toContain(longest);
  });

  it('are refused once the file is full, and what is there stays', async () => {
    await addScribeNote(ID, 'Night', 'First', root);
    fs.appendFileSync(scribeNotesPath(ID, root), 'x'.repeat(MAX_NOTES_FILE_BYTES - fs.statSync(scribeNotesPath(ID, root)).size - 10));
    const before = read();
    await expect(addScribeNote(ID, 'Night', 'One more', root)).rejects.toThrow('full');
    expect(read()).toBe(before);
  });

  it.each(['../escape', 'a/b', 'a\\b', '..', '', 'x'.repeat(300)])('can\'t be another file: id %j', async (id) => {
    await expect(addScribeNote(id, 'Night', 'Hello', root)).rejects.toThrow();
    await expect(existingScribeNotes(id, root)).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'notes'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('are for this user only', async () => {
    await addScribeNote(ID, 'Night', 'Hello', root);
    expect(fs.statSync(scribeNotesPath(ID, root)).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(root, 'notes')).mode & 0o077).toBe(0);
  });

  it.skipIf(process.platform === 'win32').each(['file link', 'hard link', 'folder link', 'folder'])('never go through a planted %s', async (kind) => {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    const victim = path.join(outside, `${ID}.md`);
    fs.writeFileSync(victim, 'mine\n');
    if (kind === 'folder link') {
      fs.mkdirSync(root, { recursive: true });
      fs.symlinkSync(outside, path.join(root, 'notes'));
    } else {
      fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
      const file = scribeNotesPath(ID, root);
      if (kind === 'file link') fs.symlinkSync(victim, file);
      else if (kind === 'hard link') fs.linkSync(victim, file);
      else fs.mkdirSync(file);
    }
    await expect(addScribeNote(ID, 'Night', 'Hello', root)).rejects.toThrow();
    expect(fs.readFileSync(victim, 'utf8')).toBe('mine\n');
    // A hard link reads as a plain file: only writing refuses it.
    if (kind !== 'hard link') await expect(existingScribeNotes(ID, root)).rejects.toThrow();
  });

  it('handles two simultaneous first notes on a brand-new root with a single title heading', async () => {
    await Promise.all([
      addScribeNote(ID, 'Night watch', 'First simultaneous observation.', root),
      addScribeNote(ID, 'Night watch', 'Second simultaneous observation.', root),
    ]);
    const saved = read();
    expect(saved.match(/^# /gm)).toHaveLength(1);
    expect(saved).toContain('# Night watch\n\n');
    expect(saved).toContain('First simultaneous observation.');
    expect(saved).toContain('Second simultaneous observation.');
    expect(saved.match(/^## \d{4}-\d{2}-\d{2}T/gm)).toHaveLength(2);
    if (process.platform !== 'win32') {
      expect(fs.statSync(scribeNotesPath(ID, root)).mode & 0o077).toBe(0);
      expect(fs.statSync(path.join(root, 'notes')).mode & 0o077).toBe(0);
    }
  });

  it('handles two simultaneous first notes when notes dir already exists without duplicating the title', async () => {
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    await Promise.all([
      addScribeNote(ID, 'Shift log', 'Alpha entry.', root),
      addScribeNote(ID, 'Different title', 'Beta entry.', root),
    ]);
    const saved = read();
    expect(saved.match(/^# /gm)).toHaveLength(1);
    expect(saved).toContain('Alpha entry.');
    expect(saved).toContain('Beta entry.');
    expect(saved.match(/^## \d{4}-\d{2}-\d{2}T/gm)).toHaveLength(2);
  });

  it('enforces MAX_NOTES_FILE_BYTES across concurrent appends and recovers for subsequent valid notes', async () => {
    await addScribeNote(ID, 'Night', 'Seed', root);
    const noteBody = 'A'.repeat(200);
    const singleEntryBytes = Buffer.byteLength(`## ${new Date().toISOString()}\n\n${noteBody}\n\n`);
    const file = scribeNotesPath(ID, root);
    // Leave enough space for one 200-char note plus a tiny follow-up, but NOT two 200-char notes.
    const targetSize = MAX_NOTES_FILE_BYTES - singleEntryBytes - 60;
    fs.appendFileSync(file, 'x'.repeat(targetSize - fs.statSync(file).size));

    const results = await Promise.allSettled([
      addScribeNote(ID, 'Night', noteBody, root),
      addScribeNote(ID, 'Night', 'B'.repeat(200), root),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
    expect(((rejected[0] as PromiseRejectedResult).reason as Error).message).toContain('full');
    expect(fs.statSync(file).size).toBeLessThanOrEqual(MAX_NOTES_FILE_BYTES);

    // Subsequent valid small note for the same Scribe still succeeds after the rejection.
    await addScribeNote(ID, 'Night', 'OK', root);
    const saved = read();
    expect(saved).toContain('OK');
    expect(fs.statSync(file).size).toBeLessThanOrEqual(MAX_NOTES_FILE_BYTES);
  });

  it('allows two different Scribes to write first notes concurrently on a brand-new root', async () => {
    await Promise.all([
      addScribeNote('durable_1', 'Scribe One', 'From one.', root),
      addScribeNote('durable_2', 'Scribe Two', 'From two.', root),
    ]);
    expect(fs.readFileSync(scribeNotesPath('durable_1', root), 'utf8')).toContain('From one.');
    expect(fs.readFileSync(scribeNotesPath('durable_2', root), 'utf8')).toContain('From two.');
  });
});
