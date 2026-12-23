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
import { answerWith, changing, refuse, whileAuthorized, type ParityAccess } from './annex-parity-access';
import { bodyFields, emptyBody, invalidBody, invalidId, jsonBytes } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';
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

export type ChatParityReply = ParityReply;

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

const agentIdFrom = (rawSegment: string): string => validateChatParityAgentId(rawSegment) ?? invalidId();

/** What a body says, or nothing for an empty one. */
function jsonFrom(raw: Buffer): unknown {
  const text = raw.toString('utf8').trim();
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    // telemetry-exempt: never log raw request body.
    return invalidBody();
  }
}

function imageSrcFrom(raw: Buffer): string {
  const { src } = bodyFields(jsonFrom(raw), ['src']);
  return typeof src === 'string' && src.length > 0 && src.length <= ANNEX_CHAT_PARITY_LIMITS.maxSrcLength ? src : invalidBody();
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

/** The answer when something ended this: with a 409 once the change was made. */
const endedWith = (made: boolean, status: number, error: string): ParityReply => (
  made ? { status: 409, body: { error, committed: true }, committed: true } : refuse(status, error)
);

/** What a service checks right before it saves, and tells once it has. */
interface Commit { check: () => void; onCommitted: () => void }

/**
 * Makes a change whose service says when it's saved. `allowed` ends it like a lost access would. A failure is only named:
 * paths, image bytes and what a CLI said never leave this computer.
 */
function changeWith(access: ParityAccess, failure: string, work: (commit: Commit) => Promise<object>, allowed: (made: boolean) => void = () => {}): Promise<ParityReply> {
  let made = false;
  const refusal = (): ParityReply => {
    allowed(made);
    return { ...refuse(500, failure), ...(made && { committed: true }) };
  };
  return changing(access, { made: () => made, ended: endedWith(true, 403, 'authorization_revoked'), refusal }, async (check) => {
    const result = await work({ check: () => { check(); allowed(made); }, onCommitted: () => { made = true; } });
    check();
    allowed(made);
    const body = { version: 1, ...result };
    return jsonBytes(body) > ANNEX_CHAT_PARITY_LIMITS.maxResponseBytes ? refuse(500, 'response_too_large') : { status: 200, body };
  });
}

export function createAnnexChatParityHost(deps: AnnexChatParityDeps) {
  const richContentOn = (made = false): void => {
    if (!deps.isRichContentEnabled()) answerWith(endedWith(made, 404, 'content_unavailable'));
  };
  return {
    importLocalImage: (rawAgentId: string, rawBody: Buffer, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const agentId = agentIdFrom(rawAgentId);
      const src = imageSrcFrom(rawBody);
      richContentOn();
      const agent = await access.step(() => deps.findAgent(agentId));
      richContentOn();
      if (!agent && !deps.isTrackedQuickAgent(agentId)) return refuse(404, 'agent_not_found');
      return changeWith(access, 'import_local_image_failed', ({ check, onCommitted }) => (
        deps.importChatImage(agentId, src, { beforeCommit: check, onCommitted })
      ), richContentOn);
    }),
    retryHandshake: (rawAgentId: string, rawBody: Buffer, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const agentId = agentIdFrom(rawAgentId);
      emptyBody(jsonFrom(rawBody));
      const agent = await access.step(() => deps.findAgent(agentId));
      if (!agent) return refuse(404, 'agent_not_found');
      return changeWith(access, 'retry_handshake_failed', async ({ check, onCommitted }) => {
        const { status, message, driver, cliVersion, contextId } = await deps.retryAgentHandshake(agent.projectPath, agentId, { beforeDispatch: check, beforeCommit: check, onCommitted });
        return { status, message: redactChatParityText(message), driver, cliVersion, contextId };
      });
    }),
  };
}

export const createDefaultAnnexChatParityHost = (lookup: AnnexChatParityLookupDeps) => createAnnexChatParityHost({
  ...lookup,
  isRichContentEnabled: () => isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG),
  importChatImage,
  retryAgentHandshake,
});
