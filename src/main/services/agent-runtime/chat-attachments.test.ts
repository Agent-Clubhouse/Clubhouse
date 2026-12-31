import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ANIMATED_PNG_2X3, INCOMPLETE_APNG_2X3, gifFixture, JPEG_2X3, padPng, pngFixture } from '../../../shared/chat/media.fixtures';
import type { ChatCapabilities } from '../../../shared/chat';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES, MINIMAL_CHAT_CAPABILITIES, safeStagedAttachmentExtension } from '../../../shared/chat';

vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return { ...real, mkdir: vi.fn(real.mkdir), readdir: vi.fn(real.readdir), writeFile: vi.fn(real.writeFile), rename: vi.fn(real.rename), realpath: vi.fn(real.realpath) };
});

const paths = vi.hoisted(() => ({ userData: '', decodeImage: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => paths.userData }, nativeImage: { createFromBuffer: paths.decodeImage } }));

import {
  AttachmentValidationError,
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
const PNG = pngFixture();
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
  paths.decodeImage.mockReset();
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

  it('caps original images at 25 MB and ordinary files at 20 MB', async () => {
    const big = file('big.png', PNG);
    fs.truncateSync(big, CHAT_IMAGE_SOURCE_MAX_BYTES + 1);
    await expect(stageAttachmentPath('agent-1', big)).rejects.toThrow(/25 MB/);
    expect(paths.decodeImage).not.toHaveBeenCalled();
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

  it('fits dropped and pasted images, leaving the original available for a file fallback', async () => {
    const source = pngFixture(2, 3, CHAT_IMAGE_MAX_BYTES + 1);
    const encoded = JPEG_2X3;
    paths.decodeImage.mockReturnValue({
      getSize: () => ({ width: 2, height: 3 }),
      isEmpty: () => false, toBitmap: () => Buffer.alloc(24, 255), toJPEG: () => encoded,
    });
    const shot = file('original.png', source);
    const dropped = await stageAttachmentPath('agent-1', shot);
    const pasted = await stageAttachmentData('agent-1', source);
    expect(dropped).toMatchObject({ kind: 'image', mimeType: 'image/jpeg', size: encoded.length, pasted: false });
    expect(pasted).toMatchObject({ kind: 'image', mimeType: 'image/jpeg', size: encoded.length, pasted: true, width: 2, height: 3 });
    const blocks = await resolveAttachments('agent-1', [dropped.id, pasted.id], withImages);
    for (const block of blocks) {
      expect(block).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
      const saved = (block as { path: string }).path;
      expect(path.dirname(saved)).toBe(fs.realpathSync.native(attachmentsDir('agent-1')));
      expect(path.extname(saved)).toBe('.jpg');
      expect(fs.readFileSync(saved)).toEqual(encoded);
      if (process.platform !== 'win32') expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(shot)).toEqual(source);
    expect(await resolveAttachments('agent-1', [dropped.id], noImages)).toEqual([{ type: 'file', path: shot, name: 'original.png' }]);
    await expect(resolveAttachments('agent-1', [pasted.id], noImages)).rejects.toThrow(/can't take images/);
  });

  it('stages a 10 MiB animated disk GIF as a file without decoding it', async () => {
    const size = 10 * 1024 * 1024;
    const original = file('animated.gif', gifFixture(2, size));
    const staged = await stageAttachmentPath('agent-1', original);
    expect(staged).toMatchObject({ kind: 'file', size, pasted: false });
    for (const caps of [withImages, noImages]) {
      await expect(resolveAttachments('agent-1', [staged.id], caps))
        .resolves.toEqual([{ type: 'file', path: original, name: 'animated.gif' }]);
    }
    expect(paths.decodeImage).not.toHaveBeenCalled();
    expect(fs.existsSync(attachmentsDir('agent-1'))).toBe(false);
  });

  it('rejects a 10 MiB APNG missing its second frame before file fallback', async () => {
    const original = file('incomplete.png', padPng(INCOMPLETE_APNG_2X3, 10 * 1024 * 1024));
    await expect(stageAttachmentPath('agent-1', original)).rejects.toMatchObject({ code: 'invalid_image' });
    expect(paths.decodeImage).not.toHaveBeenCalled();
    expect(fs.existsSync(attachmentsDir('agent-1'))).toBe(false);
  });

  it('stages a complete 10 MiB APNG as its original file without decoding it', async () => {
    const size = 10 * 1024 * 1024;
    const original = file('animated.png', padPng(ANIMATED_PNG_2X3, size));
    const staged = await stageAttachmentPath('agent-1', original);
    expect(staged).toMatchObject({ kind: 'file', size, pasted: false });
    for (const caps of [withImages, noImages]) {
      await expect(resolveAttachments('agent-1', [staged.id], caps))
        .resolves.toEqual([{ type: 'file', path: original, name: 'animated.png' }]);
    }
    expect(paths.decodeImage).not.toHaveBeenCalled();
    expect(fs.existsSync(attachmentsDir('agent-1'))).toBe(false);
  });

  it('refuses to use a 22 MiB original as an ordinary file after fitting it as an image', async () => {
    const original = file('large.png', pngFixture(2, 3, 22 * 1024 * 1024));
    paths.decodeImage.mockReturnValue({
      getSize: () => ({ width: 2, height: 3 }),
      isEmpty: () => false, toBitmap: () => Buffer.alloc(24, 255), toJPEG: () => JPEG_2X3,
    });
    const staged = await stageAttachmentPath('agent-1', original);
    expect(staged).toMatchObject({ kind: 'image', mimeType: 'image/jpeg', size: JPEG_2X3.length, pasted: false });
    await expect(resolveAttachments('agent-1', [staged.id], withImages)).resolves.toMatchObject([{ type: 'image' }]);
    await expect(resolveAttachments('agent-1', [staged.id], noImages)).rejects.toThrow(/files must be 20 MB or smaller/);
  });

  it('rejects oversized malformed disk images instead of staging them as files', async () => {
    const source = Buffer.concat([PNG, Buffer.alloc(CHAT_IMAGE_MAX_BYTES)]);
    const original = file('malformed.png', source);
    await expect(stageAttachmentPath('agent-1', original)).rejects.toMatchObject({ code: 'invalid_image' });
    expect(paths.decodeImage).not.toHaveBeenCalled();
  });

  it('refuses pasted bytes that are not an image, and images over the source cap', async () => {
    await expect(stageAttachmentData('agent-1', Buffer.from('hello'))).rejects.toThrow(/PNG, JPEG, GIF or WebP/);
    await expect(stageAttachmentData('agent-1', Buffer.alloc(CHAT_IMAGE_SOURCE_MAX_BYTES + 1))).rejects.toThrow(/25 MB/);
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
  it.each(['mkdir', 'readdir', 'writeFile', 'rename', 'realpath'] as const)('revoked while real %s finishes: no staged id or saved file survives', async (boundary) => {
    type FileOperation = (...args: unknown[]) => Promise<unknown>;
    const original = fs.promises[boundary].bind(fs.promises) as FileOperation;
    const operation = vi.mocked(fsp[boundary] as unknown as FileOperation);
    let entered!: () => void; let release!: () => void;
    const ready = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    operation.mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      entered(); await gate; return result;
    });
    vi.mocked(fsp.writeFile).mockClear();
    let authorized = true;
    const result = stageAttachmentData('a', PNG, 'phone-image', () => { if (!authorized) throw new Error('revoked'); }).catch((e) => e);
    await ready; authorized = false; release();
    expect(await result).toMatchObject({ message: 'revoked' });
    expect(fs.readdirSync(attachmentsDir('a'))).toEqual([]);
    expect(fsp.writeFile).toHaveBeenCalledTimes(boundary === 'mkdir' || boundary === 'readdir' ? 0 : 1);
  });
});

describe('remote file staging parity (#4668)', () => {
  it('picks sanitized allowlisted extensions and falls back to .bin for executable/unknown/traversal names', () => {
    expect(safeStagedAttachmentExtension('notes.md')).toBe('md');
    expect(safeStagedAttachmentExtension('../../evil/data.JSON')).toBe('json');
    expect(safeStagedAttachmentExtension('report.pdf')).toBe('pdf');
    expect(safeStagedAttachmentExtension('shot.png')).toBe('png');
    expect(safeStagedAttachmentExtension('deploy.sh')).toBe('bin');
    expect(safeStagedAttachmentExtension('run.bat')).toBe('bin');
    expect(safeStagedAttachmentExtension('setup.ps1')).toBe('bin');
    expect(safeStagedAttachmentExtension('tool.exe')).toBe('bin');
    expect(safeStagedAttachmentExtension('../../etc/passwd')).toBe('bin');
    expect(safeStagedAttachmentExtension(undefined)).toBe('bin');
  });

  it('accepts 0-byte, shebang, binary and disk image files up to 20 MB with 0600 UUID storage and no remote-only type gate', async () => {
    const folder = attachmentsDir('agent-file');
    fs.mkdirSync(folder, { recursive: true });
    const staleTmp = path.join(folder, 'abandoned.pdf.1234.tmp');
    fs.writeFileSync(staleTmp, 'stale');
    const oldTime = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(staleTmp, oldTime, oldTime);

    const cases = [
      { bytes: Buffer.alloc(0), rawName: 'empty.txt', expectedName: 'empty.txt', expectedExt: 'txt' },
      { bytes: Buffer.from('#!/bin/sh\necho hi\n'), rawName: '../../evil/deploy.sh', expectedName: 'deploy.sh', expectedExt: 'bin' },
      { bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), rawName: 'tool.exe', expectedName: 'tool.exe', expectedExt: 'bin' },
      { bytes: PNG, rawName: 'shot.png', expectedName: 'shot.png', expectedExt: 'png' },
    ];
    for (const c of cases) {
      let committed = false;
      const staged = await stageAttachmentFileData('agent-file', c.bytes, c.rawName, {
        beforeCommit: () => {},
        onCommitted: () => { committed = true; },
      });
      expect(committed).toBe(true);
      expect(staged).toEqual({
        id: expect.any(String),
        name: c.expectedName,
        kind: 'file',
        mimeType: 'application/octet-stream',
        size: c.bytes.length,
        pasted: false,
      });
      const [block] = await resolveAttachments('agent-file', [staged.id], noImages);
      expect(block).toEqual({ type: 'file', path: expect.stringMatching(new RegExp(`\\.${c.expectedExt}$`)), name: c.expectedName });
      const saved = (block as { path: string }).path;
      expect(saved.startsWith(fs.realpathSync.native(folder))).toBe(true);
      expect(path.basename(saved)).not.toBe(c.expectedName);
      expect(fs.readFileSync(saved).equals(c.bytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
      }
    }
    expect(fs.existsSync(staleTmp)).toBe(false);

    await expect(stageAttachmentFileData('agent-file', new Uint8Array(CHAT_FILE_MAX_BYTES + 1), 'huge.bin'))
      .rejects.toBeInstanceOf(AttachmentValidationError);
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
