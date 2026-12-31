/**
 * Staged composer attachments (see src/shared/chat/attachments.ts).
 *
 * stageAttachmentPath() takes a path the preload resolved from a File the
 * user dropped or picked (page code can't reach that channel with a path of
 * its own); stageAttachmentData() takes pasted image bytes and saves them
 * under `<userData>/chat-attachments/<agent>/`. Both check the file and
 * return an opaque id. resolveAttachments() turns ids into content blocks at
 * send time, re-checking each file, and refuses images unless the runtime
 * reports `capabilities.images: true`; an image the user has on disk then
 * goes as a file path instead.
 *
 * Saved pasted and fitted images are deleted after SAVED_ATTACHMENT_TTL_MS. Transcripts
 * keep their paths, which then dangle; that's fine because the sent image
 * also has a stored copy (chat-media's withUserImages) that history shows,
 * and the CLIs keep their own copy of what was sent.
 */

import { app } from 'electron';
import { randomUUID } from 'crypto';
import { constants } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { ChatCapabilities, ContentBlock, StagedChatAttachment } from '../../../shared/chat';
import { readAt, writeFenced, type CommitFence } from '../../util/open-file';
import { CHAT_ATTACHMENTS_MAX, CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SOURCE_LIMIT_MESSAGE, CHAT_IMAGE_SOURCE_MAX_BYTES, CHAT_MEDIA_TYPES, safeStagedAttachmentExtension, sentFileName } from '../../../shared/chat';
import { ChatImageFitError, fitChatImage, sniffImage } from './chat-image-fit';

export { sniffImage } from './chat-image-fit';

export const SAVED_ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Staged ids outlive a draft that sits for a while, not forever. */
export const STAGED_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_TEMP_MS = 60 * 60 * 1000;
const STAGED_MAX = 500;

export class AttachmentValidationError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message);
  }
}

interface Staged extends StagedChatAttachment {
  agentId: string;
  /** Real path, symlinks resolved. */
  path: string;
  at: number;
  /** True when stored inside the host's staging folder (safe to unlink on discard). */
  saved?: boolean;
  /** User's disk image, when the image staged for sending is a fitted copy. */
  originalPath?: string;
}

const staged = new Map<string, Staged>();

export function attachmentsDir(agentId: string): string {
  return path.join(app.getPath('userData'), 'chat-attachments', agentId.replace(/[^A-Za-z0-9._-]/g, '_'));
}

function prune(now = Date.now()): void {
  for (const [id, s] of staged) if (now - s.at > STAGED_TTL_MS) staged.delete(id);
  while (staged.size >= STAGED_MAX) staged.delete(staged.keys().next().value as string);
}

function remember(entry: Omit<Staged, 'id' | 'at'>): StagedChatAttachment {
  prune();
  const id = randomUUID();
  staged.set(id, { ...entry, id, at: Date.now() });
  // The renderer gets the id and what to show, never the path.
  return { id, name: entry.name, kind: entry.kind, ...(entry.mimeType ? { mimeType: entry.mimeType } : {}), size: entry.size, pasted: entry.pasted };
}

/** Read only a bounded image body, using the same open file for the size and the bytes. */
async function inspect(real: string, readImagesUpTo: number): Promise<{ size: number; mimeType?: string; data?: Buffer }> {
  const onlyFiles = () => new Error(`Can't attach ${path.basename(real)}: only files can be attached`);
  const changed = () => new Error(`Can't attach ${path.basename(real)}: it changed while being read`);
  const initial = await fsp.stat(real);
  if (!initial.isFile()) throw onlyFiles();
  const handle = await fsp.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw onlyFiles();
    if (stat.dev !== initial.dev || stat.ino !== initial.ino) throw changed();
    const mimeType = readImagesUpTo ? sniffImage(await readAt(handle, 0, 16)) : undefined;
    if (!mimeType) {
      if (stat.size > CHAT_FILE_MAX_BYTES) throw new Error(`Can't attach ${path.basename(real)}: files must be 20 MB or smaller`);
      return { size: stat.size };
    }
    if (stat.size > CHAT_IMAGE_SOURCE_MAX_BYTES) throw new ChatImageFitError('too_large', 413, CHAT_IMAGE_SOURCE_LIMIT_MESSAGE);
    if (stat.size > readImagesUpTo) return { size: stat.size, mimeType };
    const data = Buffer.alloc(stat.size);
    for (let read = 0; read < data.length;) {
      const { bytesRead } = await handle.read(data, read, data.length - read, read);
      if (!bytesRead) throw changed();
      read += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw changed();
    return { size: data.length, mimeType, data };
  } finally { await handle.close(); }
}

/** Stage a dropped or picked file. `filePath` comes from the preload's webUtils.getPathForFile. */
export async function stageAttachmentPath(agentId: string, filePath: string, name?: string): Promise<StagedChatAttachment> {
  if (!filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) throw new Error('Attachment path must be an absolute path');
  let real: string;
  try {
    real = await fsp.realpath(filePath);
  } catch {
    throw new Error(`Can't attach ${path.basename(filePath)}: it no longer exists`);
  }
  const { data, size } = await inspect(real, CHAT_IMAGE_SOURCE_MAX_BYTES);
  const displayName = name || path.basename(filePath);
  if (data) {
    let image;
    try { image = await fitChatImage(data); }
    catch (error) {
      // A valid image the fitter cannot send may still travel as an ordinary file.
      const cannotFit = error instanceof ChatImageFitError && (error.code === 'animated_image_too_large' || error.code === 'image_fit_failed');
      if (!cannotFit || size > CHAT_FILE_MAX_BYTES || size <= CHAT_IMAGE_MAX_BYTES) throw error;
    }
    if (image) {
      if (size > CHAT_IMAGE_MAX_BYTES) return saveImage(agentId, image, displayName, real);
      return remember({ agentId, path: real, name: displayName, pasted: false, kind: 'image', mimeType: image.mimeType, size });
    }
  }
  return remember({ agentId, path: real, name: displayName, pasted: false, kind: 'file', size });
}

/** Stage pasted or uploaded image bytes and return metadata for the image actually saved. */
export async function stageAttachmentData(agentId: string, data: Uint8Array, name?: string, beforeWrite?: () => void) {
  beforeWrite?.();
  return saveImage(agentId, await fitChatImage(data), name, undefined, beforeWrite);
}

async function saveImage(agentId: string, image: Awaited<ReturnType<typeof fitChatImage>>, name?: string, originalPath?: string, beforeWrite: () => void = () => {}) {
  const { mimeType, data, dimensions } = image;
  const dir = attachmentsDir(agentId);
  beforeWrite();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  beforeWrite();
  await pruneSaved(dir, beforeWrite);
  beforeWrite();
  const file = path.join(dir, `${randomUUID()}.${CHAT_MEDIA_TYPES[mimeType]}`);
  try {
    await writeFenced(file, data, { beforeCommit: beforeWrite }, 0o600);
    beforeWrite();
    const real = await fsp.realpath(file);
    beforeWrite();
    const attachment = remember({ agentId, path: real, originalPath, name: name || `pasted.${CHAT_MEDIA_TYPES[mimeType]}`, kind: 'image', mimeType, size: data.byteLength, pasted: !originalPath, saved: true });
    return { ...attachment, ...dimensions };
  } catch (error) {
    await fsp.rm(file, { force: true });
    throw error;
  }
}

/**
 * Stage uploaded file bytes in the host's attachment staging dir (#4668).
 *
 * Matches local staging's content acceptance (any regular file from 0 bytes to
 * CHAT_FILE_MAX_BYTES), generates a random UUID filename with a sanitized
 * allowlisted extension (falling back to `.bin`, never using the caller's name
 * as a path), stores the file 0600 via atomic temp-file rename, and enforces
 * the commit fence immediately before the rename.
 */
export async function stageAttachmentFileData(
  agentId: string,
  data: Uint8Array,
  name?: string,
  commit?: CommitFence,
): Promise<StagedChatAttachment> {
  if (data.byteLength > CHAT_FILE_MAX_BYTES) {
    throw new AttachmentValidationError('too_large', 413, 'Files must be 20 MB or smaller');
  }
  const ext = safeStagedAttachmentExtension(name);
  const safeName = sentFileName(name || `attachment.${ext}`);
  const dir = attachmentsDir(agentId);
  commit?.beforeCommit();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  commit?.beforeCommit();
  await pruneSaved(dir, commit?.beforeCommit);
  const file = path.join(dir, `${randomUUID()}.${ext}`);
  await writeFenced(file, data, commit, 0o600);
  const real = await fsp.realpath(file);
  return remember({
    agentId,
    path: real,
    name: safeName,
    kind: 'file',
    mimeType: 'application/octet-stream',
    size: data.byteLength,
    pasted: false,
    saved: true,
  });
}

/** Roll back a staging operation that lost its caller before ownership was published. */
export async function discardStagedAttachment(agentId: string, id: string): Promise<void> {
  const entry = staged.get(id);
  if (!entry || entry.agentId !== agentId) return;
  staged.delete(id);
  if (entry.pasted || entry.saved) await fsp.rm(entry.path, { force: true });
}

async function pruneSaved(dir: string, beforeWrite: () => void = () => {}): Promise<void> {
  const now = Date.now();
  const cutoff = now - SAVED_ATTACHMENT_TTL_MS;
  const tempCutoff = now - STALE_TEMP_MS;
  for (const name of await fsp.readdir(dir).catch((): string[] => [])) {
    const file = path.join(dir, name);
    const st = await fsp.lstat(file).catch((): null => null);
    if (!st?.isFile()) continue;
    const expired = name.endsWith('.tmp') ? st.mtimeMs < tempCutoff : st.mtimeMs < cutoff;
    if (expired) { beforeWrite(); await fsp.rm(file, { force: true }); }
  }
}

/** Content blocks for staged ids, re-checking each file. Images need `caps.images === true`. */
export async function resolveAttachments(agentId: string, ids: string[], caps: ChatCapabilities | undefined): Promise<ContentBlock[]> {
  if (ids.length > CHAT_ATTACHMENTS_MAX) throw new Error(`Attach at most ${CHAT_ATTACHMENTS_MAX} files at a time`);
  const out: ContentBlock[] = [];
  for (const id of ids) {
    const s = staged.get(id);
    if (!s || s.agentId !== agentId || Date.now() - s.at > STAGED_TTL_MS) throw new Error('An attachment expired; attach it again');
    // The file may have changed since it was staged: check it again.
    if (s.pasted && caps?.images !== true) throw new Error("This agent's chat can't take images");
    const selected = caps?.images !== true && s.originalPath ? s.originalPath : s.path;
    const real = await fsp.realpath(selected).catch((): null => null);
    if (real !== selected) throw new Error(`Can't attach ${s.name}: it moved or was deleted`);
    const now = await inspect(real, caps?.images === true ? CHAT_IMAGE_MAX_BYTES : 0);
    if (caps?.images === true && now.data) {
      const image = await fitChatImage(now.data);
      out.push({ type: 'image', mimeType: image.mimeType, path: real, name: s.name });
      continue;
    }
    if (caps?.images === true && now.mimeType && s.kind === 'image') {
      throw new Error(`Can't attach ${s.name}: it changed after staging; attach it again`);
    }
    if (s.pasted) throw new Error(`Can't attach ${s.name}: it is no longer an image`);
    if (now.size > CHAT_FILE_MAX_BYTES) throw new Error(`Can't attach ${s.name}: files must be 20 MB or smaller`);
    out.push({ type: 'file', path: real, name: s.name });
  }
  return out;
}

/** For tests. */
export function clearStagedAttachments(): void {
  staged.clear();
}
