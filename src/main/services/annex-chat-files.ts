/**
 * File chips, previews and links in a remote chat (#4668), answered by the
 * host's existing phone routes over the pinned connection: `/stat` for chips,
 * `/content?path=` for a chip's preview, `/link?href=` for a Markdown link.
 * The host resolves every path with its desktop chat rules and size checks
 * (no project-root confinement, #2478); this side validates the answers and
 * never echoes a refusal body. Nothing here touches this computer's files.
 */
import type { ChatDriverId, ChatFileInfo, ChatFileKind, ChatFilePreview, ChatHandshakeRetryResult, ChatLocalImageResult } from '../../shared/chat';
import { CHAT_DRIVER_IDS, CHAT_MEDIA_TYPES, isMediaRef } from '../../shared/chat';
import { MOBILE_CONTENT_MAX_BASE64, MOBILE_CONTENT_MAX_BYTES } from '../../shared/annex-binary-limits';

export interface ChatFilesRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: Buffer;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}
export type ChatFilesTransport = (machine: string, input: ChatFilesRequest) => Promise<{ status: number; body: Buffer }>;

/** The host's `/stat` batch cap (MAX_STAT_PATHS), and its per-path length. */
const MAX_PATHS = 200;
const MAX_PATH_LENGTH = 1024;
const METADATA_MAX_BYTES = 256 * 1024;
const PARITY_RESPONSE_MAX_BYTES = 16 * 1024;
const PREVIEW_MAX_BYTES = MOBILE_CONTENT_MAX_BASE64 + METADATA_MAX_BYTES;
const KINDS: ReadonlySet<string> = new Set<ChatFileKind>(['text', 'image', 'video', 'audio', 'pdf', 'zip', 'other']);
const LOCAL_IMAGE_REASONS: ReadonlySet<string> = new Set(['missing', 'unsupported', 'too-large', 'unavailable']);
const HANDSHAKE_STATUSES: ReadonlySet<string> = new Set(['passed', 'failed', 'login_required', 'policy_blocked', 'cannot_probe', 'stale']);

export class RemoteChatFileError extends Error {}

function target(machine: string, agentId: string): void {
  if (!machine || machine.length > 256 || !agentId || agentId.length > 256 || /[\0\r\n]/.test(machine + agentId)) throw new RemoteChatFileError('Invalid remote chat');
}
const base = (agentId: string) => `/api/v1/mobile/agents/${encodeURIComponent(agentId)}`;

async function getJson(request: ChatFilesTransport, machine: string, path: string, max: number): Promise<Record<string, unknown>> {
  const response = await request(machine, { method: 'GET', path, timeoutMs: 30_000, maxResponseBytes: max });
  if (response.body.byteLength > max) throw new RemoteChatFileError('The other computer’s answer was too large');
  if (response.status !== 200) {
    // Never echo the host's body: it could name paths.
    throw new RemoteChatFileError(response.status === 404 ? 'This file isn’t available on the other computer' : `The other computer refused the file request (HTTP ${response.status})`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(response.body.toString('utf8')); }
  catch { throw new RemoteChatFileError('Invalid answer from the other computer'); } // telemetry-exempt: never echo response bytes
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RemoteChatFileError('Invalid answer from the other computer');
  return parsed as Record<string, unknown>;
}

/** File chips: which of the paths an agent named are files on the host, and what kind. */
export async function statRemoteChatPaths(request: ChatFilesTransport, machine: string, agentId: string, paths: string[]): Promise<ChatFileInfo[]> {
  target(machine, agentId);
  if (!Array.isArray(paths) || !paths.length) return [];
  if (paths.length > MAX_PATHS || paths.some((p) => typeof p !== 'string' || !p || p.length > MAX_PATH_LENGTH)) throw new RemoteChatFileError('Invalid paths');
  const query = new URLSearchParams(paths.map((p) => ['path', p]));
  const body = await getJson(request, machine, `${base(agentId)}/stat?${query}`, METADATA_MAX_BYTES);
  const answers = body.paths;
  if (body.version !== 1 || !Array.isArray(answers) || answers.length !== paths.length) throw new RemoteChatFileError('Invalid answer from the other computer');
  return answers.map((raw, i) => {
    const answer = raw as { path?: unknown; exists?: unknown; kind?: unknown } | null;
    if (!answer || answer.path !== paths[i] || typeof answer.exists !== 'boolean' || answer.kind !== undefined && !KINDS.has(String(answer.kind))) {
      throw new RemoteChatFileError('Invalid answer from the other computer');
    }
    return answer.exists
      ? { path: paths[i], exists: true, ...(answer.kind !== undefined && { kind: answer.kind as ChatFileKind }) }
      : { path: paths[i], exists: false };
  });
}

/** A chip's preview, read on the host with its preview rules and size checks. */
export async function previewRemoteChatFile(request: ChatFilesTransport, machine: string, agentId: string, filePath: string): Promise<ChatFilePreview> {
  target(machine, agentId);
  if (typeof filePath !== 'string' || !filePath || filePath.length > MAX_PATH_LENGTH) throw new RemoteChatFileError('Invalid path');
  const body = await getJson(request, machine, `${base(agentId)}/content?${new URLSearchParams({ path: filePath })}`, PREVIEW_MAX_BYTES);
  const { base64, ...metadata } = body as Record<string, unknown> & { base64?: unknown };
  if (!KINDS.has(String(metadata.kind)) || typeof metadata.name !== 'string' || metadata.name.length > 1024
    || !Number.isSafeInteger(metadata.size) || (metadata.size as number) < 0
    || metadata.text !== undefined && typeof metadata.text !== 'string'
    || metadata.mimeType !== undefined && typeof metadata.mimeType !== 'string'
    || metadata.truncated !== undefined && typeof metadata.truncated !== 'boolean'
    || metadata.tooLarge !== undefined && typeof metadata.tooLarge !== 'boolean') throw new RemoteChatFileError('Invalid preview from the other computer');
  const preview: ChatFilePreview = {
    kind: metadata.kind as ChatFileKind, name: metadata.name, size: metadata.size as number,
    ...(metadata.text !== undefined && { text: metadata.text as string }),
    ...(metadata.truncated !== undefined && { truncated: metadata.truncated as boolean }),
    ...(metadata.mimeType !== undefined && { mimeType: metadata.mimeType as string }),
    ...(metadata.tooLarge !== undefined && { tooLarge: metadata.tooLarge as boolean }),
    ...(Array.isArray(metadata.entries) && { entries: metadata.entries as ChatFilePreview['entries'] }),
    ...(Number.isSafeInteger(metadata.entryCount) && { entryCount: metadata.entryCount as number }),
    ...(metadata.caps && typeof metadata.caps === 'object' && { caps: metadata.caps as ChatFilePreview['caps'] }),
  };
  if (base64 !== undefined) {
    if (typeof base64 !== 'string' || base64.length > MOBILE_CONTENT_MAX_BASE64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
      throw new RemoteChatFileError('Invalid preview from the other computer');
    }
    const data = Buffer.from(base64, 'base64');
    if (data.byteLength > MOBILE_CONTENT_MAX_BYTES || data.toString('base64') !== base64) throw new RemoteChatFileError('Invalid preview from the other computer');
    preview.data = new Uint8Array(data);
  }
  return preview;
}

/**
 * A Markdown link in a remote chat: a file to show in the preview, read from
 * the host. A folder, or anything the host won't show, is refused: revealing
 * one opens this computer's file manager, which can't show the host's.
 */
export async function resolveRemoteChatLink(request: ChatFilesTransport, machine: string, agentId: string, href: string): Promise<{ kind: 'file'; path: string }> {
  target(machine, agentId);
  if (typeof href !== 'string' || !href || href.length > MAX_PATH_LENGTH) throw new RemoteChatFileError('Invalid link');
  const body = await getJson(request, machine, `${base(agentId)}/link?${new URLSearchParams({ href })}`, METADATA_MAX_BYTES);
  if (body.version !== 1) throw new RemoteChatFileError('Invalid answer from the other computer');
  if (body.type === 'file' && typeof body.path === 'string' && body.path && body.path.length <= 4096) return { kind: 'file', path: body.path };
  if (body.type === 'directory') throw new RemoteChatFileError('Folders on another computer can’t be shown here');
  throw new RemoteChatFileError('This file isn’t available on the other computer');
}

async function postJson(
  request: ChatFilesTransport,
  machine: string,
  path: string,
  payload: Record<string, unknown>,
  max: number,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const response = await request(machine, {
    method: 'POST',
    path,
    body,
    headers: { 'content-type': 'application/json' },
    timeoutMs,
    maxResponseBytes: max,
  });
  if (response.body.byteLength > max) throw new RemoteChatFileError('The other computer’s answer was too large');
  if (response.status !== 200) {
    // Never echo an arbitrary server body (which could contain paths or private text).
    if (response.status === 409) {
      let committed = false;
      try {
        const parsed = JSON.parse(response.body.toString('utf8')) as { committed?: unknown };
        committed = parsed?.committed === true;
      } catch {
        // telemetry-exempt: never echo response bytes.
      }
      if (committed) throw new RemoteChatFileError('The operation finished on the other computer, but this connection is no longer authorized');
    }
    throw new RemoteChatFileError(response.status === 404
      ? 'This item isn’t available on the other computer'
      : `The other computer refused the request (HTTP ${response.status})`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(response.body.toString('utf8')); }
  catch { throw new RemoteChatFileError('Invalid answer from the other computer'); } // telemetry-exempt: never echo response bytes
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RemoteChatFileError('Invalid answer from the other computer');
  return parsed as Record<string, unknown>;
}

/** Import an image named by path in a remote agent's chat into that host's media store (#4668). */
export async function importRemoteChatImage(
  request: ChatFilesTransport,
  machine: string,
  agentId: string,
  src: string,
): Promise<ChatLocalImageResult> {
  target(machine, agentId);
  if (typeof src !== 'string' || !src || src.length > MAX_PATH_LENGTH) throw new RemoteChatFileError('Invalid path');
  const body = await postJson(request, machine, `${base(agentId)}/import-local-image`, { src }, PARITY_RESPONSE_MAX_BYTES);
  if (body.version !== 1 || typeof body.ok !== 'boolean') throw new RemoteChatFileError('Invalid answer from the other computer');
  if (!body.ok) {
    if (typeof body.reason !== 'string' || !LOCAL_IMAGE_REASONS.has(body.reason)) {
      throw new RemoteChatFileError('Invalid answer from the other computer');
    }
    return { ok: false, reason: body.reason as Extract<ChatLocalImageResult, { ok: false }>['reason'] };
  }
  if (
    typeof body.mediaRef !== 'string' || !isMediaRef(body.mediaRef)
    || typeof body.mimeType !== 'string' || !Object.prototype.hasOwnProperty.call(CHAT_MEDIA_TYPES, body.mimeType)
  ) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  const width = body.width;
  const height = body.height;
  if (width !== undefined && (!Number.isSafeInteger(width) || (width as number) <= 0)) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  if (height !== undefined && (!Number.isSafeInteger(height) || (height as number) <= 0)) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  return {
    ok: true,
    mediaRef: body.mediaRef,
    mimeType: body.mimeType,
    ...(typeof width === 'number' && typeof height === 'number' ? { width, height } : {}),
  };
}

/** Retry the selected chat CLI handshake for a durable agent on its paired host (#4668). */
export async function retryRemoteChatHandshake(
  request: ChatFilesTransport,
  machine: string,
  agentId: string,
): Promise<ChatHandshakeRetryResult> {
  target(machine, agentId);
  // Handshake probes can run up to PROBE_DEADLINE_MS (60 s) on the host.
  const body = await postJson(request, machine, `${base(agentId)}/retry-handshake`, {}, PARITY_RESPONSE_MAX_BYTES, 70_000);
  if (
    body.version !== 1
    || typeof body.status !== 'string' || !HANDSHAKE_STATUSES.has(body.status)
    || typeof body.message !== 'string' || !body.message || body.message.length > 2048
  ) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  if (body.driver !== undefined && (typeof body.driver !== 'string' || !(CHAT_DRIVER_IDS as readonly string[]).includes(body.driver))) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  if (body.cliVersion !== undefined && (typeof body.cliVersion !== 'string' || !body.cliVersion || body.cliVersion.length > 80)) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  if (body.contextId !== undefined && (typeof body.contextId !== 'string' || !/^[a-f0-9]{1,128}$/.test(body.contextId))) {
    throw new RemoteChatFileError('Invalid answer from the other computer');
  }
  return {
    status: body.status as ChatHandshakeRetryResult['status'],
    message: body.message,
    ...(typeof body.driver === 'string' ? { driver: body.driver as ChatDriverId } : {}),
    ...(typeof body.cliVersion === 'string' ? { cliVersion: body.cliVersion } : {}),
    ...(typeof body.contextId === 'string' ? { contextId: body.contextId } : {}),
  };
}
