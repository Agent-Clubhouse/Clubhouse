import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import type * as http from 'http';
import { pngFixture } from '../../shared/chat/media.fixtures';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES, MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';

vi.mock('./agent-runtime/chat-attachments', () => {
  class AttachmentValidationError extends Error {
    constructor(readonly code: string, readonly statusCode: number, message: string) { super(message); }
  }
  return {
    STAGED_TTL_MS: 24 * 60 * 60 * 1000,
    AttachmentValidationError,
    stageAttachmentData: vi.fn(),
    stageAttachmentFileData: vi.fn(),
    resolveAttachments: vi.fn(),
    discardStagedAttachment: vi.fn(),
  };
});

import { ChatImageFitError } from './agent-runtime/chat-image-fit';
import { AttachmentValidationError, resolveAttachments, stageAttachmentData, stageAttachmentFileData } from './agent-runtime/chat-attachments';
import {
  MOBILE_ATTACHMENTS_CAPABILITY, MOBILE_UPLOAD_QUOTA, MOBILE_UPLOAD_RATE, MobileAttachmentService, MobileUploadError,
  isFileUploadContentType, isUploadContentType, readCappedBody,
} from './mobile-attachments';

const PNG = pngFixture(7, 9);
const caps = { ...MINIMAL_CHAT_CAPABILITIES, images: true };

function fakeRequest(chunks: Buffer[], headers: Record<string, string> = {}) {
  const req = Object.assign(new EventEmitter(), { headers, pause: vi.fn() });
  queueMicrotask(() => { for (const c of chunks) req.emit('data', c); req.emit('end'); });
  return req as unknown as http.IncomingMessage & { pause: ReturnType<typeof vi.fn> };
}

let clock = 1_000_000;
let service: MobileAttachmentService;
let nextId = 0;
beforeEach(() => {
  clock = 1_000_000;
  nextId = 0;
  vi.mocked(stageAttachmentData).mockReset().mockImplementation(async (_agent, data) => {
    if (data[0] !== 0x89) throw new ChatImageFitError('unsupported_image', 415, 'Unsupported image');
    return { id: `id-${++nextId}`, name: 'phone-image', kind: 'image', mimeType: 'image/png', size: data.byteLength, pasted: true, width: 7, height: 9 };
  });
  vi.mocked(stageAttachmentFileData).mockReset().mockImplementation(async (_agent, data, name) => ({
    id: `file-${++nextId}`, name: name ?? 'attachment.bin', kind: 'file', mimeType: 'application/octet-stream', size: data.byteLength, pasted: false,
  }));
  vi.mocked(resolveAttachments).mockReset().mockResolvedValue([{ type: 'image', mimeType: 'image/png', path: '/staged.png' }]);
  service = new MobileAttachmentService(() => clock);
});

describe('readCappedBody', () => {
  it('returns the body within the cap', async () => {
    expect(await readCappedBody(fakeRequest([Buffer.from('ab'), Buffer.from('cd')]), 4)).toEqual(Buffer.from('abcd'));
  });
  it('refuses a declared Content-Length over the cap without reading', async () => {
    const req = fakeRequest([], { 'content-length': String(CHAT_IMAGE_SOURCE_MAX_BYTES + 1) });
    await expect(readCappedBody(req, CHAT_IMAGE_SOURCE_MAX_BYTES)).rejects.toMatchObject({ code: 'too_large', statusCode: 413 });
    expect(req.listenerCount('data')).toBe(0);
  });
  it('stops a body that streams past the cap', async () => {
    const req = fakeRequest([Buffer.alloc(3), Buffer.alloc(3)]);
    await expect(readCappedBody(req, 5)).rejects.toBeInstanceOf(MobileUploadError);
    expect(req.pause).toHaveBeenCalled();
    expect(req.listenerCount('data')).toBe(0);
  });
});

describe('isUploadContentType', () => {
  it('takes the supported image types and raw bytes only', () => {
    for (const t of ['image/png', 'image/jpeg; charset=binary', 'IMAGE/WEBP', 'application/octet-stream']) expect(isUploadContentType(t)).toBe(true);
    for (const t of [undefined, '', 'application/json', 'multipart/form-data; boundary=x', 'image/svg+xml']) expect(isUploadContentType(t)).toBe(false);
  });
});

describe('isFileUploadContentType', () => {
  it('accepts raw octet-stream only', () => {
    expect(isFileUploadContentType('application/octet-stream')).toBe(true);
    expect(isFileUploadContentType('APPLICATION/OCTET-STREAM; charset=binary')).toBe(true);
    for (const t of [undefined, '', 'application/json', 'multipart/form-data; boundary=x', 'image/png', 'text/plain']) {
      expect(isFileUploadContentType(t)).toBe(false);
    }
  });
});

describe('MobileAttachmentService', () => {
  it('stages through stageAttachmentData and reports the sniffed type, size and dimensions', async () => {
    expect(await service.upload('phone', 'agent', PNG)).toEqual({ version: 1, attachmentId: 'id-1', mimeType: 'image/png', bytes: PNG.byteLength, width: 7, height: 9 });
    expect(stageAttachmentData).toHaveBeenCalledWith('agent', PNG, 'phone-image');
  });

  it('reports the fitted image while charging the original bytes and refuses a decompression bomb', async () => {
    const source = pngFixture(7, 9, CHAT_IMAGE_SOURCE_MAX_BYTES);
    const beforeWrite = vi.fn();
    vi.mocked(stageAttachmentData).mockResolvedValueOnce({
      id: 'fitted', name: 'phone-image', kind: 'image', pasted: true,
      size: CHAT_IMAGE_MAX_BYTES, mimeType: 'image/jpeg', width: 5, height: 6,
    });
    await expect(service.upload('phone', 'agent', source, beforeWrite)).resolves.toEqual({
      version: 1, attachmentId: 'fitted', mimeType: 'image/jpeg', bytes: CHAT_IMAGE_MAX_BYTES, width: 5, height: 6,
    });
    expect(stageAttachmentData).toHaveBeenCalledOnce();
    const [agent, original, name, commit] = vi.mocked(stageAttachmentData).mock.calls[0];
    expect([agent, name, commit]).toEqual(['agent', 'phone-image', beforeWrite]);
    // Deep mock argument matching enumerates the entire 25 MiB typed array.
    expect(original).toBe(source);
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(() => service.checkLimits('phone', MOBILE_UPLOAD_QUOTA.maxBytes - source.byteLength + 1))
      .toThrow(expect.objectContaining({ code: 'quota_exceeded' }));

    vi.mocked(stageAttachmentData).mockRejectedValueOnce(new ChatImageFitError('image_dimensions_too_large', 413, 'Too many pixels'));
    await expect(service.upload('phone', 'agent', PNG)).rejects.toMatchObject({ code: 'image_dimensions_too_large', statusCode: 413 });
  });

  it('refuses empty, oversized and non-image bodies', async () => {
    await expect(service.upload('phone', 'agent', new Uint8Array())).rejects.toMatchObject({ code: 'empty_body', statusCode: 400 });
    await expect(service.upload('phone', 'agent', new Uint8Array(CHAT_IMAGE_SOURCE_MAX_BYTES + 1))).rejects.toMatchObject({ code: 'too_large', statusCode: 413 });
    await expect(service.upload('phone', 'agent', new TextEncoder().encode('<svg/>'))).rejects.toMatchObject({ code: 'unsupported_image', statusCode: 415 });
  });

  it('rate-limits each peer separately and says when to retry', async () => {
    for (let i = 0; i < MOBILE_UPLOAD_RATE.max; i++) await service.upload('phone', 'agent', PNG);
    clock += 10_000;
    const err = await service.upload('phone', 'agent', PNG).catch((e) => e);
    expect(err).toMatchObject({ code: 'rate_limited', statusCode: 429, retryAfterMs: MOBILE_UPLOAD_RATE.windowMs - 10_000 });
    await expect(service.upload('other-phone', 'agent', PNG)).resolves.toMatchObject({ attachmentId: expect.any(String) });
    clock += MOBILE_UPLOAD_RATE.windowMs;
    await expect(service.upload('phone', 'agent', PNG)).resolves.toMatchObject({ attachmentId: expect.any(String) });
  });

  it('enforces a daily upload and byte quota per peer', async () => {
    for (let i = 0; i < MOBILE_UPLOAD_QUOTA.maxUploads; i++) {
      await service.upload('phone', 'agent', PNG);
      clock += MOBILE_UPLOAD_RATE.windowMs; // stay under the short-term rate
    }
    await expect(service.upload('phone', 'agent', PNG)).rejects.toMatchObject({ code: 'quota_exceeded', statusCode: 429 });
    clock += MOBILE_UPLOAD_QUOTA.windowMs;
    await expect(service.upload('phone', 'agent', PNG)).resolves.toBeDefined();
    const bytes = new MobileAttachmentService(() => clock);
    expect(() => bytes.checkLimits('phone', MOBILE_UPLOAD_QUOTA.maxBytes + 1)).toThrow(MobileUploadError);
  });

  it('only resolves ids the same peer uploaded for the same agent', async () => {
    const { attachmentId } = await service.upload('phone', 'agent', PNG);
    expect(await service.resolveFor('phone', 'agent', [attachmentId], caps)).toEqual([{ type: 'image', mimeType: 'image/png', path: '/staged.png' }]);
    expect(resolveAttachments).toHaveBeenCalledWith('agent', [attachmentId], caps);
    await expect(service.resolveFor('other-phone', 'agent', [attachmentId], caps)).rejects.toThrow();
    await expect(service.resolveFor('phone', 'other-agent', [attachmentId], caps)).rejects.toThrow();
    // A desktop composer id the phone never uploaded.
    await expect(service.resolveFor('phone', 'agent', [attachmentId, 'desktop-draft-id'], caps)).rejects.toThrow();
    expect(resolveAttachments).toHaveBeenCalledTimes(1);
    service.reset();
    await expect(service.resolveFor('phone', 'agent', [attachmentId], caps)).rejects.toThrow();
  });

  it('advertises the desktop image limits', () => {
    expect(MOBILE_ATTACHMENTS_CAPABILITY).toEqual({ version: 1, imageTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], maxImageBytes: 26214400, maxCount: 10 });
  });

  it('stages any file from 0 to 20 MB, maps FS errors to 500 without charging quota, and shares the 256 MB/day cap (#4668)', async () => {
    const notes = new TextEncoder().encode('hello remote');
    const uploaded = await service.uploadFile('desktop', 'agent', notes, { name: 'notes.txt' });
    expect(uploaded).toEqual({ version: 1, attachmentId: 'file-1', kind: 'file', name: 'notes.txt', mimeType: 'application/octet-stream', bytes: notes.byteLength });
    expect(stageAttachmentFileData).toHaveBeenCalledWith('agent', notes, 'notes.txt');

    // Empty 0-byte files and arbitrary binary bytes are accepted (matching local parity)
    const empty = await service.uploadFile('desktop', 'agent', new Uint8Array(), { name: 'empty.txt' });
    expect(empty).toMatchObject({ kind: 'file', name: 'empty.txt', bytes: 0 });
    const elf = await service.uploadFile('desktop', 'agent', new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), { name: 'tool.bin' });
    expect(elf).toMatchObject({ kind: 'file', name: 'tool.bin', bytes: 4 });

    // Oversized (> 20 MB) is refused
    await expect(service.uploadFile('desktop', 'agent', new Uint8Array(CHAT_FILE_MAX_BYTES + 1))).rejects.toMatchObject({ code: 'too_large', statusCode: 413 });

    // Typed validation error maps to its status code; raw FS/OS error maps to 500 upload_failed
    vi.mocked(stageAttachmentFileData).mockRejectedValueOnce(new AttachmentValidationError('unsupported_file_type', 415, 'bad'));
    await expect(service.uploadFile('desktop', 'agent', notes)).rejects.toMatchObject({ code: 'unsupported_file_type', statusCode: 415 });
    vi.mocked(stageAttachmentFileData).mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }));
    await expect(service.uploadFile('desktop', 'agent', notes)).rejects.toMatchObject({ code: 'upload_failed', statusCode: 500 });

    // Rejected uploads do NOT charge quota or rate limit
    const cleanSvc = new MobileAttachmentService(() => clock);
    const big = new Uint8Array(CHAT_FILE_MAX_BYTES);
    for (let i = 0; i < MOBILE_UPLOAD_RATE.max + 5; i++) {
      vi.mocked(stageAttachmentFileData).mockRejectedValueOnce(new Error('EIO'));
      await expect(cleanSvc.uploadFile('peer-err', 'agent', big)).rejects.toMatchObject({ code: 'upload_failed', statusCode: 500 });
    }
    await expect(cleanSvc.uploadFile('peer-err', 'agent', big)).resolves.toMatchObject({ bytes: CHAT_FILE_MAX_BYTES });

    // Non-image ids resolve even when capabilities.images is false; image ids still require images: true
    vi.mocked(resolveAttachments).mockResolvedValueOnce([{ type: 'file', path: '/staged/notes.txt', name: 'notes.txt' }]);
    const noImages = { ...MINIMAL_CHAT_CAPABILITIES, images: false };
    expect(await service.resolveFor('desktop', 'agent', [uploaded.attachmentId], noImages)).toEqual([
      { type: 'file', path: '/staged/notes.txt', name: 'notes.txt' },
    ]);

    const img = await service.upload('desktop', 'agent', PNG);
    await expect(service.resolveFor('desktop', 'agent', [img.attachmentId], noImages)).rejects.toMatchObject({ code: 'images_not_supported' });
    await expect(service.resolveFor('desktop', 'agent', [uploaded.attachmentId, img.attachmentId], noImages)).rejects.toMatchObject({ code: 'images_not_supported' });

    // Shared 256 MB/day quota between images and non-image files
    const quotaSvc = new MobileAttachmentService(() => clock);
    const bigChunk = new Uint8Array(CHAT_FILE_MAX_BYTES);
    bigChunk.fill(0x61); // 'a'
    for (let i = 0; i < 12; i++) {
      await quotaSvc.uploadFile('peer-q', 'agent', bigChunk);
      clock += MOBILE_UPLOAD_RATE.windowMs;
    }
    // 12 * 20 MB = 240 MB used; 20 MB file exceeds 256 MB shared daily quota
    await expect(quotaSvc.uploadFile('peer-q', 'agent', bigChunk)).rejects.toMatchObject({ code: 'quota_exceeded', statusCode: 429 });
    // Even an image upload that would cross 256 MB is rejected by the same quota
    expect(() => quotaSvc.checkLimits('peer-q', 17 * 1024 * 1024)).toThrow(MobileUploadError);
  });
});
