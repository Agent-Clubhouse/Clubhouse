/** Mobile Agent Artifacts v1. Only the authenticated host resolves identities and blob names. */
import {
  AGENT_ARTIFACT_AGENT_WAITING,
  AGENT_ARTIFACT_CAPS as CAPS,
  AGENT_ARTIFACT_COMMENT_CAPS as COMMENT_CAPS,
  type AgentArtifactAnchor,
  type AgentArtifactCommentOptions,
  type AgentArtifactCommentReply,
  type AgentArtifactDataOperation,
  type AgentArtifactDeliveryOutcome,
  type AgentArtifactIdentity,
  type AgentArtifactPin,
} from '../../shared/agent-artifact-types';
import { assignToDispatcherLabel } from '../../shared/agent-artifact-ordering';
import { agentArtifactCsp, agentArtifactMimeTypes } from './agent-artifact-sandbox';
import { artifactAnchor } from './agent-artifact/comments';
import { getDispatcherDisplayName, listArtifactMentionTargets } from './agent-artifact/comment-routing';
import { agentArtifactRateBudget } from './agent-artifact/data-store';
import { agentArtifactManager, type AgentArtifactManager } from './agent-artifact/manager';
import { artifactIdentityKey, artifactResourceName } from './agent-artifact/snapshot-store';
import { artifactOperation } from './agent-artifact/validation';
import type { AnnexCaller } from './annex-caller';
import { sanitizeEmbeddedPaths } from './annex-config-format';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { sendPrivateJson } from './annex-private-read';
import { type AnnexRouteContext, isBodyTooLarge } from './annex-route';
import { etagMatches } from './annex-wire';
import { readCappedBody } from './mobile-attachments';

export type MobileArtifactAction =
  | 'list'
  | 'mention-targets'
  | 'manifest'
  | 'asset'
  | 'data'
  | 'comments-list'
  | 'comments-create'
  | 'comments-reply';

const idPattern = /^[a-zA-Z0-9_-]{1,256}$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const denied = () => new Error('agent-artifact:denied');
const missing = () => new Error('agent-artifact:not-found');
const invalid = () => new Error('agent-artifact:envelope');
const DEFAULT_MOBILE_ANCHOR: AgentArtifactAnchor = {
  selector: '#artifact',
  textQuote: '',
  offset: 0,
  rect: { x: 0, y: 0, width: 0, height: 0 },
};

function queryFor(url: string, action: MobileArtifactAction): URLSearchParams {
  const at = url.indexOf('?');
  if (at < 0) return new URLSearchParams();
  const raw = url.slice(at + 1);
  if (!raw || raw.includes('?') || raw.split('&').some(field => !field)) throw invalid();
  const query = new URLSearchParams(raw);
  for (const [key, value] of query) {
    if (query.getAll(key).length !== 1) throw invalid();
    if (action === 'list' && (key === 'agentId' || key === 'projectId') && idPattern.test(value)) continue;
    if (action === 'asset' && key === 'digest' && /^[a-fA-F0-9]{64}$/.test(value)) continue;
    throw invalid();
  }
  return query;
}

function list(manager: AgentArtifactManager, query: URLSearchParams) {
  const agent = query.get('agentId'), project = query.get('projectId');
  const artifacts = manager.published()
    .filter(({ summary }) => (!agent || summary.agentId === agent) && (!project || summary.projectId === project))
    .map(({ identity, summary }) => {
      const { artifactId, agentId, projectId, title, versions, latestVersion, version, createdAt, bytes, fileCount, digest } = summary;
      const versionDetails = manager.snapshots.versions(identity).map((row) => ({
        version: row.version,
        createdAt: row.createdAt,
        bytes: row.bytes,
      }));
      return {
        artifactId, agentId, projectId, title, versions, versionDetails, latestVersion,
        latest: { version, title, createdAt, bytes, fileCount, entryFile: 'index.html', digest },
      };
    });
  artifacts.sort((a, b) => b.latest.createdAt - a.latest.createdAt || (a.artifactId < b.artifactId ? -1 : 1));
  return { version: 1, artifacts };
}

function contentType(name: string): string {
  artifactResourceName(name);
  const mime = agentArtifactMimeTypes[name.split('.').pop()!];
  if (!mime) throw missing();
  return mime;
}

function resourceName(raw: string): string {
  // Split the raw request target before decoding. URL pathname normalization would
  // silently erase traversal segments, including encoded dot segments.
  try {
    const name = raw.split('/').map(part => {
      const decoded = decodeURIComponent(part);
      if (decoded.includes('/')) throw invalid();
      return decoded;
    }).join('/');
    artifactResourceName(name);
    return name;
  } catch {
    // telemetry-exempt: do not echo a rejected path or decoder error.
    throw new Error('agent-artifact:path');
  }
}

function parseStrictJsonBody(bytes: Buffer): Record<string, unknown> {
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw invalid(); } // telemetry-exempt: never log request contents.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  return raw as Record<string, unknown>;
}

function operationOf(bytes: Buffer): AgentArtifactDataOperation {
  const raw = parseStrictJsonBody(bytes);
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== 'operation') throw invalid();
  const { operation } = raw as { operation: unknown };
  artifactOperation(operation);
  if (operation.op === 'subscribe' || operation.op === 'unsubscribe') throw invalid();
  return operation as AgentArtifactDataOperation;
}

function parseCommentOptions(raw: Record<string, unknown>): AgentArtifactCommentOptions {
  const options: AgentArtifactCommentOptions = {};
  if (raw.mentions !== undefined) {
    if (!Array.isArray(raw.mentions) || raw.mentions.length > COMMENT_CAPS.mentionsPerMessage) {
      throw new Error('agent-artifact:comment-budget');
    }
    const mentions: string[] = [];
    for (const item of raw.mentions) {
      if (typeof item !== 'string' || !item || item.length > 256) throw new Error('agent-artifact:comment');
      mentions.push(item);
    }
    options.mentions = mentions;
  }
  if (raw.assignToDispatcher !== undefined) {
    if (typeof raw.assignToDispatcher !== 'boolean') throw invalid();
    options.assignToDispatcher = raw.assignToDispatcher;
  }
  if (raw.authorName !== undefined) {
    if (typeof raw.authorName !== 'string' || Buffer.byteLength(raw.authorName, 'utf8') > 256) {
      throw new Error('agent-artifact:comment');
    }
    options.authorName = raw.authorName;
  }
  return options;
}

const CREATE_COMMENT_KEYS = new Set(['comment', 'version', 'anchor', 'mentions', 'assignToDispatcher', 'authorName', 'clientRequestId']);
const CREATE_REPLY_KEYS = new Set(['comment', 'mentions', 'assignToDispatcher', 'authorName', 'clientRequestId']);

function parseClientRequestId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || Buffer.byteLength(value, 'utf8') > 128) {
    throw invalid();
  }
  return value.trim();
}

function sanitizeMobileReply(reply: AgentArtifactCommentReply): AgentArtifactCommentReply {
  return {
    ...reply,
    authorName: sanitizeEmbeddedPaths(reply.authorName),
    body: sanitizeEmbeddedPaths(reply.body),
  };
}

function sanitizeMobilePin(pin: AgentArtifactPin): AgentArtifactPin {
  return {
    ...pin,
    comment: sanitizeEmbeddedPaths(pin.comment),
    anchor: {
      ...pin.anchor,
      selector: sanitizeEmbeddedPaths(pin.anchor.selector),
      textQuote: sanitizeEmbeddedPaths(pin.anchor.textQuote),
    },
    ...(pin.authorName !== undefined ? { authorName: sanitizeEmbeddedPaths(pin.authorName) } : {}),
    ...(pin.replies !== undefined ? { replies: pin.replies.map(sanitizeMobileReply) } : {}),
  };
}

function sanitizeMobileDeliveries(deliveries: readonly AgentArtifactDeliveryOutcome[]): AgentArtifactDeliveryOutcome[] {
  return deliveries.map((item) => {
    const sanitizedName = sanitizeEmbeddedPaths(item.name);
    const agentId = item.agentId.startsWith('ambiguous:')
      ? `ambiguous:${sanitizedName.toLowerCase()}`
      : sanitizeEmbeddedPaths(item.agentId);
    return { ...item, agentId, name: sanitizedName };
  });
}

function commentCreateOf(bytes: Buffer, validVersions: readonly number[], latestVersion: number): {
  comment: string;
  version: number;
  anchor: AgentArtifactAnchor;
  options: AgentArtifactCommentOptions;
  clientRequestId?: string;
} {
  const raw = parseStrictJsonBody(bytes);
  for (const key of Object.keys(raw)) {
    if (!CREATE_COMMENT_KEYS.has(key)) throw invalid();
  }
  if (typeof raw.comment !== 'string' || !raw.comment.trim() || Buffer.byteLength(raw.comment, 'utf8') > COMMENT_CAPS.bodyBytes) {
    throw new Error('agent-artifact:comment');
  }
  let version = latestVersion;
  if (raw.version !== undefined) {
    if (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1) throw invalid();
    if (!validVersions.includes(raw.version)) throw missing();
    version = raw.version;
  }
  const anchor = raw.anchor === undefined ? DEFAULT_MOBILE_ANCHOR : artifactAnchor(raw.anchor as AgentArtifactAnchor);
  const options = parseCommentOptions(raw);
  const clientRequestId = parseClientRequestId(raw.clientRequestId);
  return { comment: raw.comment, version, anchor, options, ...(clientRequestId ? { clientRequestId } : {}) };
}

function commentReplyOf(bytes: Buffer): { comment: string; options: AgentArtifactCommentOptions; clientRequestId?: string } {
  const raw = parseStrictJsonBody(bytes);
  for (const key of Object.keys(raw)) {
    if (!CREATE_REPLY_KEYS.has(key)) throw invalid();
  }
  if (typeof raw.comment !== 'string' || !raw.comment.trim() || Buffer.byteLength(raw.comment, 'utf8') > COMMENT_CAPS.bodyBytes) {
    throw new Error('agent-artifact:comment');
  }
  const options = parseCommentOptions(raw);
  const clientRequestId = parseClientRequestId(raw.clientRequestId);
  return { comment: raw.comment, options, ...(clientRequestId ? { clientRequestId } : {}) };
}

function assertMobileWriteAuthorized(
  ctx: AnnexRouteContext,
  caller: AnnexCaller,
  control: string | undefined,
): void {
  const { fingerprint, role } = caller.principal;
  // Same control authority as mobile commands. The principal and pairing
  // come from pinned mTLS, never a client-supplied role or device header.
  if (!caller.pairingKey || !control || control !== fingerprint || ctx.mobilePrincipal !== control ||
    (role !== 'controller' && role !== 'member')) {
    throw denied();
  }
}

async function data(ctx: AnnexRouteContext, caller: AnnexCaller, manager: AgentArtifactManager, identity: AgentArtifactIdentity, current: () => void): Promise<void> {
  const { fingerprint } = caller.principal;
  const control = ctx.mobilePrincipal;
  const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `peer:${JSON.stringify([fingerprint, caller.pairingKey])}`);
  try {
    const store = manager.store(identity), generation = store.clearGeneration;
    current();
    const bytes = await readCappedBody(ctx.req, CAPS.envelopeBytes);
    current();
    const operation = operationOf(bytes);
    const write = operation.op === 'set' || operation.op === 'delete';
    const authorized = () => {
      current();
      if (store.clearGeneration !== generation) throw denied();
      if (write) assertMobileWriteAuthorized(ctx, caller, control);
    };
    ctx.assertRecoveryCurrent = authorized;
    const result = store.operate(operation, false, authorized);
    authorized();
    sendPrivateJson(ctx.res, 200, result, authorized);
  } finally { release(); }
}

async function mentionTargets(ctx: AnnexRouteContext, caller: AnnexCaller, current: () => void): Promise<void> {
  const { fingerprint } = caller.principal;
  const release = agentArtifactRateBudget.enter('mention-targets', `peer:${JSON.stringify([fingerprint, caller.pairingKey])}`);
  try {
    current();
    const rawTargets = await listArtifactMentionTargets();
    const dispatcherName = sanitizeEmbeddedPaths(await getDispatcherDisplayName());
    current();
    const targets = rawTargets.map((target) => ({
      agentId: target.agentId,
      name: sanitizeEmbeddedPaths(target.name),
      kind: target.kind,
      ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(target.projectName ? { projectName: sanitizeEmbeddedPaths(target.projectName) } : {}),
      running: target.running,
    }));
    sendPrivateJson(ctx.res, 200, {
      version: 1,
      dispatcherName,
      assignToDispatcherLabel: assignToDispatcherLabel(dispatcherName),
      targets,
    }, current);
  } finally { release(); }
}

async function commentsList(
  ctx: AnnexRouteContext,
  caller: AnnexCaller,
  manager: AgentArtifactManager,
  identity: AgentArtifactIdentity,
  current: () => void,
): Promise<void> {
  const { fingerprint } = caller.principal;
  const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `peer:${JSON.stringify([fingerprint, caller.pairingKey])}`);
  try {
    const store = manager.store(identity), generation = store.clearGeneration;
    const authorized = () => {
      current();
      if (store.clearGeneration !== generation) throw denied();
    };
    ctx.assertRecoveryCurrent = authorized;
    authorized();
    const comments = manager.listComments(identity).map(sanitizeMobilePin);
    authorized();
    sendPrivateJson(ctx.res, 200, {
      version: 1,
      artifactId: identity.artifactId,
      clearGeneration: generation,
      comments,
    }, authorized);
  } finally { release(); }
}

async function commentsCreate(
  ctx: AnnexRouteContext,
  caller: AnnexCaller,
  manager: AgentArtifactManager,
  identity: AgentArtifactIdentity,
  validVersions: readonly number[],
  latestVersion: number,
  current: () => void,
): Promise<void> {
  const { fingerprint } = caller.principal;
  const control = ctx.mobilePrincipal;
  const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `peer:${JSON.stringify([fingerprint, caller.pairingKey])}`);
  try {
    const store = manager.store(identity), generation = store.clearGeneration;
    const authorized = () => {
      current();
      if (store.clearGeneration !== generation) throw denied();
      assertMobileWriteAuthorized(ctx, caller, control);
    };
    ctx.assertRecoveryCurrent = authorized;
    authorized();
    const bytes = await readCappedBody(ctx.req, CAPS.envelopeBytes);
    authorized();
    const parsed = commentCreateOf(bytes, validVersions, latestVersion);
    const result = await manager.submitMobileComment(identity, {
      version: parsed.version,
      anchor: parsed.anchor,
      comment: parsed.comment,
      options: parsed.options,
      callerScope: JSON.stringify([fingerprint, caller.pairingKey]),
      ...(parsed.clientRequestId ? { clientRequestId: parsed.clientRequestId } : {}),
    }, authorized);
    authorized();
    sendPrivateJson(ctx.res, 200, {
      version: 1,
      artifactId: identity.artifactId,
      clearGeneration: generation,
      comment: sanitizeMobilePin(result.comment),
      deliveries: sanitizeMobileDeliveries(result.deliveries),
    }, authorized);
  } finally { release(); }
}

async function commentsReply(
  ctx: AnnexRouteContext,
  caller: AnnexCaller,
  manager: AgentArtifactManager,
  identity: AgentArtifactIdentity,
  threadId: string,
  current: () => void,
): Promise<void> {
  if (!uuidPattern.test(threadId)) throw invalid();
  const { fingerprint } = caller.principal;
  const control = ctx.mobilePrincipal;
  const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `peer:${JSON.stringify([fingerprint, caller.pairingKey])}`);
  try {
    const store = manager.store(identity), generation = store.clearGeneration;
    const authorized = () => {
      current();
      if (store.clearGeneration !== generation) throw denied();
      assertMobileWriteAuthorized(ctx, caller, control);
    };
    ctx.assertRecoveryCurrent = authorized;
    authorized();
    const bytes = await readCappedBody(ctx.req, CAPS.envelopeBytes);
    authorized();
    const parsed = commentReplyOf(bytes);
    const result = await manager.submitMobileReply(identity, threadId, {
      comment: parsed.comment,
      options: parsed.options,
      callerScope: JSON.stringify([fingerprint, caller.pairingKey]),
      ...(parsed.clientRequestId ? { clientRequestId: parsed.clientRequestId } : {}),
    }, authorized);
    authorized();
    sendPrivateJson(ctx.res, 200, {
      version: 1,
      artifactId: identity.artifactId,
      threadId,
      clearGeneration: generation,
      reply: sanitizeMobileReply(result.reply),
      deliveries: sanitizeMobileDeliveries(result.deliveries),
    }, authorized);
  } finally { release(); }
}

function refusal(error: unknown, action: MobileArtifactAction): [number, string] {
  if (isBodyTooLarge(error)) return [413, 'agent-artifact:bounds'];
  const code = error instanceof Error ? error.message : '';
  switch (code) {
    case 'agent-artifact:rate': return [429, code];
    case 'agent-artifact:denied': return [403, code];
    case 'agent-artifact:version-mismatch':
    case AGENT_ARTIFACT_AGENT_WAITING: return [409, code];
    case 'agent-artifact:bounds': case 'agent-artifact:key': case 'agent-artifact:value':
    case 'agent-artifact:envelope': case 'agent-artifact:path': case 'agent-artifact:quota':
    case 'agent-artifact:disk-budget': case 'agent-artifact:comment':
    case 'agent-artifact:comment-budget': case 'agent-artifact:anchor':
    case 'agent-artifact:ambiguous': return [400, code];
    case 'agent-artifact:not-found': return [404, code];
    default: return action === 'asset' ? [404, 'agent-artifact:not-found'] : [500, 'agent-artifact:unavailable'];
  }
}

export async function handleMobileAgentArtifact(ctx: AnnexRouteContext, match: RegExpMatchArray, action: MobileArtifactAction,
  caller: AnnexCaller, current: () => void): Promise<void> {
  const { req, res } = ctx;
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    current();
    const query = queryFor(ctx.url, action);
    if (action === 'mention-targets') {
      await mentionTargets(ctx, caller, current);
      return;
    }
    if (action !== 'list' && !idPattern.test(match[1])) throw invalid();
    const version = Number(match[2]);
    if ((action === 'asset' || action === 'manifest') && (!/^[1-9][0-9]*$/.test(match[2]) || !Number.isSafeInteger(version))) throw invalid();
    const name = action === 'asset' ? resourceName(match[3]) : undefined;
    const manager = agentArtifactManager('existing');
    current();
    if (action === 'list') {
      sendPrivateJson(res, 200, manager ? list(manager, query) : { version: 1, artifacts: [] }, current);
      return;
    }
    if (!manager) throw missing();
    const published = manager.published(match[1])[0];
    current();
    if (!published) throw missing();
    const { identity, summary } = published;
    if (action === 'data') {
      await data(ctx, caller, manager, identity, current);
      return;
    }
    if (action === 'comments-list') {
      await commentsList(ctx, caller, manager, identity, current);
      return;
    }
    if (action === 'comments-create') {
      await commentsCreate(ctx, caller, manager, identity, summary.versions, summary.latestVersion, current);
      return;
    }
    if (action === 'comments-reply') {
      await commentsReply(ctx, caller, manager, identity, match[2], current);
      return;
    }
    const manifest = manager.snapshots.manifest(identity, version);
    current();
    if (!manifest || !Number.isSafeInteger(manifest.createdAt) || typeof manifest.digest !== 'string') throw missing();
    const { artifactId, agentId, projectId, title, createdAt, digest, bytes } = manifest;
    if (action === 'manifest') {
      const { dataRevision, clearGeneration } = manager.store(identity);
      current();
      const entries = manifest.entries.map(entry => {
        if (typeof entry.digest !== 'string') throw missing();
        return { name: entry.name, bytes: entry.bytes, digest: entry.digest, contentType: contentType(entry.name) };
      });
      sendPrivateJson(res, 200, { version: 1, manifest: { artifactId, agentId, projectId, version, title: sanitizeEmbeddedPaths(title),
        createdAt, digest, bytes, entryFile: 'index.html', dataRevision, clearGeneration, entries } }, current);
      return;
    }
    if (query.has('digest') && query.get('digest') !== digest) throw new Error('agent-artifact:version-mismatch');
    const entry = manifest.entries.find(item => item.name === name);
    if (!entry || typeof entry.digest !== 'string') throw missing();
    const etag = `"${entry.digest}"`;
    const cached = etagMatches(req.headers['if-none-match'], etag);
    current();
    const resource = manager.snapshots.openResource(identity, version, entry.name);
    try {
      current();
      const body = cached ? undefined : resource.read(0, CAPS.snapshotBytes);
      current();
      res.writeHead(cached ? 304 : 200, { 'Content-Type': contentType(entry.name), 'Content-Security-Policy': agentArtifactCsp(false),
        ETag: etag, ...(cached ? {} : { 'Content-Length': entry.bytes }) });
      res.end(body);
    } finally { resource.close(); }
  } catch (error) {
    // telemetry-exempt: no native errors, paths, headers, keys or values on the wire or in logs.
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) { res.destroy(); return; }
    let [status, code] = refusal(error, action);
    try { current(); } catch {
      // telemetry-exempt: revocation takes precedence over any failed read or write.
      status = 403; code = 'agent-artifact:denied';
    }
    if (isBodyTooLarge(error)) {
      sendJsonAndDrain(req, res, status, { error: code });
      return;
    }
    req.resume();
    sendJson(res, status, { error: code });
  }
}
