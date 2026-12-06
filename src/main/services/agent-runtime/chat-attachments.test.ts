import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { ChatCapabilities } from '../../../shared/chat';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, MINIMAL_CHAT_CAPABILITIES, sniffRemoteFileAttachment } from '../../../shared/chat';

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return { ...real, mkdir: vi.fn(real.mkdir), readdir: vi.fn(real.readdir), writeFile: vi.fn(real.writeFile), rename: vi.fn(real.rename), realpath: vi.fn(real.realpath) };
});

const paths = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => paths.userData } }));

import {
  attachmentsDir,
  clearStagedAttachments,
  resolveAttachments,
  SAVED_ATTACHMENT_TTL_MS,
  sniffImage,
  stageAttachmentData,
  stageAttachmentFileData,
  stageAttachmentPath,
} from './chat-attachments';

const withImages: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, images: true };
const noImages: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, images: false };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const posixOnly = process.platform === 'win32' ? it.skip : it;

let dir: string;
function file(name: string, data: Buffer | string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, data);
  return fs.realpathSync.native(p);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-attach-'));
  paths.userData = path.join(dir, 'userData');
  clearStagedAttachments();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('sniffImage', () => {
  it('recognises PNG, JPEG, GIF and WebP by their bytes', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(Buffer.from('not an image'))).toBeUndefined();
  });
});

describe('staging', () => {
  it('stages a dropped image by its bytes and never returns the path', async () => {
    const shot = file('shot.png', PNG);
    const staged = await stageAttachmentPath('agent-1', shot, 'shot.png');
    expect(staged).toEqual({ id: expect.any(String), name: 'shot.png', kind: 'image', mimeType: 'image/png', size: PNG.length, pasted: false });
    expect(JSON.stringify(staged)).not.toContain(dir);
    expect(await resolveAttachments('agent-1', [staged.id], withImages)).toEqual([{ type: 'image', mimeType: 'image/png', path: shot, name: 'shot.png' }]);
  });

  it('treats a mislabelled image as the file it really is', async () => {
    const fake = file('secret.png', '-----BEGIN OPENSSH PRIVATE KEY-----\n');
    const staged = await stageAttachmentPath('agent-1', fake);
    expect(staged.kind).toBe('file');
    expect(await resolveAttachments('agent-1', [staged.id], withImages)).toEqual([{ type: 'file', path: fake, name: 'secret.png' }]);
  });

  it('rejects directories, relative paths and missing files', async () => {
    await expect(stageAttachmentPath('agent-1', dir)).rejects.toThrow(/only files/);
    await expect(stageAttachmentPath('agent-1', 'notes.md')).rejects.toThrow(/absolute/);
    await expect(stageAttachmentPath('agent-1', path.join(dir, 'gone.md'))).rejects.toThrow(/no longer exists/);
  });

  posixOnly('resolves symlinks to the real file and rejects links to directories', async () => {
    const real = file('real.md', '# real\n');
    fs.symlinkSync(real, path.join(dir, 'link.md'));
    const staged = await stageAttachmentPath('agent-1', path.join(dir, 'link.md'));
    expect(await resolveAttachments('agent-1', [staged.id], withImages)).toEqual([{ type: 'file', path: real, name: 'link.md' }]);
    fs.symlinkSync(os.homedir(), path.join(dir, 'home'));
    await expect(stageAttachmentPath('agent-1', path.join(dir, 'home'))).rejects.toThrow(/only files/);
  });

  posixOnly('refuses a staged file that was swapped for a link afterwards', async () => {
    const notes = file('notes.md', '# notes\n');
    const staged = await stageAttachmentPath('agent-1', notes);
    fs.rmSync(notes);
    fs.symlinkSync(file('other.md', 'other'), notes);
    await expect(resolveAttachments('agent-1', [staged.id], withImages)).rejects.toThrow(/moved or was deleted/);
  });

  it('caps sizes: big images go as files, files over 20 MB are refused', async () => {
    const big = path.join(dir, 'big.png');
    fs.writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(CHAT_IMAGE_MAX_BYTES)]));
    expect((await stageAttachmentPath('agent-1', big)).kind).toBe('file');
    const huge = path.join(dir, 'huge.bin');
    fs.writeFileSync(huge, '');
    fs.truncateSync(huge, CHAT_FILE_MAX_BYTES + 1);
    await expect(stageAttachmentPath('agent-1', huge)).rejects.toThrow(/20 MB/);
  });

  it('saves pasted image bytes so the transcript records a path', async () => {
    const staged = await stageAttachmentData('agent-1', PNG, 'image.png');
    expect(staged).toMatchObject({ kind: 'image', mimeType: 'image/png', pasted: true });
    const [block] = await resolveAttachments('agent-1', [staged.id], withImages);
    const saved = (block as { path: string }).path;
    expect(saved.startsWith(fs.realpathSync.native(attachmentsDir('agent-1')))).toBe(true);
    expect(fs.readFileSync(saved).equals(PNG)).toBe(true);
    // Saved under a random name; the block keeps the one it was pasted as.
    expect(path.basename(saved)).not.toBe('image.png');
    expect(block).toMatchObject({ type: 'image', name: 'image.png' });
  });

  it('refuses pasted bytes that are not an image, and images over the base64-safe cap', async () => {
    await expect(stageAttachmentData('agent-1', Buffer.from('hello'))).rejects.toThrow(/PNG, JPEG, GIF or WebP/);
    await expect(stageAttachmentData('agent-1', Buffer.concat([PNG, Buffer.alloc(CHAT_IMAGE_MAX_BYTES)]))).rejects.toThrow(/3.75 MB/);
    // 3.75 MB raw is 5 MB once base64-encoded, Claude's limit.
    expect(Math.ceil(CHAT_IMAGE_MAX_BYTES / 3) * 4).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('deletes saved pasted images older than the retention window when saving a new one', async () => {
    const folder = attachmentsDir('agent-1');
    fs.mkdirSync(folder, { recursive: true });
    const old = path.join(folder, 'old.png');
    fs.writeFileSync(old, PNG);
    const past = (Date.now() - SAVED_ATTACHMENT_TTL_MS - 60_000) / 1000;
    fs.utimesSync(old, past, past);
    await stageAttachmentData('agent-1', PNG);
    expect(fs.existsSync(old)).toBe(false);
  });
});

describe('resolveAttachments', () => {
  it('only takes images when the runtime reports images: true', async () => {
    const shot = await stageAttachmentPath('agent-1', file('shot.png', PNG));
    const pasted = await stageAttachmentData('agent-1', PNG);
    for (const caps of [noImages, undefined]) {
      expect(await resolveAttachments('agent-1', [shot.id], caps)).toEqual([{ type: 'file', path: expect.stringContaining('shot.png'), name: 'shot.png' }]);
      await expect(resolveAttachments('agent-1', [pasted.id], caps)).rejects.toThrow(/can't take images/);
    }
  });

  it('refuses unknown ids, another agent\'s ids and too many', async () => {
    const notes = await stageAttachmentPath('agent-1', file('notes.md', 'x'));
    await expect(resolveAttachments('agent-1', ['made-up'], withImages)).rejects.toThrow(/expired/);
    await expect(resolveAttachments('agent-2', [notes.id], withImages)).rejects.toThrow(/expired/);
    await expect(resolveAttachments('agent-1', Array.from({ length: 11 }, () => notes.id), withImages)).rejects.toThrow(/at most 10/);
  });
});


describe('P6 staging fences inside real filesystem awaits', () => {
  it.each(['mkdir', 'readdir', 'writeFile', 'realpath'] as const)('revoked while real %s finishes: no staged id or saved file survives', async (boundary) => {
    const original = fs.promises[boundary].bind(fs.promises);
    let entered!: () => void; let release!: () => void;
    const ready = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    vi.mocked(fsp[boundary]).mockImplementationOnce((async (...args: unknown[]) => {
      const result = await (original as (...args: unknown[]) => Promise<unknown>)(...args);
      entered(); await gate; return result;
    }) as any);
    vi.mocked(fsp.writeFile).mockClear();
    let authorized = true;
    const result = stageAttachmentData('a', PNG, 'phone-image', () => { if (!authorized) throw new Error('revoked'); }).catch((e) => e);
    await ready; authorized = false; release();
    expect(await result).toMatchObject({ message: 'revoked' });
    expect(fs.readdirSync(attachmentsDir('a'))).toEqual([]);
    expect(fsp.writeFile).toHaveBeenCalledTimes(boundary === 'mkdir' || boundary === 'readdir' ? 0 : 1);
  });
});

describe('non-image remote file staging (#4668)', () => {
  it('sniffs text, PDF, office and archive types and refuses executables/native binaries regardless of extension', () => {
    // Allowed types by bytes
    expect(sniffRemoteFileAttachment(Buffer.from('hello world\n'), 'notes.md')).toEqual({ mimeType: 'text/plain', ext: 'md' });
    expect(sniffRemoteFileAttachment(Buffer.from('{"ok":true}'), '../../evil/data.json')).toEqual({ mimeType: 'text/plain', ext: 'json' });
    // Executable extension hint is replaced with safe allowlisted .txt
    expect(sniffRemoteFileAttachment(Buffer.from('echo hi\n'), 'script.sh')).toEqual({ mimeType: 'text/plain', ext: 'txt' });
    expect(sniffRemoteFileAttachment(Buffer.from('plain text'), 'dropper.exe')).toEqual({ mimeType: 'text/plain', ext: 'txt' });
    expect(sniffRemoteFileAttachment(Buffer.from('%PDF-1.7\n%binary'), '../../etc/passwd')).toEqual({ mimeType: 'application/pdf', ext: 'pdf' });
    const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml word/document.xml')]);
    expect(sniffRemoteFileAttachment(docx, 'bad.exe')).toEqual({
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ext: 'docx',
    });
    const xlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml xl/workbook.xml')]);
    expect(sniffRemoteFileAttachment(xlsx)).toEqual({
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ext: 'xlsx',
    });
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    expect(sniffRemoteFileAttachment(zip, 'bundle.zip')).toEqual({ mimeType: 'application/zip', ext: 'zip' });
    expect(sniffRemoteFileAttachment(Buffer.from([0x1f, 0x8b, 0x08, 0x00]), 'logs.tgz')).toEqual({ mimeType: 'application/gzip', ext: 'tgz' });
    expect(sniffRemoteFileAttachment(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]), 'sheet.xls')).toEqual({
      mimeType: 'application/vnd.ms-excel',
      ext: 'xls',
    });
    expect(sniffRemoteFileAttachment(Buffer.from('{\\rtf1\\ansi hello}'))).toEqual({ mimeType: 'application/rtf', ext: 'rtf' });
    const tar = Buffer.alloc(300, 0);
    tar.write('ustar\0', 257, 'latin1');
    expect(sniffRemoteFileAttachment(tar)).toEqual({ mimeType: 'application/x-tar', ext: 'tar' });

    // Refused executables & native binaries (even with benign .txt/.pdf names)
    expect(sniffRemoteFileAttachment(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), 'notes.txt')).toBeUndefined(); // ELF
    expect(sniffRemoteFileAttachment(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]), 'notes.txt')).toBeUndefined(); // Mach-O 64 LE
    expect(sniffRemoteFileAttachment(Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 0]), 'notes.txt')).toBeUndefined(); // Mach-O 64 BE
    expect(sniffRemoteFileAttachment(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]), 'notes.txt')).toBeUndefined(); // Mach-O Fat
    expect(sniffRemoteFileAttachment(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]), 'report.pdf')).toBeUndefined(); // PE/MZ
    expect(sniffRemoteFileAttachment(Buffer.from('#!/bin/sh\necho pwn\n'), 'notes.txt')).toBeUndefined(); // shebang
    expect(sniffRemoteFileAttachment(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('#!/usr/bin/env bash\n')]), 'notes.txt')).toBeUndefined(); // BOM + shebang
    expect(sniffRemoteFileAttachment(Buffer.from([0x00, 0x01, 0x02, 0x03]), 'notes.txt')).toBeUndefined(); // unknown binary
    expect(sniffRemoteFileAttachment(PNG, 'shot.png')).toBeUndefined(); // raster images belong on image route
  });

  it('stores host-generated 0600 file, never uses remote filename as path, prunes stale temps, and resolves without image capability', async () => {
    const folder = attachmentsDir('agent-file');
    fs.mkdirSync(folder, { recursive: true });
    const staleTmp = path.join(folder, 'abandoned.pdf.1234.tmp');
    fs.writeFileSync(staleTmp, 'stale');
    const oldTime = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(staleTmp, oldTime, oldTime);

    const pdf = Buffer.from('%PDF-1.7\n%content\n');
    let committed = false;
    const staged = await stageAttachmentFileData('agent-file', pdf, '../../evil/report.pdf', {
      beforeCommit: () => {},
      onCommitted: () => { committed = true; },
    });
    expect(committed).toBe(true);
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(staged).toEqual({
      id: expect.any(String),
      name: 'report.pdf',
      kind: 'file',
      mimeType: 'application/pdf',
      size: pdf.length,
      pasted: false,
    });
    const [block] = await resolveAttachments('agent-file', [staged.id], noImages);
    expect(block).toEqual({ type: 'file', path: expect.stringMatching(/\.pdf$/), name: 'report.pdf' });
    const saved = (block as { path: string }).path;
    expect(saved.startsWith(fs.realpathSync.native(folder))).toBe(true);
    expect(path.basename(saved)).not.toBe('report.pdf');
    expect(fs.readFileSync(saved).equals(pdf)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    }
  });

  it('aborts cleanly at commit fence before rename without leaving any temp or final file', async () => {
    let calls = 0;
    let committed = false;
    const pdf = Buffer.from('%PDF-1.7\n%content\n');
    await expect(stageAttachmentFileData('agent-fence', pdf, 'spec.pdf', {
      beforeCommit: () => {
        calls++;
        // 4th call is immediately before fsp.rename (after mkdir, pruneSaved, writeFile)
        if (calls === 4) throw new Error('revoked_at_rename');
      },
      onCommitted: () => { committed = true; },
    })).rejects.toThrow('revoked_at_rename');
    expect(committed).toBe(false);
    expect(fs.readdirSync(attachmentsDir('agent-fence'))).toEqual([]);
  });
});
