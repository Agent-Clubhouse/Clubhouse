/** Durable references to the exact version of a user-attached file. Paths stay host-private. */
import { app } from 'electron';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { ChatEventDraft, ChatFileAttachment, ContentBlock, SentFileResult } from '../../../shared/chat';
import { CHAT_ATTACHMENTS_MAX, CHAT_FILE_MAX_BYTES, CHAT_FILE_PREVIEW_TEXT_MAX_BYTES, CHAT_MEDIA_MAX_PIXELS,
  SENT_FILE_PREVIEW_MAX_BYTES, SENT_FILE_REFERENCE_MAX, SENT_FILE_TTL_MS, isChatFileAttachment, isSentFileRef, mediaDimensions, sentFileName } from '../../../shared/chat';
import { chatFileKind } from './chat-files';
import { isNetworkOrDevicePath, resolveLocalPath } from './chat-media';

interface RecordFile {
  version: 1; agentId: string; sessionId: string; real: string; digest: string;
  identity: string; attachment: ChatFileAttachment;
}
const dir = () => path.join(app.getPath('userData'), 'sent-file-references');
const recordPath = (ref: string) => path.join(dir(), ref + '.json');
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const identity = (st: fs.Stats) => JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs]);
/** Earlier records included ctime: metadata-only changes do not replace their captured bytes. */
function storedIdentity(value: string): string | null {
  try {
    const fields: unknown = JSON.parse(value);
    return Array.isArray(fields) && [4, 5].includes(fields.length) && fields.every(field => typeof field === 'number' && Number.isFinite(field))
      ? JSON.stringify(fields.slice(0, 4)) : null;
  } catch {
    // telemetry-exempt: malformed private metadata is refused without its contents.
    return null;
  }
}
let writes: Promise<unknown> = Promise.resolve();
let reading = 0;
/** One deadline for the whole echo, so up to ten files cannot hold local chat for ten timeouts. */
export const SENT_FILE_CAPTURE_TIMEOUT_MS = 5_000;

class SentFileReadError extends Error {
  constructor(readonly code: 'changed' | 'unsupported') {
    super(code);
    this.name = 'SentFileReadError';
  }
}

/** One handle, bounded bytes and post-read identity: never hash one file and preview a second. */
async function readVersion(real: string) {
  const handle = await fsp.open(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > CHAT_FILE_MAX_BYTES) throw new SentFileReadError('unsupported');
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    if (offset !== st.size || identity(await handle.stat()) !== identity(st)) throw new SentFileReadError('changed');
    return { bytes, identity: identity(st), digest: hash(bytes) };
  } finally { await handle.close(); }
}

async function pruneReferences(): Promise<void> {
  const files = (await fsp.readdir(dir())).filter(name => name.endsWith('.json') && isSentFileRef(name.slice(0, -5)));
  const rows = await Promise.all(files.map(async name => ({ name, st: await fsp.lstat(path.join(dir(), name)) })));
  const cutoff = Date.now() - SENT_FILE_TTL_MS;
  const regular = rows.filter(row => row.st.isFile());
  for (const row of regular.filter(row => row.st.mtimeMs <= cutoff)) await fsp.rm(path.join(dir(), row.name));
  const keep = regular.filter(row => row.st.mtimeMs > cutoff).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
  for (const row of keep.slice(0, Math.max(0, keep.length - SENT_FILE_REFERENCE_MAX + 1))) await fsp.rm(path.join(dir(), row.name));
}

/** Main calls this only for staged file blocks in a user/Annex echo, never model output. */
async function rememberFile(agentId: string, sessionId: string, block: Extract<import('../../../shared/chat').ContentBlock, { type: 'file' }>, active: () => boolean): Promise<ChatFileAttachment | undefined> {
  const real = await resolveLocalPath(block.path);
  if (!active() || !real || isNetworkOrDevicePath(real)) return undefined;
  const read = await readVersion(real);
  if (!active()) return undefined;
  const { kind, mimeType } = chatFileKind(real, read.bytes.subarray(0, 4096));
  const dims = kind === 'image' && mimeType ? mediaDimensions(read.bytes, mimeType) : undefined;
  const availability = kind === 'other' || dims && dims.width * dims.height > CHAT_MEDIA_MAX_PIXELS ? 'unsupported'
    : kind !== 'text' && read.bytes.length > SENT_FILE_PREVIEW_MAX_BYTES ? 'too_large' : 'available';
  const attachment: ChatFileAttachment = { version: 1, ref: `att_${randomUUID()}`, sessionId, name: sentFileName(block.name || block.path), kind,
    mimeType: mimeType ?? (kind === 'text' ? 'text/plain' : 'application/octet-stream'), size: read.bytes.length, availability,
    ...(dims && dims.width * dims.height <= CHAT_MEDIA_MAX_PIXELS && { width: dims.width, height: dims.height }), expiresAt: new Date(Date.now() + SENT_FILE_TTL_MS).toISOString() };
  const record: RecordFile = { version: 1, agentId, sessionId, real, digest: read.digest, identity: read.identity, attachment };
  if (!isChatFileAttachment(attachment) || Buffer.byteLength(JSON.stringify(record)) > 16 * 1024) return undefined;
  const save = async () => {
    if (!active()) return;
    await fsp.mkdir(dir(), { recursive: true, mode: 0o700 });
    if (!active()) return;
    await pruneReferences();
    if (!active()) return;
    await fsp.writeFile(recordPath(attachment.ref), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  };
  const pending = writes.then(save, save); writes = pending; await pending;
  return active() ? attachment : undefined;
}

export async function withSentFileAttachments(agentId: string, sessionId: string, draft: ChatEventDraft): Promise<ChatEventDraft> {
  if (draft.type !== 'user_message' || !draft.data.content.some(b => b.type === 'file')) return draft;
  const fallback = { ...draft, data: { ...draft.data, content: draft.data.content.map(block => {
    if (block.type !== 'file') return block;
    const { attachment: _supplied, ...file } = block;
    return file;
  }) } };
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      captureFileAttachments(agentId, sessionId, draft, () => active),
      new Promise<ChatEventDraft>(resolve => { timer = setTimeout(() => { active = false; resolve(fallback); }, SENT_FILE_CAPTURE_TIMEOUT_MS); }),
    ]);
  } finally {
    active = false;
    clearTimeout(timer);
  }
}

async function captureFileAttachments(agentId: string, sessionId: string, draft: Extract<ChatEventDraft, { type: 'user_message' }>, active: () => boolean): Promise<ChatEventDraft> {
  const user = draft.data.source === 'user' || draft.data.source === 'annex';
  let count = 0;
  const content: ContentBlock[] = [];
  for (const block of draft.data.content) {
    if (block.type !== 'file') { content.push(block); continue; }
    if (!active() || !user || ++count > CHAT_ATTACHMENTS_MAX) { const { attachment: _supplied, ...file } = block; content.push(file); continue; }
    try {
      const attachment = await rememberFile(agentId, sessionId, block, active);
      // A source cannot supply a reference of its own; only this host's capture is authoritative.
      const { attachment: _supplied, ...file } = block;
      content.push({ ...file, ...(attachment && { attachment }) });
    } catch {
      // telemetry-exempt: a failed capture keeps the filename fallback; no paths or bytes are logged.
      const { attachment: _supplied, ...file } = block;
      content.push(file);
    }
  }
  return { ...draft, data: { ...draft.data, content } };
}

/** GET metadata or a bounded preview. Agent/session binding and authorization are independent checks. */
export async function readSentFile(agentId: string, ref: string, sessionId: string, preview: boolean, authorized: () => boolean): Promise<SentFileResult> {
  const refused = (): SentFileResult => ({ version: 1, status: 'refused' });
  if (!authorized()) return refused();
  if (!isSentFileRef(ref) || !sessionId || sessionId.length > 256) return refused();
  if (reading >= 2) return { version: 1, status: 'busy' };
  reading++;
  try {
    let record: RecordFile;
    try {
      const file = await fsp.open(recordPath(ref), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const st = await file.stat();
        if (!st.isFile() || st.size > 16 * 1024) return { version: 1, status: 'unreadable' };
        const bytes = Buffer.alloc(st.size);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        record = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      } finally { await file.close(); }
    } catch (error) {
      // telemetry-exempt: private index failures have bounded states, never paths or content.
      return !authorized() ? refused() : { version: 1, status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
    if (!authorized()) return refused();
    if (!record || record.version !== 1 || !isChatFileAttachment(record.attachment) || typeof record.real !== 'string'
      || !path.isAbsolute(record.real) || isNetworkOrDevicePath(record.real) || !/^[0-9a-f]{64}$/.test(record.digest)
      || typeof record.identity !== 'string' || record.identity.length > 300) return { version: 1, status: 'unreadable' };
    if (record.agentId !== agentId || record.sessionId !== sessionId || record.attachment.ref !== ref || record.attachment.sessionId !== sessionId) return refused();
    if (Date.now() >= Date.parse(record.attachment.expiresAt)) return { version: 1, status: 'expired' };
    let read;
    try {
      const real = await resolveLocalPath(record.real);
      if (!authorized()) return refused();
      if (!real) return { version: 1, status: 'missing' };
      if (isNetworkOrDevicePath(real)) return refused();
      if (real !== record.real) return { version: 1, status: 'changed' };
      read = await readVersion(real);
    } catch (error) {
      // telemetry-exempt: source changes are states, never exported OS messages.
      return !authorized() ? refused() : { version: 1, status: error instanceof SentFileReadError ? 'changed' : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
    if (!authorized()) return refused();
    if (read.identity !== storedIdentity(record.identity) || read.digest !== record.digest) return { version: 1, status: 'changed' };
    const attachment = record.attachment;
    const { kind, mimeType } = chatFileKind(record.real, read.bytes.subarray(0, 4096));
    if (kind !== attachment.kind || (mimeType ?? (kind === 'text' ? 'text/plain' : 'application/octet-stream')) !== attachment.mimeType || attachment.size !== read.bytes.length) return { version: 1, status: 'unreadable' };
    const dims = kind === 'image' && mimeType ? mediaDimensions(read.bytes, mimeType) : undefined;
    if (kind === 'other' || dims && dims.width * dims.height > CHAT_MEDIA_MAX_PIXELS) return { version: 1, status: 'unsupported', attachment };
    if (kind !== 'text' && read.bytes.length > SENT_FILE_PREVIEW_MAX_BYTES) return { version: 1, status: 'too_large', attachment };
    if (!preview) return { version: 1, status: 'available', attachment };
    const value = attachment.kind === 'text'
      ? { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(read.bytes.subarray(0, CHAT_FILE_PREVIEW_TEXT_MAX_BYTES), { stream: read.bytes.length > CHAT_FILE_PREVIEW_TEXT_MAX_BYTES }), truncated: read.bytes.length > CHAT_FILE_PREVIEW_TEXT_MAX_BYTES }
      : { base64: read.bytes.toString('base64'), truncated: false };
    return { version: 1, status: 'available', attachment, preview: value };
  } finally { reading--; }
}
