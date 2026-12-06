/**
 * Host-side remote parity for chat local image import (`chat:import-local-image`)
 * and explicit chat CLI handshake retry (`chat:retry-handshake`) (#4668).
 *
 * Both routes sit behind pinned mTLS + `controlsThisMachine` + `withSettingsSurface`.
 * Authorization is rechecked before reads/dispatch, AT COMMIT (immediately before
 * media-store rename or driver-health clear), and after commit (`409 committed`
 * once disk or health state has committed, after finishing follow-through).
 *
 * Rich chat file access intentionally has no project-root confinement (#2478);
 * only correctness, regular-file, sniffing and size checks apply. File paths and
 * image bytes never enter logs, telemetry or error replies.
 */

import * as os from 'node:os';
import type { ChatHandshakeRetryResult, ChatLocalImageResult } from '../../shared/chat';
import { RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { createDiagRedactor } from '../telemetry/diag-redaction';
import { importChatImage } from './agent-runtime/chat-files';
import type { StoreMediaCommitFence } from './agent-runtime/chat-media';
import { retryAgentHandshake, type HandshakeRetryFence } from './agent-runtime/handshake-retry';
import { isGraduatedFeatureOn } from './experimental-settings';

export const ANNEX_CHAT_PARITY_LIMITS = {
  /** Covers 1024-char `src` with worst-case 6x JSON `\uXXXX` escaping plus wrapper. */
  importLocalImageMaxBodyBytes: 8 * 1024,
  /** Empty body or `{}` only. */
  retryHandshakeMaxBodyBytes: 1024,
  maxResponseBytes: 16 * 1024,
  maxSrcLength: 1024,
  maxAgentIdLength: 256,
} as const;

export interface ChatParityReply {
  status: number;
  body: Record<string, unknown>;
  committed?: boolean;
}

class ChatParityAbortError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

let cachedRedactor: ReturnType<typeof createDiagRedactor> | null = null;
function diagRedactor() {
  return (cachedRedactor ??= createDiagRedactor({ homeDir: os.homedir() }));
}

const UNIX_ABS_PATH_RE = /(^|[\s"'([:=])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]+/g;
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s"'<>|]+/g;

/** Redact secrets, home paths and non-home absolute paths before returning any text. */
export function redactChatParityText(value: string): string {
  const scrubbed = diagRedactor().text(value);
  return scrubbed
    .replace(UNIX_ABS_PATH_RE, '$1[path]')
    .replace(WIN_ABS_PATH_RE, '[path]');
}

export function validateChatParityAgentId(rawSegment: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    // telemetry-exempt: malformed URL encoding returns 400 invalid_id.
    return null;
  }
  if (!decoded || decoded.length > ANNEX_CHAT_PARITY_LIMITS.maxAgentIdLength) return null;
  if (decoded === '.' || decoded === '..') return null;
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x2f || code === 0x5c) return null;
  }
  return decoded;
}

export function parseImportLocalImageBody(
  raw: Buffer,
): { ok: true; src: string } | { ok: false; error: 'invalid_body' } {
  const text = raw.toString('utf8').trim();
  if (!text) return { ok: false, error: 'invalid_body' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // telemetry-exempt: never log raw request body.
    return { ok: false, error: 'invalid_body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'invalid_body' };
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'src') return { ok: false, error: 'invalid_body' };
  const { src } = record;
  if (typeof src !== 'string' || src.length === 0 || src.length > ANNEX_CHAT_PARITY_LIMITS.maxSrcLength) {
    return { ok: false, error: 'invalid_body' };
  }
  return { ok: true, src };
}

export function parseRetryHandshakeBody(
  raw: Buffer,
): { ok: true } | { ok: false; error: 'invalid_body' } {
  const text = raw.toString('utf8').trim();
  if (!text) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // telemetry-exempt: never log raw request body.
    return { ok: false, error: 'invalid_body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'invalid_body' };
  if (Object.keys(parsed as Record<string, unknown>).length > 0) return { ok: false, error: 'invalid_body' };
  return { ok: true };
}

function boundedReply(status: number, body: Record<string, unknown>, committed = false): ChatParityReply {
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > ANNEX_CHAT_PARITY_LIMITS.maxResponseBytes) {
    return { status: 500, body: { error: 'response_too_large' }, ...(committed ? { committed: true } : {}) };
  }
  return { status, body, ...(committed ? { committed: true } : {}) };
}

export interface AnnexChatParityLookupDeps {
  findAgent: (agentId: string) => Promise<{ projectPath: string } | null>;
  isTrackedQuickAgent: (agentId: string) => boolean;
}

export interface AnnexChatParityDeps extends AnnexChatParityLookupDeps {
  isRichContentEnabled: () => boolean;
  importChatImage: (agentId: string, src: string, commit: StoreMediaCommitFence) => Promise<ChatLocalImageResult>;
  retryAgentHandshake: (projectPath: string, agentId: string, fence: HandshakeRetryFence) => Promise<ChatHandshakeRetryResult>;
}

export function createAnnexChatParityHost(deps: AnnexChatParityDeps) {
  return {
    async importLocalImage(
      rawAgentId: string,
      rawBody: Buffer,
      authorized: () => boolean,
    ): Promise<ChatParityReply> {
      const agentId = validateChatParityAgentId(rawAgentId);
      if (!agentId) return { status: 400, body: { error: 'invalid_id' } };
      const parsed = parseImportLocalImageBody(rawBody);
      if (parsed.ok === false) return { status: 400, body: { error: parsed.error } };
      if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
      if (!deps.isRichContentEnabled()) return { status: 404, body: { error: 'content_unavailable' } };

      const durable = await deps.findAgent(agentId);
      if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
      if (!deps.isRichContentEnabled()) return { status: 404, body: { error: 'content_unavailable' } };
      if (!durable && !deps.isTrackedQuickAgent(agentId)) {
        return { status: 404, body: { error: 'agent_not_found' } };
      }

      let committed = false;
      const beforeCommit = () => {
        if (!authorized()) throw new ChatParityAbortError('authorization_revoked', 403);
        if (!deps.isRichContentEnabled()) throw new ChatParityAbortError('content_unavailable', 404);
      };
      const onCommitted = () => { committed = true; };

      try {
        const result = await deps.importChatImage(agentId, parsed.src, { beforeCommit, onCommitted });
        if (!authorized()) {
          return committed
            ? { status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true }
            : { status: 403, body: { error: 'authorization_revoked' } };
        }
        if (!deps.isRichContentEnabled()) {
          return committed
            ? { status: 409, body: { error: 'content_unavailable', committed: true }, committed: true }
            : { status: 404, body: { error: 'content_unavailable' } };
        }
        return boundedReply(200, { version: 1, ...result }, committed);
      } catch (err) {
        // telemetry-exempt: paths and image bytes must never enter logs or telemetry.
        if (err instanceof ChatParityAbortError) {
          if (committed) return { status: 409, body: { error: err.code, committed: true }, committed: true };
          return { status: err.status, body: { error: err.code } };
        }
        if (!authorized()) {
          return committed
            ? { status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true }
            : { status: 403, body: { error: 'authorization_revoked' } };
        }
        if (!deps.isRichContentEnabled()) {
          return committed
            ? { status: 409, body: { error: 'content_unavailable', committed: true }, committed: true }
            : { status: 404, body: { error: 'content_unavailable' } };
        }
        return { status: 500, body: { error: 'import_local_image_failed' }, ...(committed ? { committed: true } : {}) };
      }
    },

    async retryHandshake(
      rawAgentId: string,
      rawBody: Buffer,
      authorized: () => boolean,
    ): Promise<ChatParityReply> {
      const agentId = validateChatParityAgentId(rawAgentId);
      if (!agentId) return { status: 400, body: { error: 'invalid_id' } };
      const parsed = parseRetryHandshakeBody(rawBody);
      if (parsed.ok === false) return { status: 400, body: { error: parsed.error } };
      if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };

      const durable = await deps.findAgent(agentId);
      if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
      if (!durable) return { status: 404, body: { error: 'agent_not_found' } };

      let committed = false;
      const assertAuth = () => {
        if (!authorized()) throw new ChatParityAbortError('authorization_revoked', 403);
      };
      const onCommitted = () => { committed = true; };

      try {
        const result = await deps.retryAgentHandshake(durable.projectPath, agentId, {
          beforeDispatch: assertAuth,
          beforeCommit: assertAuth,
          onCommitted,
        });
        if (!authorized()) {
          return committed
            ? { status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true }
            : { status: 403, body: { error: 'authorization_revoked' } };
        }
        const safeResult: ChatHandshakeRetryResult = {
          status: result.status,
          message: redactChatParityText(result.message),
          ...(result.driver !== undefined ? { driver: result.driver } : {}),
          ...(result.cliVersion !== undefined ? { cliVersion: result.cliVersion } : {}),
          ...(result.contextId !== undefined ? { contextId: result.contextId } : {}),
        };
        return boundedReply(200, { version: 1, ...safeResult }, committed);
      } catch (err) {
        // telemetry-exempt: CLI paths, env and prefix details never enter remote errors or telemetry.
        if (err instanceof ChatParityAbortError) {
          if (committed) return { status: 409, body: { error: err.code, committed: true }, committed: true };
          return { status: err.status, body: { error: err.code } };
        }
        if (!authorized()) {
          return committed
            ? { status: 409, body: { error: 'authorization_revoked', committed: true }, committed: true }
            : { status: 403, body: { error: 'authorization_revoked' } };
        }
        return { status: 500, body: { error: 'retry_handshake_failed' }, ...(committed ? { committed: true } : {}) };
      }
    },
  };
}

export function createDefaultAnnexChatParityHost(lookup: AnnexChatParityLookupDeps) {
  return createAnnexChatParityHost({
    findAgent: (agentId) => lookup.findAgent(agentId),
    isTrackedQuickAgent: (agentId) => lookup.isTrackedQuickAgent(agentId),
    isRichContentEnabled: () => isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG),
    importChatImage: (agentId, src, commit) => importChatImage(agentId, src, commit),
    retryAgentHandshake: (projectPath, agentId, fence) => retryAgentHandshake(projectPath, agentId, fence),
  });
}
