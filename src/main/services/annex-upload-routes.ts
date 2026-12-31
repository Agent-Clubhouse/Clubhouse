/**
 * Files a controller sends for a chat agent here: an image a phone attaches (#2453), or any file from a
 * paired computer (#4668). `annex-server.ts` says who may send, through `deps`; an upload asks again
 * after every wait, up to the moment its file is saved.
 */
import type * as http from 'http';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../../shared/chat';
import type { AnnexPeer, DurableAgentConfig, Project } from '../../shared/types';
import * as agentConfig from './agent-config';
import { getAgentRuntime } from './agent-runtime';
import type { AnnexCaller, AnnexCallerContext } from './annex-caller';
import type { AnnexPrincipal } from './annex-authorizer';
import { ANNEX_CHAT_PARITY_LIMITS, validateChatParityAgentId } from './annex-chat-parity';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { MobileUploadError, isFileUploadContentType, isUploadContentType, readCappedBody, type MobileAttachmentService } from './mobile-attachments';
import { activeDispatcher, isDispatcherProjectId } from './mobile-dispatcher';
import * as projectStore from './project-store';
import { withSettingsSurface } from './settings-audit';

interface UploadContext extends AnnexCallerContext {
  url: string;
  requireMtls(): boolean;
  mobilePrincipal?: string;
}

export interface UploadRouteDeps {
  attachments: MobileAttachmentService;
  callerOf(ctx: UploadContext): AnnexCaller;
  /** Changes when the Annex server stops. */
  serverRun(): unknown;
  /** The sender may still control this computer. */
  controls(principal: AnnexPrincipal): boolean;
  /** For a request over the control connection: its link is still up. */
  requestLive(req: http.IncomingMessage): boolean;
  findAgent(agentId: string): Promise<{ project: Project; config: DurableAgentConfig } | null>;
  /** The quick agent with this ID, as one object for as long as it is the same agent. */
  quickAgent(agentId: string): object | undefined;
  findPeer(fingerprint: string): AnnexPeer | undefined;
  surfaceOf(peer: AnnexPeer): Parameters<typeof withSettingsSurface>[0];
}

/** Refuses an upload whose body, of at most `maxBytes`, may still be on its way. */
function refuseUpload(ctx: UploadContext, maxBytes: number, bodyRead: boolean, status: number, error: string, retryAfterMs?: number): void {
  if (ctx.res.destroyed || ctx.res.writableEnded) return;
  if (retryAfterMs !== undefined) ctx.res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  if (!bodyRead) {
    // Discard a body within the cap so the client reads this answer. A bigger one is
    // drained up to a bound while the answer goes out, then the connection closes.
    const declared = Number(ctx.req.headers['content-length']);
    if (Number.isFinite(declared) && declared <= maxBytes && status !== 413) ctx.req.resume();
    else { sendJsonAndDrain(ctx.req, ctx.res, status, { version: 1, error }); return; }
  }
  sendJson(ctx.res, status, { version: 1, error });
}

const ATTACHMENT_NAME_HEADER = 'x-clubhouse-attachment-name';
const MAX_ATTACHMENT_NAME_HEADER_BYTES = 512;

function parseAttachmentNameHeader(raw: string | string[] | undefined): { ok: true; name?: string } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ATTACHMENT_NAME_HEADER_BYTES || /[\0\r\n]/.test(raw)) {
    return { ok: false };
  }
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes('\0')) return { ok: false };
    return { ok: true, name: decoded };
  } catch {
    // telemetry-exempt: malformed header encoding returns 400 invalid_header.
    return { ok: false };
  }
}

export function createUploadRoutes(deps: UploadRouteDeps) {
  /**
   * The running chat agent an upload is for, resolved before its body is read. `check` refuses once it is no longer
   * exactly that runtime and registration, or `assertAllowed` does; it is synchronous, so staging runs it inside its own
   * awaits. `close` lets go of the registration.
   */
  async function uploadTarget(agentId: string, images: boolean, assertAllowed: () => void, assertWhileResolving: () => void): Promise<{ check: () => void; close: () => Promise<void> | undefined }> {
    const projectGeneration = projectStore.projectRegistryMutationState().generation;
    const info = await deps.findAgent(agentId);
    assertWhileResolving();
    const quick = deps.quickAgent(agentId);
    if ((!info || isDisposedAgent(info.config)) && !quick) throw new MobileUploadError('agent_not_found', 404);
    const runtime = getAgentRuntime(agentId);
    const assertTakesUpload = () => {
      if (!runtime || runtime.kind !== 'chat' || getAgentRuntime(agentId) !== runtime || !runtime.isRunning()) throw new MobileUploadError('not_chat', 409);
      if (images && runtime.getCapabilities?.()?.images !== true) throw new MobileUploadError('images_not_supported', 409);
    };
    assertTakesUpload();
    const registration = info && !isDisposedAgent(info.config) ? { project: info.project, createdAt: info.config.createdAt } : undefined;
    let lease: agentConfig.DurableRegistrationLease | null = null;
    const sameAgent = (): boolean => {
      if (!registration) return !!quick && deps.quickAgent(agentId) === quick;
      const projects = projectStore.projectRegistryMutationState();
      if (projects.pending || projects.generation !== projectGeneration) return false;
      if (!isDispatcherProjectId(registration.project.id)) return !!lease?.isCurrent();
      const current = activeDispatcher(agentId)?.config;
      return !!current && !isDisposedAgent(current) && current.createdAt === registration.createdAt;
    };
    if (registration && !isDispatcherProjectId(registration.project.id)) {
      lease = await agentConfig.readDurableRegistrationLease(registration.project.path, agentId, registration.createdAt);
      try { assertWhileResolving(); } catch (error) { await lease?.close(); throw error; }
      if (!lease) throw new MobileUploadError('agent_not_found', 404);
    }
    return {
      check: () => {
        assertAllowed();
        assertTakesUpload();
        if (!sameAgent()) throw new MobileUploadError('agent_not_found', 404);
      },
      close: () => lease?.close(),
    };
  }

  /**
   * A phone uploads one image (raw bytes, image/* or application/octet-stream)
   * for a chat agent that takes images; chat.send then names it in
   * `attachmentIds` (#2453). Pinned mTLS like /mobile/commands, its own body
   * cap (the 1 MB readBody cap stays for everything else), and per-peer limits.
   */
  async function image(ctx: UploadContext, match: RegExpMatchArray): Promise<void> {
    const principal = ctx.mobilePrincipal;
    if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const run = deps.serverRun();
    const authorized = () => deps.serverRun() === run && deps.controls(ctx.principal);
    let target: Awaited<ReturnType<typeof uploadTarget>> | null = null;
    let bodyRead = false;
    const refuse = (status: number, error: string, retryAfterMs?: number) => refuseUpload(ctx, CHAT_IMAGE_SOURCE_MAX_BYTES, bodyRead, status, error, retryAfterMs);
    try {
      const agentId = decodeURIComponent(match[1]);
      if (!isUploadContentType(ctx.req.headers['content-type'])) { refuse(415, 'unsupported_media_type'); return; }
      const declared = Number(ctx.req.headers['content-length']);
      if (Number.isFinite(declared) && declared > CHAT_IMAGE_SOURCE_MAX_BYTES) { refuse(413, 'too_large'); return; }
      deps.attachments.checkLimits(principal, Number.isFinite(declared) && declared > 0 ? declared : 0);
      target = await uploadTarget(agentId, true, () => {
        if (!authorized() || ctx.principal?.via === 'reverse' && !deps.requestLive(ctx.req)) throw new MobileUploadError('authorization_revoked', 403);
      }, () => undefined);
      const body = await readCappedBody(ctx.req, CHAT_IMAGE_SOURCE_MAX_BYTES);
      bodyRead = true;
      // A peer can be revoked while its body is streaming.
      if (!authorized()) { refuse(403, 'authorization_revoked'); return; }
      const result = await deps.attachments.upload(principal, agentId, body, target.check);
      try { target.check(); } catch (error) { await deps.attachments.discard(principal, agentId, result.attachmentId); throw error; }
      sendJson(ctx.res, 200, result);
    } catch (err) {
      // telemetry-exempt: bounded upload errors go to the caller; image bytes are never logged.
      if (err instanceof MobileUploadError) refuse(err.statusCode, err.code, err.retryAfterMs);
      else refuse(400, 'upload_failed');
    } finally {
      await target?.close();
    }
  }

  /**
   * Paired-controller file attachment staging (#4668):
   * POST /api/v1/mobile/agents/:id/file-attachments.
   *
   * Behind pinned mTLS + `controlsThisMachine` + `withSettingsSurface`.
   * Matches local staging's content acceptance (0 bytes up to CHAT_FILE_MAX_BYTES = 20 MB),
   * shares the 20/min and 256 MB/day host-disk bound with image uploads, generates a
   * host-owned random UUID filename with a sanitized allowlisted extension (falling back
   * to `.bin`) stored 0600 inside `attachmentsDir(agentId)`, and rechecks authorization
   * AT COMMIT (immediately before the atomic rename; returning 409 `{committed:true}`
   * if revoked or failing after commit).
   */
  async function file(ctx: UploadContext, match: RegExpMatchArray): Promise<void> {
    if (!ctx.res.destroyed && !ctx.res.writableEnded) ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const replyJson = (status: number, body: unknown) => {
      if (ctx.res.destroyed || ctx.res.writableEnded) return;
      sendJson(ctx.res, status, body);
    };
    const caller = deps.callerOf(ctx), { principal } = caller, authorized = caller.waiting;
    const peer = deps.findPeer(principal.fingerprint);
    if (!peer) {
      if (!ctx.res.destroyed && !ctx.res.writableEnded) sendJsonAndDrain(ctx.req, ctx.res, 403, { version: 1, error: 'peer_role_not_allowed' });
      return;
    }
    let target: Awaited<ReturnType<typeof uploadTarget>> | null = null;
    let bodyRead = false;
    let committed = false;
    const refuse = (status: number, error: string, retryAfterMs?: number) => refuseUpload(ctx, CHAT_FILE_MAX_BYTES, bodyRead, status, error, retryAfterMs);
    const assertAllowed = () => { if (!authorized()) throw new MobileUploadError('authorization_revoked', 403); };
    try {
      const query = new URL(ctx.url, 'http://localhost').searchParams;
      if ([...query.keys()].length > 0) { refuse(400, 'invalid_query'); return; }
      const agentId = validateChatParityAgentId(match[1]);
      if (!agentId) { refuse(400, 'invalid_id'); return; }
      if (!isFileUploadContentType(ctx.req.headers['content-type'])) { refuse(415, 'unsupported_media_type'); return; }
      const nameHeader = parseAttachmentNameHeader(ctx.req.headers[ATTACHMENT_NAME_HEADER]);
      if (!nameHeader.ok) { refuse(400, 'invalid_header'); return; }
      const declared = Number(ctx.req.headers['content-length']);
      if (Number.isFinite(declared) && declared > CHAT_FILE_MAX_BYTES) { refuse(413, 'too_large'); return; }
      deps.attachments.checkLimits(principal.fingerprint, Math.min(Number.isFinite(declared) && declared > 0 ? declared : 0, CHAT_FILE_MAX_BYTES));
      target = await uploadTarget(agentId, false, assertAllowed, assertAllowed);
      const body = await readCappedBody(ctx.req, CHAT_FILE_MAX_BYTES);
      bodyRead = true;
      if (!authorized()) { refuse(403, 'authorization_revoked'); return; }
      const uploadOpts = {
        ...(nameHeader.name !== undefined && { name: nameHeader.name }),
        commit: { beforeCommit: target.check, onCommitted: () => { committed = true; } },
      };
      const result = await withSettingsSurface(deps.surfaceOf(peer), principal.fingerprint, () =>
        deps.attachments.uploadFile(principal.fingerprint, agentId, body, uploadOpts),
      );
      if (!authorized()) {
        if (committed) { replyJson(409, { version: 1, error: 'authorization_revoked', committed: true }); return; }
        replyJson(403, { version: 1, error: 'authorization_revoked' });
        return;
      }
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > ANNEX_CHAT_PARITY_LIMITS.maxResponseBytes) {
        replyJson(500, { version: 1, error: 'response_too_large', ...(committed ? { committed: true } : {}) });
        return;
      }
      replyJson(200, result);
    } catch (err) {
      // telemetry-exempt: bounded upload errors only; never log file paths or bytes.
      if (committed) {
        if (!authorized() || (err instanceof MobileUploadError && err.code === 'authorization_revoked')) {
          replyJson(409, { version: 1, error: 'authorization_revoked', committed: true });
          return;
        }
        replyJson(409, { version: 1, error: 'upload_failed', committed: true });
        return;
      }
      if (err instanceof MobileUploadError) refuse(err.statusCode, err.code, err.retryAfterMs);
      else if (!authorized()) refuse(403, 'authorization_revoked');
      else refuse(500, 'upload_failed');
    } finally {
      await target?.close();
    }
  }

  return { image, file };
}
