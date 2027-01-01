/**
 * An agent's past sessions for a paired computer or phone: listing them, resuming one, and reading its transcript or
 * summary. `annex-server.ts` says who is asking, through `deps`; a route asks again after every wait.
 */
import type * as http from 'http';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { isSessionCapable } from '../orchestrators';
import * as agentConfig from './agent-config';
import { AgentSessionResumeError, listAgentResumeSessions, resumeSelectedAgentSession, validSelectedSessionId } from './agent-session-resume';
import { resolveOrchestrator } from './agent-system';
import type { AnnexPrincipal } from './annex-authorizer';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { reverseRequestLive } from './annex-reverse-io';
import { type AnnexRouteContext, isBodyTooLarge, queryOf } from './annex-route';
import { readCappedBody } from './mobile-attachments';
import { MobileControlError } from './mobile-control';
import { assertDispatcherCommand, dispatcherFolderProject } from './mobile-dispatcher';
import * as projectStore from './project-store';
import { normalizeSessionEvents, buildSessionSummary, paginateEvents, SUMMARY_TRANSCRIPT_MAX_BYTES } from './session-reader';

function sessionRequestFailure(ctx: AnnexRouteContext, error: unknown): void {
  if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: { code: 'too_large', message: 'The session request is too large.' } }); return; }
  if (error instanceof MobileControlError) { sendJson(ctx.res, error.statusCode, { error: { code: error.code, message: error.detail || error.message } }); return; }
  if (error instanceof AgentSessionResumeError) { sendJson(ctx.res, error.status, { error: { code: error.code, message: error.message } }); return; }
  if (error instanceof SyntaxError || error instanceof URIError) { sendJson(ctx.res, 400, { error: { code: 'invalid_session', message: 'Invalid session request.' } }); return; }
  sendJson(ctx.res, 409, { error: { code: 'session_request_failed', message: 'The session request failed. Check the agent before trying again.' } });
}

export interface SessionRouteDeps {
  /** The caller may still control this computer. */
  controls(principal: AnnexPrincipal | undefined): boolean;
  findMobileAgent(agentId: string): Promise<{ project: Project; config: DurableAgentConfig } | null>;
  findProjectById(projectId: string): Promise<Project | undefined>;
  /** Refuses the Dispatcher's own helpers and their sessions, or any when it can't tell; true when it answered. */
  refusedAsDispatcherHelper(res: http.ServerResponse, agentId: string, options: { sessionId: string }, ctx: AnnexRouteContext): Promise<boolean>;
  /** Refuses a caller that lost its access meanwhile; true when it answered. */
  refuseIfAccessEnded(ctx: AnnexRouteContext): boolean;
  broadcastAgentChange(projectId: string, agentId: string): void;
}

export function createSessionRoutes({
  controls, findMobileAgent, findProjectById, refusedAsDispatcherHelper, refuseIfAccessEnded, broadcastAgentChange,
}: SessionRouteDeps) {
  function sessionRequestAuthority(ctx: AnnexRouteContext, startAgentId?: string): () => void {
    const version = projectStore.projectRegistryMutationState();
    return () => {
      if (!controls(ctx.principal) || ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new AgentSessionResumeError('authorization_revoked', 'Control access changed. Reconnect before trying again.', 403);
      if (startAgentId) assertDispatcherCommand('agent.start', startAgentId);
      const now = projectStore.projectRegistryMutationState();
      if (now.pending || now.generation !== version.generation) throw new AgentSessionResumeError('stale_state', 'The project changed. Refresh before trying again.');
    };
  }

  async function handleSessionListRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    if (ctx.requireMtls()) return;
    ctx.res.setHeader('Cache-Control', 'no-store');
    try {
      const agentId = decodeURIComponent(match[1]);
      const query = queryOf(ctx);
      const projectId = query.get('projectId');
      if (!projectId) throw new AgentSessionResumeError('projectId_required', 'A project is required.', 400);
      const current = sessionRequestAuthority(ctx);
      current();
      const target = await findMobileAgent(agentId);
      current();
      if (!target || target.project.id !== projectId) throw new AgentSessionResumeError('agent_not_found', 'This agent is not available in the selected project.', 404);
      const rows = await listAgentResumeSessions(target.project, agentId, current, query.get('orchestrator') || undefined);
      current();
      sendJson(ctx.res, 200, rows);
    } catch (error) { /* telemetry-exempt: sessionRequestFailure answers with a closed error code. */ sessionRequestFailure(ctx, error); }
  }

  async function handleSessionResumeRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    ctx.res.setHeader('Cache-Control', 'no-store');
    try {
      const agentId = decodeURIComponent(match[1]);
      const sessionId = decodeURIComponent(match[2]);
      if (!agentId || agentId.length > 240 || !validSelectedSessionId(sessionId)) throw new AgentSessionResumeError('invalid_session', 'Choose a session from this agent’s history.', 400);
      const raw: unknown = JSON.parse((await readCappedBody(ctx.req, 128 * 1024)).toString('utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => key !== 'message')
        || 'message' in raw && raw.message !== undefined && typeof raw.message !== 'string') throw new AgentSessionResumeError('invalid_message', 'The session request accepts only an optional task message.', 400);
      const current = sessionRequestAuthority(ctx, agentId);
      current();
      const target = await findMobileAgent(agentId);
      current();
      if (!target) throw new AgentSessionResumeError('agent_not_found', 'This durable agent is no longer available.', 404);
      const result = await resumeSelectedAgentSession(target.project, agentId, sessionId, (raw as { message?: string }).message, current);
      current();
      broadcastAgentChange(target.project.id, agentId);
      sendJson(ctx.res, 200, result);
    } catch (error) { /* telemetry-exempt: sessionRequestFailure answers with a closed error code. */ sessionRequestFailure(ctx, error); }
  }

  /** A route that reads one of an agent's sessions: null when its CLI keeps none, or there is nothing to read. */
  function sessionReadRoute(
    fallback: string, limits: [] | [{ maxBytes: number }],
    answer: (ctx: AnnexRouteContext, events: ReturnType<typeof normalizeSessionEvents>, query: URLSearchParams, providerId: string) => void,
  ) {
    return async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
      const agentId = decodeURIComponent(match[1]);
      const sessionId = decodeURIComponent(match[2]);
      if (await refusedAsDispatcherHelper(ctx.res, agentId, { sessionId }, ctx)) return;
      if (refuseIfAccessEnded(ctx)) return;
      const query = queryOf(ctx);
      const projectId = query.get('projectId');
      if (!projectId) { sendJson(ctx.res, 400, { error: 'projectId_required' }); return; }
      let project: Project | undefined;
      try {
        project = dispatcherFolderProject(projectId) ?? await findProjectById(projectId);
        if (refuseIfAccessEnded(ctx)) return;
        if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
        const config = await agentConfig.getDurableConfig(project.path, agentId);
        if (refuseIfAccessEnded(ctx)) return;
        const provider = await resolveOrchestrator(project.path, query.get('orchestrator') || config?.orchestrator);
        if (refuseIfAccessEnded(ctx)) return;
        if (!isSessionCapable(provider)) { sendJson(ctx.res, 200, null); return; }
        const rawEvents = await provider.readSessionTranscript(sessionId, config?.worktreePath || project.path, ...limits);
        if (refuseIfAccessEnded(ctx)) return;
        if (!rawEvents) { sendJson(ctx.res, 200, null); return; }
        answer(ctx, normalizeSessionEvents(rawEvents), query, provider.id);
      } catch (err) {
        if (refuseIfAccessEnded(ctx)) return;
        if (!project) throw err;
        sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : fallback });
      }
    };
  }

  const handleSessionTranscriptRoute = sessionReadRoute('read_transcript_failed', [], (ctx, events, query) => {
    const [offset, limit] = [query.get('offset') || '0', query.get('limit') || '100'].map((value) => parseInt(value, 10));
    sendJson(ctx.res, 200, paginateEvents(events, offset, limit), ctx.req);
  });

  const handleSessionSummaryRoute = sessionReadRoute('get_summary_failed', [{ maxBytes: SUMMARY_TRANSCRIPT_MAX_BYTES }], (ctx, events, _query, providerId) => {
    sendJson(ctx.res, 200, buildSessionSummary(events, providerId));
  });

  return { handleSessionListRoute, handleSessionResumeRoute, handleSessionTranscriptRoute, handleSessionSummaryRoute };
}
