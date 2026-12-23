/**
 * File chips, previews and links in a remote chat (#4668), answered by the
 * host's existing phone routes over the pinned connection: `/stat` for chips,
 * `/content?path=` for a chip's preview, `/link?href=` for a Markdown link.
 * The host resolves every path with its desktop chat rules and size checks
 * (no project-root confinement, #2478); this side validates the answers and
 * never echoes a refusal body. Nothing here touches this computer's files.
 */
import type { ChatFileInfo, ChatFileKind, ChatFilePreview, ChatHandshakeRetryResult, ChatLocalImageResult } from '../../shared/chat';
import { CHAT_DRIVER_IDS, CHAT_MEDIA_TYPES, isMediaRef } from '../../shared/chat';
import { MOBILE_CONTENT_MAX_BASE64, MOBILE_CONTENT_MAX_BYTES } from '../../shared/annex-binary-limits';
import { isRecord } from '../../shared/records';
import { bool, count, either, matching, oneOf, optional, record, text, type Read } from './annex-host-call';
import { parseParityJson, readParityRefusal } from './annex-parity-call';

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

export class RemoteChatFileError extends Error {}

/** Whether these could name a computer and an agent on it. */
export function isRemoteChatTarget(machine: string, agentId: string): boolean {
  return !(!machine || machine.length > 256 || !agentId || agentId.length > 256 || /[\0\r\n]/.test(machine + agentId));
}
function target(machine: string, agentId: string): void {
  if (!isRemoteChatTarget(machine, agentId)) throw new RemoteChatFileError('Invalid remote chat');
}
const base = (agentId: string) => `/api/v1/mobile/agents/${encodeURIComponent(agentId)}`;

const invalid = (what = 'answer') => new RemoteChatFileError(`Invalid ${what} from the other computer`);
/** What `read` keeps of an answer. Why one is refused isn't said. */
function described<T>(read: Read<T>, value: unknown, what?: string): T {
  // telemetry-exempt: the caller is told; the answer itself is never repeated.
  try { return read(value); } catch { throw invalid(what); }
}
const textUpTo = (max: number) => matching((value): value is string => typeof value === 'string' && !!value && value.length <= max);
const fileKind = matching((value): value is ChatFileKind => KINDS.has(String(value)));

/** The JSON object the host answers. A refusal's body is never repeated: it could name paths or hold private text. */
async function askJson(request: ChatFilesTransport, machine: string, input: ChatFilesRequest, refused: (response: { status: number; body: Buffer }) => string): Promise<Record<string, unknown>> {
  const response = await request(machine, input);
  if (response.body.byteLength > input.maxResponseBytes) throw new RemoteChatFileError('The other computer’s answer was too large');
  if (response.status !== 200) throw new RemoteChatFileError(refused(response));
  const answer = parseParityJson(response.body);
  if (!isRecord(answer)) throw invalid();
  return answer;
}

const getJson = (request: ChatFilesTransport, machine: string, path: string, max: number) =>
  askJson(request, machine, { method: 'GET', path, timeoutMs: 30_000, maxResponseBytes: max }, ({ status }) => status === 404
    ? 'This file isn’t available on the other computer' : `The other computer refused the file request (HTTP ${status})`);

const CHIP = record({ path: text, exists: bool, kind: optional(fileKind) });

/** File chips: which of the paths an agent named are files on the host, and what kind. */
export async function statRemoteChatPaths(request: ChatFilesTransport, machine: string, agentId: string, paths: string[]): Promise<ChatFileInfo[]> {
  target(machine, agentId);
  if (!Array.isArray(paths) || !paths.length) return [];
  if (paths.length > MAX_PATHS || paths.some((p) => typeof p !== 'string' || !p || p.length > MAX_PATH_LENGTH)) throw new RemoteChatFileError('Invalid paths');
  const query = new URLSearchParams(paths.map((p) => ['path', p]));
  const body = await getJson(request, machine, `${base(agentId)}/stat?${query}`, METADATA_MAX_BYTES);
  const answers = body.paths;
  if (body.version !== 1 || !Array.isArray(answers) || answers.length !== paths.length) throw invalid();
  return answers.map((raw, i) => {
    const { path, exists, kind } = described(CHIP, raw);
    if (path !== paths[i]) throw invalid();
    return exists ? { path, exists, ...(kind !== undefined && { kind }) } : { path, exists };
  });
}

/** Left out when it isn't what this version shows. */
const shown = <T>(is: (value: unknown) => boolean): Read<T | undefined> => value => (is(value) ? value as T : undefined);
const PREVIEW = record({
  kind: fileKind, name: matching((value): value is string => typeof value === 'string' && value.length <= 1024), size: count,
  text: optional(text), truncated: optional(bool), mimeType: optional(text), tooLarge: optional(bool),
  entries: shown<ChatFilePreview['entries']>(Array.isArray), entryCount: shown<number>(Number.isSafeInteger),
  caps: shown<ChatFilePreview['caps']>((value) => !!value && typeof value === 'object'),
});
/** The bytes sent as `base64`, or null when they aren't exactly that or are more than allowed. */
export function contentBytes(base64: unknown, maximum = MOBILE_CONTENT_MAX_BYTES): Buffer | null {
  if (typeof base64 !== 'string' || base64.length > MOBILE_CONTENT_MAX_BASE64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
  const data = Buffer.from(base64, 'base64');
  return data.byteLength > maximum || data.toString('base64') !== base64 ? null : data;
}

/** A chip's preview, read on the host with its preview rules and size checks. */
export async function previewRemoteChatFile(request: ChatFilesTransport, machine: string, agentId: string, filePath: string): Promise<ChatFilePreview> {
  target(machine, agentId);
  if (typeof filePath !== 'string' || !filePath || filePath.length > MAX_PATH_LENGTH) throw new RemoteChatFileError('Invalid path');
  const body = await getJson(request, machine, `${base(agentId)}/content?${new URLSearchParams({ path: filePath })}`, PREVIEW_MAX_BYTES);
  const preview: ChatFilePreview = described(PREVIEW, body, 'preview');
  if (body.base64 !== undefined) {
    const data = contentBytes(body.base64);
    if (!data) throw invalid('preview');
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
  if (body.version !== 1) throw invalid();
  if (body.type === 'file' && typeof body.path === 'string' && body.path && body.path.length <= 4096) return { kind: 'file', path: body.path };
  if (body.type === 'directory') throw new RemoteChatFileError('Folders on another computer can’t be shown here');
  throw new RemoteChatFileError('This file isn’t available on the other computer');
}

const postJson = (request: ChatFilesTransport, machine: string, path: string, payload: Record<string, unknown>, timeoutMs = 30_000) =>
  askJson(request, machine, {
    method: 'POST', path, body: Buffer.from(JSON.stringify(payload), 'utf8'), headers: { 'content-type': 'application/json' },
    timeoutMs, maxResponseBytes: PARITY_RESPONSE_MAX_BYTES,
  }, (response) => {
    const { status, committed } = readParityRefusal(response);
    if (status === 409 && committed === true) return 'The operation finished on the other computer, but this connection is no longer authorized';
    return status === 404 ? 'This item isn’t available on the other computer' : `The other computer refused the request (HTTP ${status})`;
  });

const pixels = matching((value): value is number => Number.isSafeInteger(value) && (value as number) > 0);
const NOT_IMPORTED = record({ ok: oneOf(false), reason: oneOf('missing', 'unsupported', 'too-large', 'unavailable') });
const IMPORTED = record({
  ok: oneOf(true), mediaRef: matching(isMediaRef),
  mimeType: matching((value): value is string => typeof value === 'string' && Object.prototype.hasOwnProperty.call(CHAT_MEDIA_TYPES, value)),
  width: optional(pixels), height: optional(pixels),
});

/** Import an image named by path in a remote agent's chat into that host's media store (#4668). */
export async function importRemoteChatImage(
  request: ChatFilesTransport,
  machine: string,
  agentId: string,
  src: string,
): Promise<ChatLocalImageResult> {
  target(machine, agentId);
  if (typeof src !== 'string' || !src || src.length > MAX_PATH_LENGTH) throw new RemoteChatFileError('Invalid path');
  const body = await postJson(request, machine, `${base(agentId)}/import-local-image`, { src });
  if (body.version !== 1) throw invalid();
  const result = described(either(NOT_IMPORTED, IMPORTED), body);
  if (!result.ok) return result;
  const { width, height, ...image } = result;
  return { ...image, ...(width !== undefined && height !== undefined && { width, height }) };
}

const HANDSHAKE = record({
  status: oneOf('passed', 'failed', 'login_required', 'policy_blocked', 'cannot_probe', 'stale'), message: textUpTo(2048),
  driver: optional(oneOf(...CHAT_DRIVER_IDS)), cliVersion: optional(textUpTo(80)),
  contextId: optional(matching((value): value is string => typeof value === 'string' && /^[a-f0-9]{1,128}$/.test(value))),
});

/** Retry the selected chat CLI handshake for a durable agent on its paired host (#4668). */
export async function retryRemoteChatHandshake(
  request: ChatFilesTransport,
  machine: string,
  agentId: string,
): Promise<ChatHandshakeRetryResult> {
  target(machine, agentId);
  // Handshake probes can run up to PROBE_DEADLINE_MS (60 s) on the host.
  const body = await postJson(request, machine, `${base(agentId)}/retry-handshake`, {}, 70_000);
  if (body.version !== 1) throw invalid();
  return described(HANDSHAKE, body);
}
