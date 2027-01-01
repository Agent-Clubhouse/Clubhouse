/**
 * Git for a project here, asked for by a paired computer: the reads by name, the list of worktrees, and the
 * operations that change something, with the receipts that say later what became of them. `annex-server.ts` says
 * who is asking, through `deps`; a route asks again after every wait and right before each effect.
 */
import { shell } from 'electron';
import type * as http from 'http';
import { OPERATION_RECEIPT_FIELD, OPERATION_REFUSAL_HEADER } from '../../shared/operation-receipt';
import type { OperationReply } from '../../shared/operation-receipt';
import type { AnnexPeer, Project } from '../../shared/types';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { isRefusal, type AnnexAuthResult, type AnnexPrincipal } from './annex-authorizer';
import { gitEffectFence } from './annex-git-fence';
import { readWorktrees, type GitReadReply } from './annex-git-read';
import { answerGitRead, formatGitFailure, readGitByName, type GitReadName } from './annex-git-routes';
import { resolveGitTarget, GitTargetError, type GitTargetSelection, type WorktreeConfinementDeps } from './annex-git-target';
import { sendJson } from './annex-http';
import type { HumanPairingLifetimes } from './annex-human-pairing';
import * as annexPeers from './annex-peers';
import { type AnnexRouteContext, boundedErrorMeta, privateRequestRefused, queryOf } from './annex-route';
import * as gitService from './git-service';
import { appLog } from './log-service';
import { isDispatcherProjectId } from './mobile-dispatcher';
import { operationIntentHash, type OperationReceipts } from './operation-receipts';
import * as projectStore from './project-store';
import { withSettingsSurface } from './settings-audit';

type CapturedPairing = ReturnType<HumanPairingLifetimes['capture']>;

/** The Dispatcher's folder is no git repo: git routes for `__dispatcher__` say so instead of project_not_found. */
function refuseDispatcherGit(ctx: AnnexRouteContext, projectId: string): boolean {
  if (!isDispatcherProjectId(projectId)) return false;
  sendJson(ctx.res, 409, { error: 'not_git_repo' });
  return true;
}

function refuseIfGitAuthChanged(
  ctx: AnnexRouteContext,
  pairing: CapturedPairing | null,
  send: (status: number, body: unknown) => void = (status, body) => sendJson(ctx.res, status, body),
): boolean {
  const authorization = ctx.reauthorize();
  if (isRefusal(authorization)) {
    send(authorization.status, { error: authorization.error });
    return true;
  }
  if (pairing && !pairing.current()) {
    send(403, { error: 'authorization_revoked' });
    return true;
  }
  return false;
}

/** Everyone whose folder a controller can select in a project: its saved agents, and running ones without a record. */
async function gitTargetAgents(projectPath: string): Promise<Array<{ id: string; worktreePath?: string | null }>> {
  const durable = await agentConfig.listDurable(projectPath);
  const running = [...agentRegistry.getAllRegistrations()].filter(([, r]) => r.projectPath === projectPath).map(([id, r]) => ({ id, worktreePath: r.cwd }));
  return [...durable, ...running.filter((r) => !durable.some((d) => d.id === r.id))];
}

async function selectedGitCwd(
  ctx: AnnexRouteContext,
  project: { path: string },
  pairing: CapturedPairing | null,
  body?: GitTargetSelection,
  refuse?: (status: number, body: unknown) => void,
  worktreeDeps?: WorktreeConfinementDeps,
): Promise<string | null> {
  const qs = queryOf(ctx);
  const selection: GitTargetSelection = body ?? {
    agentId: qs.get('agentId') ?? undefined,
    expectedWorktreePath: qs.get('expectedWorktreePath') ?? undefined,
    worktreeId: qs.get('worktreeId') ?? undefined,
  };
  const send = refuse ?? ((status: number, replyBody: unknown) => sendJson(ctx.res, status, replyBody));
  try {
    const cwd = await resolveGitTarget(project.path, selection, () => gitTargetAgents(project.path), () => gitService.listWorktrees(project.path), worktreeDeps);
    if (refuseIfGitAuthChanged(ctx, pairing, send)) return null;
    return cwd;
  } catch (err) {
    // telemetry-exempt: refused to the caller, and the unexpected failure is logged as a warning below.
    if (refuseIfGitAuthChanged(ctx, pairing, send)) return null;
    if (err instanceof GitTargetError) {
      send(err.status, { error: err.message });
      return null;
    }
    appLog('core:annex', 'warn', 'Remote git target resolution failed', { meta: { fallback: 'git_target_failed', ...boundedErrorMeta(err) } });
    const failure = formatGitFailure(err, 'git_target_failed');
    send(failure.status, failure.body);
    return null;
  }
}

const logGitReadFailure = (err: unknown, fallback: string): void => (
  appLog('core:annex', 'warn', 'Remote git read failed', { meta: { fallback, ...boundedErrorMeta(err) } })
);

/** A read, or its failure, answers only a peer that is still allowed: Git's message is no more public than its output. */
function sendGitRead(ctx: AnnexRouteContext, reply: GitReadReply, pairing: CapturedPairing | null): void {
  if (refuseIfGitAuthChanged(ctx, pairing)) return;
  sendJson(ctx.res, reply.status, reply.body);
}

const GIT_LIST_WORKTREES_QUERY_KEYS = new Set(['agentId', 'expectedWorktreePath', 'worktreeId']);

/** Captured before discovery/body I/O; session-only pairings use the same effective authorizer. */
export function operationOwner(ctx: AnnexRouteContext): string | undefined {
  const auth = ctx.reauthorize();
  return isRefusal(auth) ? undefined : JSON.stringify([ctx.principal.fingerprint, ctx.principal.pin, annexPeers.trustOf(auth.peer), auth.peer.kind]);
}

export function sendOperationRefusal(ctx: AnnexRouteContext, body: Record<string, unknown>, owner: string | undefined, status: number, result: unknown): void {
  const claim = body[OPERATION_RECEIPT_FIELD] as { version?: unknown; epoch?: unknown; intentId?: unknown } | undefined;
  if (claim?.version === 1 && typeof claim.epoch === 'string' && typeof claim.intentId === 'string'
    && claim.epoch.length <= 64 && claim.intentId.length <= 64 && owner && operationOwner(ctx) === owner) {
    ctx.res.setHeader(OPERATION_REFUSAL_HEADER, JSON.stringify({ version: 1, epoch: claim.epoch, intentId: claim.intentId,
      intentHash: operationIntentHash(ctx.url.split('?')[0], body), notDispatched: true }));
  }
  sendJson(ctx.res, status, result);
}

export interface GitOperationRouteDeps {
  receipts: OperationReceipts;
  capturePairing(fingerprint: string): CapturedPairing;
  /** Whether the Annex server is still the one running now, with nothing stopped or started since. */
  captureServerRun(): () => boolean;
  reauthorize(principal: AnnexPrincipal): AnnexAuthResult;
  /** For a request over the control connection: its link is still up. */
  requestLive(req: http.IncomingMessage): boolean;
  findProject(projectId: string): Promise<Project | undefined>;
  findPeer(fingerprint: string): AnnexPeer | undefined;
  surfaceOf(peer: AnnexPeer): Parameters<typeof withSettingsSurface>[0];
  /** Reads the body, and hands it on only if the caller is still allowed. */
  readJsonBody(ctx: AnnexRouteContext, handler: (body: Record<string, unknown>) => Promise<void>): void;
}

export function createGitOperationRoutes(deps: GitOperationRouteDeps) {
  function captureRoutePairing(ctx: AnnexRouteContext): CapturedPairing | null {
    return ctx.principal ? deps.capturePairing(ctx.principal.fingerprint) : null;
  }

  /** The project and folder a git read is about, or null once a refusal has been sent. */
  async function gitReadTarget(ctx: AnnexRouteContext, projectIdRaw: string, pairing: CapturedPairing | null): Promise<{ project: Project; cwd: string } | null> {
    const projectId = decodeURIComponent(projectIdRaw);
    if (refuseDispatcherGit(ctx, projectId)) return null;
    const project = await deps.findProject(projectId);
    if (refuseIfGitAuthChanged(ctx, pairing)) return null;
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return null; }
    const cwd = await selectedGitCwd(ctx, project, pairing);
    return cwd ? { project, cwd } : null;
  }

  async function handleGitReadRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    const pairing = captureRoutePairing(ctx);
    const target = await gitReadTarget(ctx, match[1], pairing);
    if (!target) return;
    const query = queryOf(ctx);
    sendGitRead(ctx, await readGitByName(match[2] as GitReadName, { cwd: target.cwd, projectPath: target.project.path, query }, logGitReadFailure), pairing);
  }

  /**
   * List a registered host project's confined git worktrees for the remote selector (#4669).
   * Requires mTLS + `controlsThisMachine`, captures pairing before the first await,
   * enforces strict query keys, and redacts home paths & error details.
   */
  async function handleGitListWorktreesRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const pairing = captureRoutePairing(ctx);
    const peer = ctx.principal ? deps.findPeer(ctx.principal.fingerprint) : undefined;
    if (!peer || !annexPeers.controlsThisMachine(peer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const query = queryOf(ctx);
    if ([...query.keys()].some((key) => !GIT_LIST_WORKTREES_QUERY_KEYS.has(key))) {
      sendJson(ctx.res, 400, { error: 'invalid_query' });
      return;
    }
    await withSettingsSurface(deps.surfaceOf(peer), ctx.principal.fingerprint, async () => {
      const target = await gitReadTarget(ctx, match[1], pairing);
      if (!target) return;
      const { path: projectPath } = target.project;
      sendGitRead(ctx, await answerGitRead('git_read_failed', async () => readWorktrees(projectPath, await agentConfig.listDurable(projectPath)), logGitReadFailure), pairing);
    });
  }

  async function handleOperationCapabilitiesRoute(ctx: AnnexRouteContext): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    sendJson(ctx.res, 200, deps.receipts.capabilities());
  }

  async function handleOperationReceiptRoute(ctx: AnnexRouteContext): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const query = new URL(ctx.url, 'https://localhost').searchParams;
    if (['epoch', 'intentId', 'intentHash'].some(key => query.getAll(key).length !== 1)) {
      sendJson(ctx.res, 400, { error: 'invalid_operation_receipt' }); return;
    }
    // Retained authorization scope survives successful deletion. No agent lookup or action occurs here.
    const reply = deps.receipts.lookup(operationOwner(ctx), query.get('epoch'), query.get('intentId'), query.get('intentHash'));
    sendJson(ctx.res, reply.status, reply.body);
  }

  /** Receipt work outlives a healthy 202, while cancellation, revocation and its own deadline still fence effects. */
  function operationLifetime(ctx: AnnexRouteContext, owner: string | undefined) {
    const principal = { ...ctx.principal }, sameServerRun = deps.captureServerRun(), epoch = deps.receipts.epoch;
    const expiresAt = Date.now() + 5 * 60_000;
    let cancelled = false, handedOff = false, pendingResponse = false, settled = false, projectRegistrationCurrent = true;
    const sameOwner = () => {
      const auth = deps.reauthorize(principal);
      return !!owner && !isRefusal(auth)
        && JSON.stringify([principal.fingerprint, principal.pin, annexPeers.trustOf(auth.peer), auth.peer.kind]) === owner;
    };
    const onAbort = () => { cancelled = true; };
    const onClose = () => { if (!ctx.res.writableFinished) cancelled = true; };
    const onFinish = () => { if (pendingResponse && ctx.res.writableFinished) handedOff = true; };
    const offProjects = projectStore.onProjectsChanged(() => { projectRegistrationCurrent = false; });
    ctx.req.once('aborted', onAbort);
    ctx.res.on('close', onClose);
    ctx.res.on('finish', onFinish);
    return {
      get settled() { return settled; },
      sameOwner,
      current: () => !settled && !cancelled && Date.now() < expiresAt && projectRegistrationCurrent
        && sameServerRun() && deps.receipts.epoch === epoch && sameOwner()
        && (handedOff
          // Direct HTTP normally closes after its response. Reverse still owns its original live link.
          ? principal.via !== 'reverse' || deps.requestLive(ctx.req)
          : !ctx.res.destroyed && deps.requestLive(ctx.req) && !isRefusal(ctx.reauthorize())),
      prepareHandoff: () => { pendingResponse = true; },
      settle: () => {
        settled = true;
        offProjects();
        ctx.req.removeListener('aborted', onAbort);
        ctx.res.removeListener('close', onClose);
        ctx.res.removeListener('finish', onFinish);
      },
    };
  }

  async function replyToOperation(ctx: AnnexRouteContext, body: Record<string, unknown>, owner: string | undefined,
    run: (current?: () => boolean) => Promise<OperationReply>, onSettled?: () => void): Promise<void> {
    const claimed = body[OPERATION_RECEIPT_FIELD] !== undefined;
    const lifetime = claimed ? operationLifetime(ctx, owner) : undefined;
    const current = () => lifetime ? lifetime.current() : !!owner && operationOwner(ctx) === owner && deps.requestLive(ctx.req);
    let started = false;
    const guarded = async () => {
      started = true;
      try { return current() ? await run(lifetime?.current) : { status: 403, body: { error: 'authorization_revoked' }, notDispatched: true }; }
      finally { lifetime?.settle(); onSettled?.(); }
    };
    const reply: OperationReply = !claimed ? await guarded()
      : owner ? await deps.receipts.execute(owner, body[OPERATION_RECEIPT_FIELD], operationIntentHash(ctx.url.split('?')[0], body), guarded, work => ctx.trackOperation?.(work))
        : { status: 403, body: { error: 'authorization_revoked' } };
    if (!started) { lifetime?.settle(); onSettled?.(); }
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    if (claimed && !lifetime?.sameOwner()) {
      const committed = reply.status === 409 && !!(reply.body && typeof reply.body === 'object' && (reply.body as { committed?: unknown }).committed === true);
      if (committed) { sendJson(ctx.res, 409, reply.body); return; }
      sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return;
    }
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (reply.notDispatched) { sendOperationRefusal(ctx, body, owner, reply.status, reply.body); return; }
    if (reply.status === 202 && started && !lifetime?.settled) lifetime?.prepareHandoff();
    sendJson(ctx.res, reply.status, reply.body);
  }

  async function handleGitOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    if (ctx.requireMtls()) return;
    const pairing = deps.capturePairing(ctx.principal.fingerprint);
    const owner = operationOwner(ctx);
    const principal = { ...ctx.principal }, sameServerRun = deps.captureServerRun();
    const initialPeer = deps.findPeer(principal.fingerprint);
    if (!initialPeer || !annexPeers.controlsThisMachine(initialPeer)) {
      sendJson(ctx.res, 403, { error: 'peer_role_not_allowed' });
      return;
    }
    const trust = () => { const peer = deps.findPeer(principal.fingerprint); return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]); };
    const originalTrust = trust();
    const originalConfigGeneration = agentConfig.agentConfigGeneration();
    let registrationsCurrent = true;
    let receiptActive = false;
    let receiptCurrent: (() => boolean) | undefined;
    const authority = () => !!originalTrust && pairing.current() && registrationsCurrent && sameServerRun() && (receiptCurrent ? receiptCurrent() : deps.requestLive(ctx.req)
      && !ctx.res.destroyed && !isRefusal(ctx.reauthorize())) && trust() === originalTrust;
    const projectId = decodeURIComponent(match[1]);
    if (refuseDispatcherGit(ctx, projectId)) return;
    const operation = match[2];
    const project = await deps.findProject(projectId);
    if (refuseIfGitAuthChanged(ctx, pairing)) return;
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const offProjects = projectStore.onProjectsChanged(() => { registrationsCurrent = false; });
    const releaseOnResponse = () => { if (!receiptActive) offProjects(); };
    ctx.res.once('close', releaseOnResponse);
    ctx.res.once('finish', releaseOnResponse);
    const writeWorktreeDeps: WorktreeConfinementDeps = { carryPrefix: true, requireExistingPrefix: true };
    deps.readJsonBody(ctx, async (body) => {
      receiptActive = body[OPERATION_RECEIPT_FIELD] !== undefined;
      const cwd = await selectedGitCwd(ctx, project, pairing, body, (status, result) => sendOperationRefusal(ctx, body, owner, status, result), writeWorktreeDeps);
      if (!cwd) { offProjects(); return; }
      await withSettingsSurface(deps.surfaceOf(initialPeer), principal.fingerprint, () =>
        replyToOperation(ctx, body, owner, async (current) => {
          receiptCurrent = current;
          try {
            const registration = typeof body.agentId === 'string' ? agentRegistry.get(body.agentId) : undefined;
            const selectionCurrent = () => authority() && agentConfig.agentConfigGeneration() === originalConfigGeneration
              && (typeof body.agentId !== 'string' || agentRegistry.get(body.agentId) === registration);
            const beforeEffect = gitEffectFence({ projectPath: project.path, cwd }, selectionCurrent, async () => {
              const currentProject = await deps.findProject(projectId);
              if (!currentProject || currentProject.path !== project.path) return null;
              const currentCwd = await resolveGitTarget(currentProject.path, body, () => gitTargetAgents(currentProject.path), () => gitService.listWorktrees(currentProject.path), writeWorktreeDeps);
              const finalProject = await deps.findProject(projectId);
              return finalProject?.path === project.path ? { projectPath: finalProject.path, cwd: currentCwd } : null;
            });
            await beforeEffect();
            let result;
            switch (operation) {
              case 'discard': result = await gitService.discardFile(cwd, body.path as string, body.isUntracked === true); break;
              case 'push-branch': result = await gitService.pushUpstream(cwd, beforeEffect); break;
              case 'open-pull-request': result = await gitService.openPullRequest(cwd, body.url as string, (url) => shell.openExternal(url), beforeEffect); break;
              case 'stage': result = await gitService.stage(cwd, body.path as string); break;
              case 'unstage': result = await gitService.unstage(cwd, body.path as string); break;
              case 'stage-all': result = await gitService.stageAll(cwd); break;
              case 'unstage-all': result = await gitService.unstageAll(cwd); break;
              case 'commit': result = await gitService.commit(cwd, body.message as string); break;
              case 'push': result = await gitService.push(cwd, beforeEffect); break;
              case 'pull': result = await gitService.pull(cwd, beforeEffect); break;
              case 'checkout': result = await gitService.checkout(cwd, body.branch as string); break;
              case 'stash': result = await gitService.stash(cwd); break;
              case 'stash-pop': result = await gitService.stashPop(cwd); break;
              default: return { status: 400, body: { error: 'unknown_operation' } };
            }
            if (!authority()) {
              return { status: 409, body: { error: 'authorization_revoked', committed: true } };
            }
            return { status: 200, body: result };
          } catch (err) {
            // telemetry-exempt: answered to the caller as a 500 with the error's own message.
            return { status: 500, body: { error: err instanceof Error ? err.message : 'git_operation_failed' } };
          }
        }, offProjects));
    });
  }

  return {
    handleGitListWorktreesRoute, handleGitOperationRoute, handleGitReadRoute, handleOperationCapabilitiesRoute,
    handleOperationReceiptRoute, replyToOperation,
  };
}
