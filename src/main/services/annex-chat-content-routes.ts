/**
 * What a phone or paired computer opens from a chat here: files, stored images and links it shows, a headless run's
 * transcript, files an agent sent, received artifacts, and the whole of an event it was sent only a preview of.
 * `annex-server.ts` says who is asking, through `deps`; a route asks again after every wait.
 */
import { app } from 'electron';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { loadHandoffArtifactHost } from './handoff-route-registry';
import { isArtifactId } from '../../shared/handoff-artifacts';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS } from '../../shared/received-artifact-previews';
import { isRunTranscriptAgentId } from '../../shared/remote-run-transcript';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { getAgentRuntime } from './agent-runtime';
import { ChatFileAccessError } from './agent-runtime/chat-files';
import { readSentFile } from './agent-runtime/chat-sent-files';
import { readChatTranscriptEvent } from './agent-runtime/chat-transcript';
import type { AnnexPrincipal } from './annex-authorizer';
import type { AnnexCaller } from './annex-caller';
import { readMobileChatContent } from './annex-chat-content';
import { MobileLinkQueryError, readMobileChatLink } from './annex-chat-links';
import { ANNEX_CHAT_PARITY_LIMITS, createDefaultAnnexChatParityHost, type ChatParityReply } from './annex-chat-parity';
import { readMobileChatStat } from './annex-chat-stat';
import { FULL_EVENT_MAX_BYTES, findFullEvent, fullEventDigest, rememberReviewed } from './annex-full-events';
import { sendEncodedJson, sendJson } from './annex-http';
import type { createParityRoutes } from './annex-parity-routes';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { type AnnexRouteContext, boundedErrorMeta, privateRequestRefused } from './annex-route';
import { readRunTranscriptBody, RunTranscriptQueryError, RunTranscriptRefusedError, RunTranscriptTooLargeError } from './annex-run-transcript';
import * as annexSettings from './annex-settings';
import { ArtifactPreviewNotReadyError } from './artifact-preview-content';
import { isGraduatedFeatureOn } from './experimental-settings';
import { artifactFailure } from './handoff-artifact-errors';
import { appLog } from './log-service';
import { phoneChatEvent } from './mobile-dispatcher';
import { knownQuickAgents } from './quick-agent-events';
import { ZipPreviewError, ZipPreviewBusyError } from './zip-preview';

/**
 * Test seam, unpackaged builds only: rich content reads this host answered (200), per route,
 * so a two-desktop E2E can show a controller's remote chat read its file here (#4668).
 * Counts only; never paths or bytes. Read with `electronApp.evaluate`.
 */
export const MOBILE_RICH_READS_GLOBAL = '__clubhouseMobileRichReads';
function countRichRead(route: 'stat' | 'content' | 'link', query: URLSearchParams): void {
  if (app.isPackaged) return;
  const global = globalThis as Record<string, unknown>;
  const counts = (global[MOBILE_RICH_READS_GLOBAL] ??= { stat: 0, content: 0, media: 0, link: 0 }) as Record<string, number>;
  // `/content` reads a file by path, or a stored image by mediaRef: counted apart.
  counts[route === 'content' && query.has('mediaRef') ? 'media' : route]++;
}

export function receivedArtifactPreviewsEnabled(): boolean {
  const settings = annexSettings.getSettings();
  return isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG) && settings.enableServer && annexSettings.networkEnabled(settings) && settings.acceptHandoffs !== false;
}

export interface ChatContentRouteDeps {
  callerOf(ctx: AnnexRouteContext): AnnexCaller;
  /** Changes when the Annex server stops. */
  epoch(): string;
  /** The caller may still control this computer. */
  controls(principal: AnnexPrincipal): boolean;
  findAgent(agentId: string): Promise<{ project: Project; config: DurableAgentConfig } | null>;
  /** A quick agent running here has this ID. */
  isQuickAgent(agentId: string): boolean;
  parityRoutes: ReturnType<typeof createParityRoutes<AnnexRouteContext>>;
}

export function createChatContentRoutes(deps: ChatContentRouteDeps) {
  /** Rich content stays behind the desktop setting (on unless saved off or unreadable) and pinned mobile mTLS.
   * Recheck authorization after filesystem IO; revocation may race a preview read.
   * `/content` reads a file or stored image; `/link` resolves a chat link (#3208). */
  function mobileRichContentRoute(read: (query: URLSearchParams, agentId: string, enabled: () => boolean) => Promise<unknown>, route: 'stat' | 'content' | 'link') {
    return Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
      ctx.res.setHeader('Cache-Control', 'no-store');
      const principal = ctx.mobilePrincipal;
      if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
      const authorized = deps.callerOf(ctx).waiting;
      const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
        if (!authorized() || !isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)) throw new Error('content_authorization_revoked');
      });
      ctx.assertRecoveryCurrent = current;
      try {
        const agentId = decodeURIComponent(match[1]);
        const info = await deps.findAgent(agentId);
        if ((!info || isDisposedAgent(info.config)) && !deps.isQuickAgent(agentId)) {
          sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
        }
        const query = new URL(ctx.url, 'http://localhost').searchParams;
        const result = await read(query, agentId, () => isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG));
        if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
        ctx.res.setHeader('Cache-Control', 'no-store');
        sendPrivateJson(ctx.res, 200, result, current);
        countRichRead(route, query);
      } catch (err) {
        // telemetry-exempt: paths, bytes and credentials must never enter telemetry.
        if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
        if (!isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)) { sendJson(ctx.res, 404, { error: 'content_unavailable' }); return; }
        if (err instanceof ZipPreviewError) { sendPrivateJson(ctx.res, 422, { error: 'zip_preview_unavailable', reason: err.reason }, current); return; }
        if (err instanceof ZipPreviewBusyError) { sendPrivateJson(ctx.res, 429, { error: 'preview_busy' }, current); return; }
        if (err instanceof ChatFileAccessError) { sendPrivateJson(ctx.res, 404, { error: 'content_unavailable', ...(err.code !== 'not_allowed' && { code: err.code }) }, current); return; }
        if (err instanceof MobileLinkQueryError) { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
        sendJson(ctx.res, 404, { error: 'content_unavailable' });
      }
    }, { privateRead: true as const });
  }
  /**
   * A headless run's transcript for a pinned controller (#4668), from the run
   * records the host's own run views read. Admits a run the host knows: a
   * durable agent, a tracked quick agent, or a quick run it recorded. Rechecks
   * authorization after the read.
   */
  const handleRunTranscriptRoute = Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const authorized = deps.callerOf(ctx).waiting;
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('transcript_authorization_revoked'); });
    ctx.assertRecoveryCurrent = current;
    try {
      let agentId: string;
      try { agentId = decodeURIComponent(match[1]); } catch { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; /* telemetry-exempt: a malformed id is answered. */ }
      if (!isRunTranscriptAgentId(agentId)) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
      const durable = await deps.findAgent(agentId);
      if ((!durable || isDisposedAgent(durable.config)) && !deps.isQuickAgent(agentId) && !knownQuickAgents().has(agentId)) {
        sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
      }
      const body = await readRunTranscriptBody(new URL(ctx.url, 'http://localhost').searchParams, agentId);
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      sendPrivateJson(ctx.res, 200, JSON.parse(body), current);
    } catch (err) {
      // telemetry-exempt: transcript content and paths must never enter telemetry.
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (err instanceof RunTranscriptQueryError) { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
      if (err instanceof RunTranscriptTooLargeError) { sendJson(ctx.res, 413, { error: 'transcript_too_large' }); return; }
      if (err instanceof RunTranscriptRefusedError) { sendJson(ctx.res, 404, { error: 'run_record_unavailable' }); return; }
      appLog('core:annex', 'warn', 'Mobile run transcript read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: 'transcript_read_failed' });
    }
  }, { privateRead: true as const });

  const handleMobileStatRoute = mobileRichContentRoute(readMobileChatStat, 'stat');
  const handleMobileContentRoute = mobileRichContentRoute(readMobileChatContent, 'content');
  const handleMobileLinkRoute = mobileRichContentRoute(readMobileChatLink, 'link');

  let annexChatParityHost: ReturnType<typeof createDefaultAnnexChatParityHost> | null = null;
  function getAnnexChatParity() {
    return (annexChatParityHost ??= createDefaultAnnexChatParityHost({
      findAgent: async (agentId) => {
        const info = await deps.findAgent(agentId);
        if (!info || isDisposedAgent(info.config)) return null;
        return { projectPath: info.project.path };
      },
      isTrackedQuickAgent: (agentId) => deps.isQuickAgent(agentId),
    }));
  }

  /**
   * Paired-controller chat parity writes (#4668): pinned mTLS, `controlsThisMachine`,
   * `withSettingsSurface`, strict query/body/UTF-8 size caps, and authorization
   * rechecked at commit (returning `409 committed` if revoked after commit).
   */
  const chatParityWriteRoute = deps.parityRoutes.writes<ChatParityReply>({ name: 'chat parity write', noQuery: true, maxBytes: ANNEX_CHAT_PARITY_LIMITS.retryHandshakeMaxBodyBytes, tooLarge: 'body_too_large', body: 'raw', afterCommit: 'authorization_revoked' });

  const handleMobileImportLocalImageRoute = chatParityWriteRoute(
    (_ctx, match, body, authorized) => getAnnexChatParity().importLocalImage(match[1], body as Buffer, authorized),
    'import_local_image_failed',
    ANNEX_CHAT_PARITY_LIMITS.importLocalImageMaxBodyBytes,
  );
  const handleMobileRetryHandshakeRoute = chatParityWriteRoute(
    (_ctx, match, body, authorized) => getAnnexChatParity().retryHandshake(match[1], body as Buffer, authorized),
    'retry_handshake_failed',
  );

  /** Paired phone reads only. No preparation/download, destination, Save, decline or actor input. */
  const mobileArtifactPreviewRoute = (content: boolean) => Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const authorized = deps.callerOf(ctx).waiting;
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => {
      if (!authorized() || !receivedArtifactPreviewsEnabled()) throw new Error('artifact_preview_authorization_revoked');
    });
    ctx.assertRecoveryCurrent = current;
    let contentCurrent = current;
    try {
      current(); const query = new URL(ctx.url, 'http://localhost').searchParams;
      if ([...query.keys()].length) { sendPrivateJson(ctx.res, 400, { error: 'invalid_query' }, current); return; }
      let id: string | undefined;
      if (content) {
        try { id = decodeURIComponent(match[1]); } catch { /* telemetry-exempt: caller strings never enter errors. */ }
        if (!isArtifactId(id)) { sendPrivateJson(ctx.res, 400, { error: 'invalid_query' }, current); return; }
      }
      const { artifactHost } = await loadHandoffArtifactHost();
      current();
      const host = artifactHost();
      if (content) {
        contentCurrent = combinePrivateReadAssertions(current, host.previewPublicationCurrent(id!, current, false));
        ctx.assertRecoveryCurrent = contentCurrent; contentCurrent();
        const publication = host.previewPublicationCurrent(id!, contentCurrent);
        const { data, ...metadata } = await host.readPreview(id!, contentCurrent, 'phone'); contentCurrent();
        const result = data && data.byteLength > RECEIVED_ARTIFACT_PREVIEW_LIMITS.binaryBytes ? { ...metadata, tooLarge: true }
          : { ...metadata, ...(data && { base64: Buffer.from(data).toString('base64') }) };
        ctx.assertRecoveryCurrent = combinePrivateReadAssertions(contentCurrent, publication);
        sendPrivateJson(ctx.res, 200, result, ctx.assertRecoveryCurrent);
      } else {
        const view = await host.listPreviews(current); current();
        ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, host.inboxPublicationCurrent(view, current));
        sendPrivateJson(ctx.res, 200, view, ctx.assertRecoveryCurrent);
      }
    } catch (error) {
      // telemetry-exempt: no offer name, path, bytes or native error enters diagnostics or refusal bodies.
      ctx.assertRecoveryCurrent = contentCurrent;
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (!receivedArtifactPreviewsEnabled()) { sendJson(ctx.res, 404, { error: 'artifact_unavailable' }); return; }
      if (error instanceof ZipPreviewError) { sendPrivateJson(ctx.res, 422, { error: 'zip_preview_unavailable', reason: error.reason }, contentCurrent); return; }
      if (error instanceof ZipPreviewBusyError) { sendPrivateJson(ctx.res, 429, { error: 'preview_busy' }, contentCurrent); return; }
      if (error instanceof ArtifactPreviewNotReadyError) { sendPrivateJson(ctx.res, 409, { error: 'artifact_not_ready' }, contentCurrent); return; }
      const failure = artifactFailure(error);
      sendPrivateJson(ctx.res, failure.code === 'refused' ? 404 : 503, { error: failure.code === 'refused' ? 'artifact_unavailable' : 'content_unavailable' }, contentCurrent);
    }
  }, { privateRead: true as const });
  const handleMobileArtifactInboxRoute = mobileArtifactPreviewRoute(false);
  const handleMobileArtifactContentRoute = mobileArtifactPreviewRoute(true);

  /** A sent-file reference is host/agent/session scoped, never an agent-relative basename. */
  async function handleSentFileRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const caller = deps.callerOf(ctx), authorized = () => caller.waiting() && isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG);
    if (!authorized()) { sendJson(ctx.res, 403, { version: 1, status: 'refused' }); return; }
    try {
      const agentId = decodeURIComponent(match[1]), ref = decodeURIComponent(match[2]);
      const query = new URL(ctx.url, 'http://localhost').searchParams;
      if ([...query.keys()].some(key => key !== 'sessionId' && key !== 'preview') || query.getAll('sessionId').length !== 1
        || query.getAll('preview').length > 1 || query.has('preview') && query.get('preview') !== '1') {
        sendJson(ctx.res, 400, { version: 1, error: 'invalid_query' }); return;
      }
      const agent = await deps.findAgent(agentId);
      if (!authorized()) { sendJson(ctx.res, 403, { version: 1, status: 'refused' }); return; }
      if ((!agent || isDisposedAgent(agent.config)) && !deps.isQuickAgent(agentId)) { sendJson(ctx.res, 404, { version: 1, status: 'missing' }); return; }
      const result = await readSentFile(agentId, ref, query.get('sessionId')!, query.has('preview'), authorized);
      if (!authorized()) { sendJson(ctx.res, 403, { version: 1, status: 'refused' }); return; }
      const statuses = { available: 200, missing: 404, expired: 410, changed: 409, unsupported: 415, too_large: 413, unreadable: 503, refused: 403, busy: 429 };
      sendJson(ctx.res, statuses[result.status], result);
    } catch {
      // telemetry-exempt: source paths, bytes and credentials never enter logs or telemetry.
      sendJson(ctx.res, authorized() ? 503 : 403, { version: 1, status: authorized() ? 'unreadable' : 'refused' });
    }
  }

  /**
   * The whole of one chat event, from the transcript (#2731), for an event a phone
   * was sent only a preview of. Pinned mTLS like `/content`, rechecked after the read.
   * Fetching a permission request records that this device has all of it, so it can approve it.
   */
  async function handleMobileFullEventRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    const principal = ctx.mobilePrincipal;
    if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
    const epoch = deps.epoch();
    const authorized = () => deps.epoch() === epoch && deps.controls(ctx.principal);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    try {
      let agentId: string;
      try { agentId = decodeURIComponent(match[1]); } catch { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; /* telemetry-exempt: a malformed id is answered. */ }
      const seq = /^\d+$/.test(match[2]) ? Number(match[2]) : NaN;
      const sessionId = new URL(ctx.url, 'http://localhost').searchParams.get('sessionId');
      if (!Number.isSafeInteger(seq) || seq < 1 || !sessionId || sessionId.length > 256) {
        sendJson(ctx.res, 400, { error: 'invalid_query' }); return;
      }
      const info = await deps.findAgent(agentId);
      if ((!info || isDisposedAgent(info.config)) && !deps.isQuickAgent(agentId)) {
        sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
      }
      const runtime = getAgentRuntime(agentId);
      const live = runtime?.kind === 'chat' && runtime.isRunning() && runtime.getSessionId?.() === sessionId;
      // Only the blocks that can hold this seq (#4449), the same first match findFullEvent takes.
      const found = live && runtime.readTranscriptEvent ? await runtime.readTranscriptEvent(sessionId, seq)
        : live ? findFullEvent((await runtime.readTranscript()).events ?? [], sessionId, seq) : await readChatTranscriptEvent(agentId, { sessionId, eventSessionId: sessionId, seq });
      // An event the Dispatcher's group chat doesn't show isn't there for a phone either (#3043).
      const event = found ? phoneChatEvent(found) : undefined;
      if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
      if (!event || event.agentId !== agentId) { sendJson(ctx.res, 404, { error: 'event_not_found' }); return; }
      const body = JSON.stringify({ version: 1, agentId, sessionId, seq, digest: fullEventDigest(event), event });
      const bytes = Buffer.byteLength(body);
      if (bytes > FULL_EVENT_MAX_BYTES) {
        sendJson(ctx.res, 413, { error: 'event_too_large', bytes, maximumBytes: FULL_EVENT_MAX_BYTES }); return;
      }
      if (event.type === 'permission_request') rememberReviewed(principal, epoch, event);
      sendEncodedJson(ctx.req, ctx.res, 200, body, { 'Cache-Control': 'no-store' });
    } catch (err) {
      // telemetry-exempt: transcript content never leaves in a log; the caller gets a bounded error.
      appLog('core:annex', 'warn', 'Mobile full event read failed', { meta: boundedErrorMeta(err) });
      sendJson(ctx.res, 500, { error: 'event_unavailable' });
    }
  }

  return {
    handleMobileArtifactContentRoute, handleMobileArtifactInboxRoute, handleMobileContentRoute, handleMobileFullEventRoute,
    handleMobileImportLocalImageRoute, handleMobileLinkRoute, handleMobileRetryHandshakeRoute, handleMobileStatRoute,
    handleRunTranscriptRoute, handleSentFileRoute,
  };
}
