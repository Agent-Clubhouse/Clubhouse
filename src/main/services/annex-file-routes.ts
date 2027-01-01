/** A project's files as another computer reads, changes and watches them, files dropped on a terminal, artifacts, and icon images. */
import { app } from 'electron';
import * as http from 'http';
import * as path from 'path';
import type { RemoteFileRequest } from '../../shared/annex-files';
import {
  isRemoteWatchUuid, parseRemoteWatchCredential, parseRemoteWatchIntent, REMOTE_FILE_WATCH_HEADER, REMOTE_FILE_WATCH_LIMITS,
} from '../../shared/remote-file-watch';
import { TERMINAL_FILE_DROP_LIMITS } from '../../shared/terminal-file-drop';
import { lazyService } from '../util/lazy-service';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { answerFailure, findProjectById, routeProject } from './annex-agent-lookup';
import * as annexControl from './annex-control';
import { onDevicePresenceChanged } from './annex-device-signal';
import { RemoteFileError } from './annex-file-identity';
import { fileWatchTarget } from './annex-file-watch-target';
import { sendJson } from './annex-http';
import { callerOf, readCallerOf } from './annex-peer-auth';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { reverseLinkLiveness, reverseRequestLive } from './annex-reverse-io';
import { type AnnexRouteContext, isBodyTooLarge, MAX_BODY_SIZE, privateRequestRefused, queryOf, refuseOversizedBody } from './annex-route';
import { findPairedPeer, privateStreamScopes, streamScopeOwner } from './annex-sockets';
import { AnnexStreamScopeError } from './annex-stream-scope';
import { createTerminalDropHost } from './annex-terminal-file-drops';
import { resolveShellCwd, shells, terminalReadableBy } from './annex-terminals';
import * as fileService from './file-service';
import { ICON_TEMPORARILY_UNAVAILABLE, readIconImage } from './icon-images';
import { appLog } from './log-service';
import { readCappedBody } from './mobile-attachments';
import { activeDispatcher } from './mobile-dispatcher';
import { assertAllowedPath } from './path-sandbox';
import * as projectStore from './project-store';
import * as ptyManager from './pty-manager';
import { captureReadOnlyAgentTargetWitness, captureReadOnlyProjectWitness } from './read-only-agent-target-witness';
import { RemoteFileWatchError, RemoteFileWatches } from './remote-file-watches';
import { TerminalDropError, type TerminalDropTarget } from './terminal-file-drop';

let terminalDropHost: ReturnType<typeof createTerminalDropHost> | undefined;
function getTerminalDropHost() {
  return terminalDropHost ??= createTerminalDropHost(path.join(app.getPath('userData'), 'terminal-file-drops'), process.platform === 'win32' ? 'cmd' : 'posix', annexControl.SEEN_TTL_MS);
}

/**
 * Reclaims what a crash left in the terminal file-drop storage: staging and retained files past their bounded
 * expiry. Called at app ready (#4107), so it runs even if Annex is never opened, and again on every Annex start.
 * A missing storage directory is a no-op; it never creates one. A failure is logged and never thrown.
 */
export function reclaimTerminalDropStorage(): void {
  void Promise.resolve().then(() => getTerminalDropHost().startExisting()).catch(() => { appLog('core:annex', 'warn', 'Terminal drop storage cleanup unavailable', { meta: { code: 'terminal_drop_cleanup_unavailable' } }); });
}

/**
 * An icon's bounded image, the same one a snapshot describes: a phone decodes all
 * of it. No such image is a 404, and the phone draws initials. One that can't be read
 * right now is a 503, and the phone keeps what it has. The ETag is the
 * current version, whichever was asked for: `?v=` only decides how long it can be
 * kept, so a stale request gets the new image and a short answer on caching.
 */
async function sendIconImage(req: http.IncomingMessage, res: http.ServerResponse, authorized: () => boolean, filePath: string | null | undefined, requested: string | null): Promise<void> {
  const image = filePath ? await readIconImage(filePath) : null;
  if (!authorized()) { sendJson(res, 403, { error: 'authorization_revoked' }); return; }
  if (image === ICON_TEMPORARILY_UNAVAILABLE) {
    res.setHeader('Retry-After', '30');
    sendJson(res, 503, { error: 'icon_unavailable' });
    return;
  }
  if (!image) {
    sendJson(res, 404, { error: 'icon_not_found' });
    return;
  }
  const etag = `"${image.version}"`;
  const cacheControl = requested === null ? 'private, max-age=3600'
    : requested === image.version ? 'private, max-age=31536000, immutable' : 'private, no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    res.end();
    return;
  }
  const buf = Buffer.from(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1), 'base64');
  res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': buf.length, ETag: etag, 'Cache-Control': cacheControl });
  res.end(buf);
}

async function handleIconRequest(req: http.IncomingMessage, res: http.ServerResponse, url: string, authorized: () => boolean): Promise<boolean> {
  const { pathname, searchParams } = new URL(url, 'http://icons');
  const requested = searchParams.get('v');

  // GET /api/v1/icons/agent/:agentId
  const agentIconMatch = pathname.match(/^\/api\/v1\/icons\/agent\/([^/]+)$/);
  if (agentIconMatch) {
    const agentId = decodeURIComponent(agentIconMatch[1]);
    // The Dispatcher is in no project (#2533); anyone else, find across all projects
    let iconFilename = activeDispatcher(agentId)?.config.icon;
    const projects = iconFilename ? [] : await projectStore.list();
    for (const proj of projects) {
      const durables = await agentConfig.listDurable(proj.path);
      const agent = durables.find((d) => d.id === agentId);
      if (agent?.icon) {
        iconFilename = agent.icon;
        break;
      }
    }
    await sendIconImage(req, res, authorized, iconFilename ? await agentConfig.agentIconFilePath(iconFilename) : null, requested);
    return true;
  }

  // GET /api/v1/icons/project/:projectId
  const projectIconMatch = pathname.match(/^\/api\/v1\/icons\/project\/([^/]+)$/);
  if (projectIconMatch) {
    const projectId = decodeURIComponent(projectIconMatch[1]);
    const projects = await projectStore.list();
    const project = projects.find((p) => p.id === projectId);
    await sendIconImage(req, res, authorized, project?.icon ? await projectStore.iconFilePath(project.icon) : null, requested);
    return true;
  }

  return false;
}

const loadFiles = lazyService(() => import(/* webpackChunkName: "annex-project-files" */ './annex-project-files')
  .catch(() => {
    // telemetry-exempt: the chunk's own filesystem error says nothing about the requested file.
    throw new RemoteFileError('file_operation_failed');
  }));

export async function handleProjectFileOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const caller = callerOf(ctx), authorized = caller.whileWaiting(() => new RemoteFileError('authorization_revoked'));
  const peer = findPairedPeer(ctx.principal.fingerprint), pairing = JSON.stringify([peer?.pairingId, peer?.tlsCertificateFingerprint, peer?.role]);
  const projectId = decodeURIComponent(match[1]);
  const project = await findProjectById(projectId);
  if (!project) { ctx.req.resume(); sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  let body: unknown;
  try { body = JSON.parse((await readCappedBody(ctx.req, MAX_BODY_SIZE)).toString('utf8')); }
  catch (error) { /* telemetry-exempt: a malformed or oversized body is answered to the caller */ if (isBodyTooLarge(error)) refuseOversizedBody(ctx.req, ctx.res); else sendJson(ctx.res, 400, { error: 'invalid_json' }); return; }
  if (ctx.requireMtls()) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) { sendJson(ctx.res, 400, { error: 'invalid_request' }); return; }
  const request = body as RemoteFileRequest;
  if (request.agentId !== undefined && typeof request.agentId !== 'string') { sendJson(ctx.res, 400, { error: 'invalid_target' }); return; }
  const root = await resolveShellCwd(project, request.agentId);
  if (!root || request.root !== undefined && request.root !== root) { sendJson(ctx.res, 409, { error: 'stale_target' }); return; }
  const current = Object.assign(async () => {
    authorized();
    const now = await findProjectById(projectId);
    if (!now || now.path !== project.path || await resolveShellCwd(now, request.agentId) !== root) throw new RemoteFileError('stale_target');
    // The lookups above can yield to disconnect/re-pair. This is the last synchronous fence before the service acts.
    authorized();
  }, { check: authorized });
  try {
    authorized();
    let files = loadFiles();
    if (files instanceof Promise) {
      files = await files;
      // Keep the original pairing and request, including across a shared cold load.
      authorized();
    }
    const owner = JSON.stringify([caller.principal.fingerprint, pairing, projectId, request.agentId ?? null, root, caller.pairingKey]);
    sendJson(ctx.res, 200, await files.projectFileOperation(root, request, current, owner));
  } catch (error) {
    // telemetry-exempt: answered to the caller as a typed file error code.
    const code = error instanceof RemoteFileError ? error.code : (error as NodeJS.ErrnoException).code;
    const safe = ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(code ?? '') ? code : error instanceof RemoteFileError ? code : 'file_operation_failed';
    sendJson(ctx.res, code === 'authorization_revoked' || code === 'path_denied' ? 403 : code === 'changed' || code === 'stale_target' ? 409 : code === 'ENOENT' ? 404 : 400, { error: safe });
  }
}

/** A path inside the project's folder. One that leads out of it is refused, and there is none. */
function pathInProject(ctx: AnnexRouteContext, project: { path: string }, relPath: string): string | undefined {
  const root = path.resolve(project.path), fullPath = path.resolve(root, relPath);
  if (fullPath === root || fullPath.startsWith(root + path.sep)) return fullPath;
  sendJson(ctx.res, 403, { error: 'path_traversal' });
  return undefined;
}

export async function handleProjectFilesTreeRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const project = await routeProject(ctx, decodeURIComponent(match[1]));
  if (!project) return;
  const query = queryOf(ctx);
  const depth = parseInt(query.get('depth') || '2', 10);
  const fullPath = pathInProject(ctx, project, query.get('path') || '.');
  if (!fullPath) return;
  await answerFailure(ctx, 'read_tree_failed', async () => {
    if (ctx.requireMtls()) return;
    await assertAllowedPath(fullPath);
    const tree = await fileService.readTree(fullPath, { depth: Math.min(20, Math.max(0, depth || 2)), includeHidden: query.get('includeHidden') === 'true' });
    if (ctx.requireMtls()) return;
    sendJson(ctx.res, 200, tree, ctx.req);
  });
}

export async function handleProjectFilesReadRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const project = await routeProject(ctx, decodeURIComponent(match[1]));
  if (!project) return;
  const relPath = queryOf(ctx).get('path');
  if (!relPath) { sendJson(ctx.res, 400, { error: 'path_required' }); return; }
  const fullPath = pathInProject(ctx, project, relPath);
  if (!fullPath) return;
  try {
    if (ctx.principal?.via === 'reverse' && (!reverseRequestLive(ctx.req) || ctx.requireMtls())) return;
    if (ctx.requireMtls()) return;
    await assertAllowedPath(fullPath);
    const content = await fileService.readFile(fullPath);
    if (ctx.requireMtls()) return;
    if (ctx.principal?.via === 'reverse' && (!reverseRequestLive(ctx.req) || ctx.requireMtls())) return;
    ctx.res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(content),
    });
    ctx.res.end(content);
  } catch (err) {
    // telemetry-exempt: answered to the caller as a 404 or a 500 with the error's message.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sendJson(ctx.res, 404, { error: 'file_not_found' });
    else sendJson(ctx.res, 500, { error: err instanceof Error ? err.message : 'read_failed' });
  }
}

export async function handleIconRoute(ctx: AnnexRouteContext): Promise<void> {
  if (!await handleIconRequest(ctx.req, ctx.res, ctx.req.url || '/', readCallerOf(ctx).waiting)) sendJson(ctx.res, 404, { error: 'icon_not_found' });
}

let fileWatchHost: RemoteFileWatches | undefined;
/** Annex stopped: its file watches end. */
export function stopFileWatches(): void {
  fileWatchHost?.dispose();
  fileWatchHost = undefined;
}
function getFileWatchHost(): RemoteFileWatches {
  return fileWatchHost ??= new RemoteFileWatches(listener => {
    const off = [onDevicePresenceChanged(listener), projectStore.onProjectsChanged(listener), agentConfig.onAgentConfigChanged(listener), agentRegistry.onAuthChange(listener)];
    return () => off.forEach(dispose => dispose());
  });
}
/** Private long polls share the original K stream witness. HTTP completion never renews that authority. */
export async function handleFileWatchRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  const caller = callerOf(ctx), { principal, pairingKey } = caller;
  const paired = caller.whileTrusted(() => new RemoteFileWatchError('watch_authorization_revoked')), requestCurrent = caller.whileWaiting(() => new RemoteFileWatchError(caller.trusted() ? 'watch_transport_retired' : 'watch_authorization_revoked'));
  const owner = JSON.stringify([principal.fingerprint, principal.pin, pairingKey, principal.via]);
  try {
    requestCurrent();
    if (ctx.method === 'POST') {
      const raw = JSON.parse((await readCappedBody(ctx.req, 16384)).toString('utf8'));
      requestCurrent();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !['version', 'target', 'glob', 'connection', 'window'].includes(k))
        || !isRemoteWatchUuid(raw.window)) throw new RemoteFileWatchError('watch_invalid');
      const intent = parseRemoteWatchIntent({ version: raw.version, target: raw.target, glob: raw.glob });
      if (decodeURIComponent(match[1]) !== intent.target.projectId) throw new RemoteFileWatchError('watch_invalid');
      const scope = privateStreamScopes.capture(raw.connection, streamScopeOwner(principal.fingerprint, principal.pin, principal.via));
      const originalRegistration = intent.target.agentId ? agentRegistry.get(intent.target.agentId) : undefined;
      const originalNonce = originalRegistration?.nonce;
      const originalCwd = originalRegistration?.cwd;
      const projects = await projectStore.peekProjectsChecked({ strict: true }); requestCurrent(); scope.current();
      const project = projects.readable && projects.projects.find(p => p.id === intent.target.projectId);
      if (!project) throw new RemoteFileWatchError('watch_target_retired');
      const projectWitness = captureReadOnlyProjectWitness(project);
      let root = project.path, selectedCurrent = () => true;
      if (intent.target.agentId) {
        const id = intent.target.agentId;
        const agents = await agentConfig.peekDurableConfigsChecked(project.path, { strict: true }); requestCurrent(); scope.current();
        if (!projectWitness.current() || !agents.readable) throw new RemoteFileWatchError('watch_target_retired');
        const agent = agents.agents.find(a => a.id === id && !a.disposedAt);
        if (agent) {
          const witness = captureReadOnlyAgentTargetWitness({ project, agent });
          root = agent.worktreePath || project.path; selectedCurrent = () => witness.current();
        } else {
          const registration = originalRegistration, nonce = originalNonce;
          if (!registration || agentRegistry.get(id) !== registration || registration.nonce !== nonce || registration.cwd !== originalCwd || registration.projectPath !== project.path) throw new RemoteFileWatchError('watch_target_retired');
          root = registration.cwd || project.path;
          selectedCurrent = () => agentRegistry.get(id) === registration && registration.nonce === nonce && registration.projectPath === project.path && (registration.cwd || project.path) === root;
        }
      }
      if (intent.target.root !== undefined && path.resolve(intent.target.root) !== path.resolve(root)) throw new RemoteFileWatchError('watch_target_retired');
      const check = () => { paired(); scope.current(); if (!projectWitness.current() || !selectedCurrent()) throw new RemoteFileWatchError('watch_target_retired'); };
      const current = Object.assign(async () => { check(); }, { check });
      const host = getFileWatchHost(), answer = await host.start(owner, raw.window, intent, fileWatchTarget(root, intent.glob, current, listener => scope.onRetired(listener)), JSON.stringify([principal.fingerprint, principal.pin, pairingKey]));
      const abandon = () => { try { host.stop(owner, raw.window, answer); } catch { /* telemetry-exempt: already retired original lease, never log a private credential. */ } };
      const onClose = () => { if (!ctx.res.writableFinished) abandon(); };
      // Reverse cancellation may arrive after the synthetic response finished but before its wire reply.
      ctx.req.once('aborted', abandon);
      ctx.res.once('close', onClose); ctx.res.once('finish', () => ctx.res.off('close', onClose));
      try { requestCurrent(); check(); sendJson(ctx.res, 200, answer); }
      catch (error) { ctx.res.off('close', onClose); ctx.req.off('aborted', abandon); abandon(); throw error; }
      return;
    }
    let credential;
    try { credential = parseRemoteWatchCredential(ctx.req.headers[REMOTE_FILE_WATCH_HEADER]); }
    catch { throw new RemoteFileWatchError('watch_invalid'); }
    const window = credential.window;
    if (credential.watch !== decodeURIComponent(match[1])) throw new RemoteFileWatchError('watch_invalid');
    const host = getFileWatchHost();
    if (ctx.method === 'DELETE') { host.stop(owner, window, credential); sendJson(ctx.res, 200, { version: 1 }); return; }
    const after = new URL(ctx.url, 'https://annex.invalid').searchParams.get('after');
    if (!after || !/^(0|[1-9][0-9]*)$/.test(after)) throw new RemoteFileWatchError('watch_invalid');
    const controller = new AbortController(), abort = () => { if (!ctx.res.writableFinished) controller.abort(); };
    ctx.req.once('aborted', abort); ctx.res.once('close', abort);
    try { await host.poll(owner, window, credential, Number(after), controller.signal, principal.via === 'reverse' ? REMOTE_FILE_WATCH_LIMITS.reversePollMs : REMOTE_FILE_WATCH_LIMITS.pollMs); requestCurrent(); sendJson(ctx.res, 200, host.currentBatch(owner, window, credential)); }
    finally { ctx.req.off('aborted', abort); ctx.res.off('close', abort); }
  } catch (error) {
    // telemetry-exempt: answered to the caller as a typed watch error code.
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    const code = error instanceof AnnexStreamScopeError ? 'watch_transport_retired' : error instanceof RemoteFileWatchError
      ? error.code === 'watch_unavailable' && ctx.method !== 'POST' ? 'watch_gone' : error.code : error instanceof SyntaxError ? 'watch_invalid' : 'watch_unavailable';
    sendJson(ctx.res, code.includes('revoked') || code.includes('retired') ? 403 : code === 'watch_busy' ? 429 : code === 'watch_gone' ? 404 : code === 'watch_unavailable' ? 503 : 400, { error: code });
  }
}

export async function handleTerminalFileDropRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  const caller = callerOf(ctx), { principal, pairingKey } = caller;
  const paired = caller.whileTrusted(() => new TerminalDropError('terminal_drop_authorization_revoked')), requestCurrent = caller.whileWaiting(() => new TerminalDropError(caller.trusted() ? 'terminal_drop_transport_retired' : 'terminal_drop_authorization_revoked'));
  const owner = JSON.stringify([principal.fingerprint, principal.pin, pairingKey]);
  try {
    requestCurrent();
    const host = getTerminalDropHost(), begin = ctx.url.startsWith('/api/v1/terminals/'), id = decodeURIComponent(match[1]);
    if (ctx.method === 'GET') { sendJson(ctx.res, 200, await host.operations.status(owner, id, requestCurrent)); return; }
    const raw = JSON.parse((await readCappedBody(ctx.req, ctx.url.endsWith('/chunks') ? Math.ceil(TERMINAL_FILE_DROP_LIMITS.chunkBytes / 3) * 4 + 2048 : 16384)).toString('utf8')) as Record<string, unknown>;
    requestCurrent();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) throw new TerminalDropError('terminal_drop_invalid');
    if (begin) {
      if (Object.keys(raw).some(k => !['version', 'connection', 'files'].includes(k)) || !id || id.length > 256 || id.includes('\0')) throw new TerminalDropError('terminal_drop_invalid');
      const scope = privateStreamScopes.capture(raw.connection, streamScopeOwner(principal.fingerprint, principal.pin, principal.via));
      const ptyIdentity = ptyManager.processIdentity(id), shellOwner = shells.owners.get(id), shellClaim = shells.claimOf(id), registration = agentRegistry.get(id), nonce = registration?.nonce;
      const targetCurrent = () => {
        paired(); scope.current();
        if (!ptyIdentity || ptyManager.processIdentity(id) !== ptyIdentity || ptyManager.isStopping(id) || shells.detached.has(id) || !terminalReadableBy(id, principal)
          || shells.owners.get(id) !== shellOwner || shells.claimOf(id) !== shellClaim || shellOwner && shellOwner !== scope.socket
          || agentRegistry.get(id) !== registration || registration?.nonce !== nonce) throw new TerminalDropError('terminal_drop_target_retired');
      };
      targetCurrent();
      const target: TerminalDropTarget = { current: targetCurrent, onRetired: listener => scope.onRetired(listener), insert: (text, final) => { targetCurrent(); final(); ptyManager.write(id, text); } };
      const answer = await host.operations.begin(owner, { version: 1, files: raw.files }, target);
      const onClose = () => {
        if (!ctx.res.writableFinished) void host.operations.abandon(owner, answer).catch(() => {
          // telemetry-exempt: no body, filename, capability or native error text in an abandoned-admission diagnostic.
          appLog('core:annex', 'warn', 'Terminal drop admission cleanup unavailable', { meta: { code: 'terminal_drop_cleanup_unavailable' } });
        });
      };
      const onFinish = () => ctx.res.off('close', onClose);
      ctx.res.once('close', onClose); ctx.res.once('finish', onFinish);
      try { requestCurrent(); sendJson(ctx.res, 200, answer); }
      catch (error) { ctx.res.off('close', onClose); ctx.res.off('finish', onFinish); await host.operations.abandon(owner, answer); throw error; }
      return;
    }
    if (typeof raw.admission !== 'string' || !/^[a-f0-9]{64}$/.test(raw.admission) || !/^[a-f0-9-]{36}$/.test(id)) throw new TerminalDropError('terminal_drop_invalid');
    const admission = { version: 1 as const, operation: id, admission: raw.admission };
    if (ctx.url.endsWith('/chunks')) {
      if (Object.keys(raw).some(k => !['version', 'admission', 'index', 'offset', 'data'].includes(k))) throw new TerminalDropError('terminal_drop_invalid');
      await host.operations.chunk(owner, admission, raw.index as number, raw.offset as number, raw.data as string, requestCurrent);
      requestCurrent(); sendJson(ctx.res, 200, { version: 1 }); return;
    }
    if (Object.keys(raw).some(k => !['version', 'admission'].includes(k))) throw new TerminalDropError('terminal_drop_invalid');
    const work = host.operations.commit(owner, admission, requestCurrent); ctx.trackOperation?.(work);
    sendJson(ctx.res, 200, await work);
  } catch (error) {
    // telemetry-exempt: answered to the caller as a typed terminal-drop error code.
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    const code = error instanceof AnnexStreamScopeError ? 'terminal_drop_transport_retired' : error instanceof TerminalDropError ? error.code : error instanceof SyntaxError ? 'terminal_drop_invalid' : 'terminal_drop_unavailable';
    sendJson(ctx.res, code.includes('revoked') || code.includes('retired') ? 403 : code.includes('busy') ? 429 : 400, { error: code });
  }
}

let agentArtifactsHost: import('./agent-artifact/annex').AgentArtifactAnnexHost | undefined;
/** Dedicated desktop-only namespace. The same table dispatches direct and reverse requests. */
export async function handleAgentArtifactsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const { principal } = ctx, peer = findPairedPeer(principal.fingerprint);
  // Capture the original reverse control-link lifetime independently of request completion/deadline.
  const linkLive = principal.via === 'reverse' ? reverseLinkLiveness.get(ctx.req) : () => true;
  const caller = callerOf(ctx, () => !!linkLive && linkLive()), retired = () => new Error('agent-artifact:retired');
  if (!peer || peer.kind === 'phone' || !caller.pairingKey) {
    ctx.req.resume(); sendJson(ctx.res, 403, { error: 'agent-artifact:desktop-required' }); return;
  }
  const leaseCurrent = caller.whileTrusted(retired);
  const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, caller.whileWaiting(retired), () => { if (ctx.signal?.aborted) throw retired(); });
  ctx.assertRecoveryCurrent = current;
  try {
    current();
    const bytes = await readCappedBody(ctx.req, 512 * 1024); current();
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const [{ AgentArtifactAnnexHost }, { agentArtifactManager }] = await Promise.all([import('./agent-artifact/annex'), import('./agent-artifact/manager')]); current();
    if (!agentArtifactsHost) agentArtifactsHost = new AgentArtifactAnnexHost(agentArtifactManager());
    const result = agentArtifactsHost.dispatch(decodeURIComponent(match[1]), decodeURIComponent(match[2]), match[3], raw, {
      owner: JSON.stringify([principal.fingerprint, caller.pairingKey]), current, leaseCurrent, linkLive: () => !!linkLive && linkLive(),
    });
    current(); sendPrivateJson(ctx.res, 200, result, current);
  } catch (error) { // telemetry-exempt: artifact bodies, keys, paths and native errors never enter logs or error envelopes.
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    const message = error instanceof Error ? error.message : '';
    const allowed = new Set(['retired', 'denied', 'unavailable', 'rate', 'budget', 'quota', 'envelope', 'transfer', 'chunk-order', 'subscriber', 'peer-update-required']);
    const code = message.startsWith('agent-artifact:') && allowed.has(message.slice(15)) ? message : 'agent-artifact:invalid';
    sendJson(ctx.res, code === 'agent-artifact:retired' || code === 'agent-artifact:denied' ? 403 : 400, { error: code });
  }
}
