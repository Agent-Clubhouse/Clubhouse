import { deliverWithRuntime } from '../deliver-with-runtime';
import { cleanupFileIdentity, removeCleanupFile, replaceFileSync, strandedTempFiles, verifyCleanupParent } from '../../util/atomic-file';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { nativeImage, nativeTheme, type WebContents } from 'electron';
import { AGENT_ARTIFACT_AGENT_WAITING, AGENT_ARTIFACT_CAPTURE_INTERVAL_MS, AGENT_ARTIFACT_COMMENT_CAPS, AGENT_ARTIFACT_REMOTE_DISCLOSURE, AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactFrame, type AgentArtifactStatus, type AgentArtifactVersion, type AgentArtifactInput, type AgentArtifactIdentity, type AgentArtifactMetadata, type AgentArtifactFence, type AgentArtifactAnchor, type AgentArtifactObservation, type AgentArtifactConsent, type AgentArtifactStorageRow, type AgentArtifactDataOperation, type AgentArtifactPin, type AgentArtifactCommentOptions, type AgentArtifactCommentReply, type AgentArtifactConfirmResult, type AgentArtifactMentionTarget, type AgentArtifactConfirmation, type AgentArtifactDraft, type AgentArtifactDraftBody, type AgentArtifactDraftWrite } from '../../../shared/agent-artifact-types';
import { sortArtifactsByRecent } from '../../../shared/agent-artifact-ordering';
import { agentRegistry } from '../agent-registry';
import { getAgentRuntime } from '../agent-runtime';
import { isAgentWaitingError } from '../agent-runtime/terminal-input-guard';
import { getBaseDirPath } from '../base-dir';
import * as projectStore from '../project-store';
import { isTrackedDispatcherChat } from '../clubhouse-mcp/dispatcher-gate';
import { isDispatcherChatPath } from '../dispatcher/dispatcher-paths';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { sanitizeEmbeddedPaths } from '../annex-config-format';
import { emitAgentArtifactChange, type AgentArtifactSummary } from './change-signal';
import { AgentArtifactSnapshotStore, artifactIdentityKey } from './snapshot-store';
import { AgentArtifactDataStore, agentArtifactRateBudget, type ArtifactDataCheckpoint } from './data-store';
import { artifactOperation } from './validation';
import { AgentArtifactComments, AgentArtifactConfirmations, captureArtifactComment, prepareArtifactComment, artifactAnchor, artifactAnchorKey, artifactCodePoints, frameArtifactContent, COMMENT_IMAGE_OMITTED, ARTIFACT_ANCHOR_SCAN_CAP, AGENT_ARTIFACT_ANCHOR_SCRIPT, AGENT_ARTIFACT_COMMENT_WORLD } from './comments';
import { deliverArtifactComment, hasDeliverableTarget, listArtifactMentionTargets, resolveAgentDisplayName, resolveCommentRouting, type ArtifactCommentDeliveryRequest, type ArtifactCommentDeliveryResult, type ArtifactDeliveryOutcome, type ResolvedCommentRouting } from './comment-routing';
import { openAgentArtifactSandbox, type AgentArtifactSandbox } from '../agent-artifact-sandbox';
import { DraftReceipts } from './draft-receipts';
import { confirmedAsIs, openArtifactDrafts, type AgentArtifactDrafts } from './comment-drafts';

export { AGENT_ARTIFACT_REMOTE_DISCLOSURE } from '../../../shared/agent-artifact-types';
export function agentArtifactThemeCss(dark: boolean): string {
  return `:root { --ch-bg: ${dark ? '#16181d' : '#ffffff'}; --ch-surface: ${dark ? '#22252c' : '#f4f5f7'}; --ch-text: ${dark ? '#eef0f4' : '#20242c'}; --ch-muted: ${dark ? '#a6adbb' : '#616b7b'}; --ch-line: ${dark ? '#383e49' : '#d9dde5'}; --ch-accent: ${dark ? '#9b9bff' : '#5754d8'}; --ch-font: system-ui, sans-serif; --ch-font-mono: ui-monospace, monospace; color-scheme: ${dark ? 'dark' : 'light'}; }`;
}
interface View {
  id: string; owner: WebContents; ownerFrame: Electron.WebFrameMain; sandbox: AgentArtifactSandbox;
  identity: AgentArtifactIdentity; version: number; title: string; data: AgentArtifactDataStore;
  /** The running agent this view is tied to. Unset while its agent has been asleep since the view opened. */
  registration: ReturnType<typeof agentRegistry.get>; nonce: string | undefined; openedAsleep?: boolean; remote: boolean;
  positioned?: boolean; capturing?: boolean; capturedAt?: number; width?: number; height?: number;
  ready: boolean; observation?: AgentArtifactObservation; mountedClear: number;
  stop(): void; css?: string; theme(): void;
}
/** Runs a confirmed comment's save and delivery, handing it the sender to deliver with. */
type CommentDeliver = (request: ArtifactCommentDeliveryRequest, undo: () => void) => Promise<ArtifactCommentDeliveryResult>;
type CommentSend = (run: (deliver: CommentDeliver) => Promise<AgentArtifactConfirmResult>) => Promise<AgentArtifactConfirmResult>;
const sendTyped: CommentSend = run => run(request => deliverArtifactComment(request));
/** Host authority entry point. Neither the guest preload nor Annex exposes human methods. */
export class AgentArtifactManager {
  readonly snapshots: AgentArtifactSnapshotStore;
  readonly confirmations = new AgentArtifactConfirmations();
  private readonly data = new Map<string, AgentArtifactDataStore>();
  private readonly comments = new Map<string, AgentArtifactComments>();
  private draftStores?: Map<string, AgentArtifactDrafts>;
  private readonly draftScopes = new WeakMap<AgentArtifactDataStore, { generation: number; id: string }>();
  private readonly views = new Map<string, View>();
  private readonly clearing = new Set<string>();
  private mobileCommentIdempotency?: Map<string, { artifactKey: string; payloadDigest: string; expiresAt: number; promise: Promise<unknown> }>;
  private readonly host: string;
  constructor(private readonly baseDir: string, private readonly preload: string) {
    this.snapshots = new AgentArtifactSnapshotStore(baseDir);
    const hostFile = path.join(this.snapshots.root, 'host.json');
    if (!fs.existsSync(hostFile)) fs.writeFileSync(hostFile, JSON.stringify(randomUUID()), { flag: 'wx', mode: 0o600 });
    const hostStat = fs.lstatSync(hostFile);
    if (!hostStat.isFile() || hostStat.isSymbolicLink() || hostStat.nlink !== 1 || hostStat.size > 128) throw new Error('agent-artifact:private-storage');
    this.host = JSON.parse(fs.readFileSync(hostFile, 'utf8')) as string;
    if (typeof this.host !== 'string' || !/^[a-f0-9-]{36}$/.test(this.host)) throw new Error('agent-artifact:private-storage');
    agentRegistry.onAuthChange(agentId => {
      for (const view of [...this.views.values()]) if (view.identity.agentId === agentId) {
        // Waking isn't a change of authority: a comment sent from this view may be what woke it.
        if (!view.registration) { this.tieToRunningAgent(view); continue; }
        void this.close(view.owner, view.id).catch(() => {}); // telemetry-exempt: the bridge fence precedes teardown; a failed scrub permanently retires the native slot.
      }
    });
  }
  private identity(artifactId: string): AgentArtifactIdentity {
    const versions = this.snapshots.identities().filter(row => row.artifactId === artifactId);
    if (!versions.length || versions.some(row => artifactIdentityKey(row) !== artifactIdentityKey(versions[0]))) throw new Error('agent-artifact:unavailable');
    const { hostId, pairingIncarnation, projectId, agentId } = versions[0];
    if (hostId !== this.host) throw new Error('agent-artifact:unavailable');
    return { hostId, pairingIncarnation, projectId, agentId, artifactId };
  }
  /** Only unambiguous, sealed snapshots owned by this host. Published versions
   * remain readable when the publishing agent is asleep. */
  published(artifactId?: string): Array<{ identity: AgentArtifactIdentity; summary: AgentArtifactSummary }> {
    const owners = new Map<string, AgentArtifactIdentity | undefined>();
    for (const identity of this.snapshots.identities()) {
      if (artifactId !== undefined && identity.artifactId !== artifactId) continue;
      owners.set(identity.artifactId, owners.has(identity.artifactId) ? undefined : identity);
    }
    const result = [];
    for (const identity of owners.values()) {
      if (!identity || this.clearing.has(identity.artifactId)) continue;
      const summary = this.publicSummary(identity);
      if (summary) result.push({ identity, summary });
    }
    return result;
  }
  private publicSummary(identity: AgentArtifactIdentity): AgentArtifactSummary | undefined {
    if (identity.hostId !== this.host || ![identity.artifactId, identity.projectId, identity.agentId].every(id => /^[a-zA-Z0-9_-]{1,256}$/.test(id))) return;
    const summary = this.snapshots.summary(identity);
    if (!summary || !Number.isSafeInteger(summary.createdAt) || typeof summary.digest !== 'string') return;
    return { ...summary, title: sanitizeEmbeddedPaths(summary.title) };
  }
  private changed(identity: AgentArtifactIdentity, action: 'published' | 'data' | 'cleared' | 'deleted' | 'comments', previous?: AgentArtifactSummary): void {
    emitAgentArtifactChange(() => {
      const summary = previous ?? this.publicSummary(identity);
      if (!summary) return;
      const { dataRevision, clearGeneration } = this.store(identity);
      return { action, ...summary, dataRevision, clearGeneration };
    });
  }
  /** Called by authenticated agent tools, never a renderer-supplied worktree or guest identity. */
  async show(agentId: string, nonce: string, relative: string, title: string, artifactId: string = randomUUID()): Promise<AgentArtifactMetadata> {
    if (typeof artifactId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(artifactId)) throw new Error('agent-artifact:envelope');
    const registration = agentRegistry.get(agentId);
    if (!registration?.cwd || !nonce || registration.nonce !== nonce) throw new Error('agent-artifact:denied');
    const current = () => { if (agentRegistry.get(agentId) !== registration || registration.nonce !== nonce) throw new Error('agent-artifact:denied'); };
    // Only the authenticated chat in its exact app-owned workspace gets the synthetic project.
    // Folder containment and foreign artifact ownership still go through the snapshot store.
    const dispatcherChat = isTrackedDispatcherChat(agentId) && isDispatcherChatPath(registration.projectPath)
      && isDispatcherChatPath(registration.cwd);
    const project = dispatcherChat ? { id: DISPATCHER_PROJECT_ID }
      : (await projectStore.list()).find(row => row.path === registration.projectPath); current();
    if (!project) throw new Error('agent-artifact:denied');
    const identity: AgentArtifactIdentity = { hostId: this.host, pairingIncarnation: 'local', projectId: project.id, agentId, artifactId };
    if (this.snapshots.identities().some(row => row.artifactId === artifactId && artifactIdentityKey(row) !== artifactIdentityKey(identity))) throw new Error('agent-artifact:denied');
    const previous = this.snapshots.summary(identity);
    const sealed = await this.snapshots.snapshot({ identity, worktree: registration.cwd, current }, relative, title);
    if (previous?.version !== sealed.version) this.changed(identity, 'published');
    return this.list().find(row => row.artifactId === artifactId)!;
  }
  /** Advisory only. Inspect the admitted version, never reopen agent-supplied paths. */
  private publicationWarnings(manifest: AgentArtifactVersion): { warnings?: string[] } {
    try {
      for (const entry of manifest.entries) {
        if (!/\.(?:html|m?js)$/.test(entry.name)) continue;
        const resource = this.snapshots.openResource(manifest, manifest.version, entry.name);
        try {
          if (/<[a-z][^<>]*[\s/]on[a-z][a-z0-9_-]*\s*=/i.test(resource.read(0, CAPS.snapshotBytes).toString('utf8'))) {
            return { warnings: ['CSP blocks inline on*= event handlers. Use addEventListener or event delegation instead.'] };
          }
        } finally { resource.close(); }
      }
    } catch {
      // telemetry-exempt: advisory scanning cannot invalidate a completed publication or leak source.
    }
    return {};
  }
  /** Publish only after the authenticated snapshot store has admitted the entire version. */
  async publish(agentId: string, nonce: string, relative: string, title: string, artifactId?: string) {
    const metadata = await this.show(agentId, nonce, relative, title, artifactId);
    const manifest = this.snapshots.versions(metadata).find(row => row.version === metadata.latestVersion)!;
    return { artifactId: metadata.artifactId, version: manifest.version, title: manifest.title, bytes: manifest.bytes, fileCount: manifest.entries.length, ...this.publicationWarnings(manifest) };
  }
  list(): AgentArtifactMetadata[] {
    const result = new Map<string, AgentArtifactMetadata>();
    for (const row of this.snapshots.all()) {
      const key = artifactIdentityKey(row), previous = result.get(key);
      const details = { version: row.version, createdAt: row.createdAt, bytes: row.bytes };
      if (previous) {
        previous.versionDetails = [...(previous.versionDetails ?? []), details];
        previous.versions = [...previous.versions, row.version];
        previous.latestVersion = Math.max(previous.latestVersion, row.version);
        previous.title = row.title;
      }
      else result.set(key, { hostId: row.hostId, pairingIncarnation: row.pairingIncarnation, projectId: row.projectId, agentId: row.agentId, artifactId: row.artifactId, title: row.title, versionDetails: [details], versions: [row.version], latestVersion: row.version });
    }
    for (const identity of this.snapshots.identities()) if (!result.has(artifactIdentityKey(identity))) result.set(artifactIdentityKey(identity), { ...identity, title: 'Unpublished snapshot', versions: [], latestVersion: 0 });
    return sortArtifactsByRecent([...result.values()]);
  }
  store(identity: AgentArtifactIdentity): AgentArtifactDataStore {
    const key = artifactIdentityKey(identity), cached = this.data.get(key);
    if (cached) return cached;
    const file = path.join(this.snapshots.root, `data-${key}.json`);
    let checkpoint: ArtifactDataCheckpoint | undefined;
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > CAPS.storeBytes) throw new Error('agent-artifact:private-storage');
      checkpoint = JSON.parse(fs.readFileSync(file, 'utf8')) as ArtifactDataCheckpoint;
    }
    const store = new AgentArtifactDataStore(value => this.persist(file, value), checkpoint, action => this.changed(identity, action));
    this.data.set(key, store); return store;
  }
  private persist(file: string, value: unknown): void {
    const body = JSON.stringify(value), bytes = Buffer.byteLength(body);
    const previous = fs.existsSync(file) ? fs.lstatSync(file).size : 0;
    if (this.snapshots.diskBytes() - previous + bytes > CAPS.retainedBytes) throw new Error('agent-artifact:disk-budget');
    replaceFileSync(file, body, 0o600);
  }
  private commentStore(identity: AgentArtifactIdentity): AgentArtifactComments {
    const key = artifactIdentityKey(identity), cached = this.comments.get(key);
    if (cached) return cached;
    const file = path.join(this.snapshots.root, `comments-${key}.json`);
    let pins: AgentArtifactPin[] = [];
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw new Error('agent-artifact:private-storage');
      pins = JSON.parse(fs.readFileSync(file, 'utf8')) as AgentArtifactPin[];
    }
    const store = new AgentArtifactComments(value => this.persist(file, value), pins, () => this.changed(identity, 'comments')); this.comments.set(key, store); return store;
  }
  private draftFile(key: string): string {
    return path.join(this.snapshots.root, `drafts-${key}.json`);
  }
  private draftStore(identity: AgentArtifactIdentity): AgentArtifactDrafts {
    const key = artifactIdentityKey(identity), generation = this.store(identity).clearGeneration;
    const stores = this.draftStores ??= new Map<string, AgentArtifactDrafts>(), cached = stores.get(key);
    if (cached?.clearGeneration === generation) return cached;
    cached?.retire();
    const file = this.draftFile(key);
    const store = openArtifactDrafts(file, key, generation, value => this.persist(file, value));
    stores.set(key, store); return store;
  }
  /** Removes the file without reading it, so even a refused one can be cleared. */
  private dropDrafts(identity: AgentArtifactIdentity): void {
    const key = artifactIdentityKey(identity);
    this.draftStores?.get(key)?.retire();
    this.draftStores?.delete(key);
    fs.rmSync(this.draftFile(key), { force: true });
  }
  /** A crash before rename can leave another copy next to the private draft file.
   * Only clean up this artifact's unchanged, ordinary, single-link temp files. */
  private async clearDraftTemps(identity: AgentArtifactIdentity): Promise<void> {
    const file = this.draftFile(artifactIdentityKey(identity));
    const dir = path.dirname(file);
    const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!parent) return;
    if (!parent.isDirectory()) throw new Error('agent-artifact:private-storage');
    const eligible = new Map<string, string>();
    let unreadable = false;
    await strandedTempFiles(file, () => { unreadable = true; }, {
      capture: (name, stat) => { if (stat.nlink === 1) eligible.set(name, cleanupFileIdentity(stat)); },
    });
    await verifyCleanupParent(dir, parent);
    for (const [name, expected] of eligible) {
      const removed = await removeCleanupFile(name, parent, { expected, requireSingleLink: true });
      if (!removed && fs.lstatSync(name, { throwIfNoEntry: false })) unreadable = true;
    }
    if (unreadable) throw new Error('agent-artifact:private-storage');
  }
  async mentionTargets(): Promise<AgentArtifactMentionTarget[]> {
    return listArtifactMentionTargets();
  }
  listComments(identity: AgentArtifactIdentity): AgentArtifactPin[] {
    return this.commentStore(identity).list();
  }
  private assertDeliverableTargets(routing: ResolvedCommentRouting): void {
    if (hasDeliverableTarget(routing)) return;
    if (routing.ambiguousNames.length > 0 || routing.targets.some(target => target.refusalReason === 'ambiguous_mention')) {
      throw new Error('agent-artifact:ambiguous');
    }
    throw new Error('agent-artifact:denied');
  }
  private deliveryFailureError(delivery: Awaited<ReturnType<typeof deliverArtifactComment>>): unknown {
    if (delivery.firstError !== undefined) return delivery.firstError;
    if (delivery.outcomes.some(outcome => outcome.status === 'waiting')) return new Error(AGENT_ARTIFACT_AGENT_WAITING);
    if (delivery.outcomes.some(outcome => outcome.status === 'ambiguous')) return new Error('agent-artifact:ambiguous');
    if (delivery.outcomes.some(outcome => outcome.status === 'refused')) return new Error('agent-artifact:denied');
    return new Error('agent-artifact:unavailable');
  }
  private withMobileIdempotency<T>(
    identity: AgentArtifactIdentity,
    clearGeneration: number,
    callerScope: string,
    kind: 'comment' | 'reply',
    threadId: string,
    clientRequestId: string | undefined,
    payloadDigest: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!clientRequestId) return run();
    const now = Date.now();
    const cache = this.mobileCommentIdempotency ??= new Map();
    for (const [k, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(k);
    }
    const artifactKey = artifactIdentityKey(identity);
    const key = JSON.stringify([artifactKey, clearGeneration, callerScope, kind, threadId, clientRequestId]);
    const existing = cache.get(key);
    if (existing) {
      if (existing.payloadDigest !== payloadDigest) {
        return Promise.reject(new Error('agent-artifact:version-mismatch'));
      }
      return existing.promise as Promise<T>;
    }
    if (cache.size >= 256) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    const promise = run().catch((error: unknown) => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
      throw error;
    });
    cache.set(key, { artifactKey, payloadDigest, expiresAt: now + 10 * 60_000, promise });
    return promise;
  }
  private clearMobileIdempotency(identity: AgentArtifactIdentity): void {
    const cache = this.mobileCommentIdempotency;
    if (!cache) return;
    const artifactKey = artifactIdentityKey(identity);
    for (const [key, entry] of cache) {
      if (entry.artifactKey === artifactKey) cache.delete(key);
    }
  }
  agentCommentsList(
    agentId: string,
    nonce: string,
    artifactId: string,
    options?: { threadId?: string; limit?: number; cursor?: string },
  ): { untrusted: true; content: string } {
    const identity = this.identity(artifactId), registration = agentRegistry.get(agentId);
    if (!registration || !nonce || registration.nonce !== nonce) throw new Error('agent-artifact:denied');
    const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `agent:${agentId}:${nonce}`);
    try {
      const isOwner = identity.agentId === agentId;
      const comments = this.commentStore(identity);
      const visible = comments.threadsForAgent(agentId, isOwner);
      if (!isOwner && visible.length === 0) throw new Error('agent-artifact:denied');

      const requestedThreadId = options?.threadId;
      let filtered = visible;
      if (requestedThreadId !== undefined) {
        if (typeof requestedThreadId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestedThreadId)) throw new Error('agent-artifact:comment');
        const single = visible.find(pin => pin.id === requestedThreadId);
        if (!single) throw new Error(isOwner ? 'agent-artifact:not-found' : 'agent-artifact:denied');
        filtered = [single];
      }

      const limit = options?.limit ?? 20;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('agent-artifact:bounds');

      let startIndex = 0;
      if (options?.cursor !== undefined) {
        if (typeof options.cursor !== 'string' || !/^[a-f0-9-]{36}$/.test(options.cursor)) throw new Error('agent-artifact:bounds');
        const idx = filtered.findIndex(pin => pin.id === options.cursor);
        if (idx < 0) throw new Error('agent-artifact:bounds');
        startIndex = idx + 1;
      }

      const store = this.store(identity);
      const versions = this.snapshots.versions(identity);
      const version = versions[versions.length - 1]?.version ?? 1;
      const fence: AgentArtifactFence = {
        ...identity,
        version,
        ownerWindow: 0,
        documentGeneration: 'agent-read',
        clearGeneration: store.clearGeneration,
        connectionGeneration: 'local',
        agentGeneration: nonce,
      };
      const tryFramePage = (page: AgentArtifactPin[], hasMore: boolean, truncatedReplies = false): string | null => {
        const nextCursor = hasMore && page.length > 0 ? page[page.length - 1].id : null;
        const body = {
          artifactId,
          threads: page,
          nextCursor,
          hasMore,
          totalCount: filtered.length,
          ...(truncatedReplies ? { truncatedReplies: true } : {}),
        };
        if (Buffer.byteLength(JSON.stringify(body)) > 450_000) return null;
        try {
          const framed = frameArtifactContent(fence, store.dataRevision, body);
          return Buffer.byteLength(framed) <= CAPS.envelopeBytes ? framed : null;
        } catch {
          // telemetry-exempt: oversized frame triggers bounded pagination shrink / reply trimming below.
          return null;
        }
      };

      let page = filtered.slice(startIndex, startIndex + limit);
      let hasMore = startIndex + page.length < filtered.length;
      let content = tryFramePage(page, hasMore);

      // Shrink page count while keeping progress if combined threads exceed the envelope budget.
      while (content === null && page.length > 1) {
        page = page.slice(0, Math.max(1, Math.floor(page.length / 2)));
        hasMore = startIndex + page.length < filtered.length;
        content = tryFramePage(page, hasMore);
      }

      // If a single thread's reply history alone exceeds the envelope budget, keep the newest replies that fit.
      if (content === null && page.length === 1 && page[0].replies && page[0].replies.length > 0) {
        let replies = [...page[0].replies];
        while (content === null && replies.length > 0) {
          replies = replies.slice(Math.max(1, Math.ceil(replies.length / 2)));
          page = [{ ...page[0], replies }];
          content = tryFramePage(page, hasMore, true);
        }
      }

      if (content === null) throw new Error('agent-artifact:bounds');
      return { untrusted: true, content };
    } finally { release(); }
  }
  async agentCommentReply(agentId: string, nonce: string, artifactId: string, threadId: string, message: string): Promise<{ artifactId: string; threadId: string; replyId: string; createdAt: number }> {
    const identity = this.identity(artifactId), registration = agentRegistry.get(agentId);
    if (!registration || !nonce || registration.nonce !== nonce) throw new Error('agent-artifact:denied');
    if (typeof message !== 'string' || !message.trim() || Buffer.byteLength(message, 'utf8') > AGENT_ARTIFACT_COMMENT_CAPS.bodyBytes) {
      throw new Error('agent-artifact:comment');
    }
    const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `agent:${agentId}:${nonce}`);
    try {
      const comments = this.commentStore(identity);
      const isOwner = identity.agentId === agentId;
      const pin = comments.get(threadId);
      if (!pin) throw new Error(isOwner ? 'agent-artifact:not-found' : 'agent-artifact:denied');
      if (!isOwner && !comments.humanMentionedOnThread(threadId, agentId)) throw new Error('agent-artifact:denied');
      const authorName = await resolveAgentDisplayName(agentId).catch(() => agentId.slice(0, 256));
      if (agentRegistry.get(agentId) !== registration || registration.nonce !== nonce) throw new Error('agent-artifact:denied');
      const reply = comments.addReply(threadId, {
        authorKind: 'agent',
        authorId: agentId,
        authorName,
        body: message,
      });
      return { artifactId, threadId, replyId: reply.id, createdAt: reply.createdAt };
    } finally { release(); }
  }
  agentData(agentId: string, nonce: string, artifactId: string, raw: unknown): unknown {
    const identity = this.identity(artifactId), registration = agentRegistry.get(agentId);
    if (!registration || !nonce || registration.nonce !== nonce || identity.agentId !== agentId) throw new Error('agent-artifact:denied');
    artifactOperation(raw);
    if (raw.op === 'subscribe' || raw.op === 'unsubscribe') throw new Error('agent-artifact:envelope');
    const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `agent:${agentId}:${nonce}`);
    try {
      const store = this.store(identity), result = store.operate(raw as AgentArtifactDataOperation, false);
      const versions = this.snapshots.versions(identity), version = versions[versions.length - 1].version;
      const content = frameArtifactContent({ ...identity, version, ownerWindow: 0, documentGeneration: 'agent-read', clearGeneration: store.clearGeneration, connectionGeneration: 'local', agentGeneration: nonce }, store.dataRevision, result);
      if (Buffer.byteLength(content) > CAPS.envelopeBytes) throw new Error('agent-artifact:bounds');
      if (raw.op === 'get') store.get(raw.key, true);
      return { untrusted: true, content };
    } finally { release(); }
  }
  /** From here on, a view opened while its agent slept closes when that agent's session ends or changes. */
  private tieToRunningAgent(view: View): void {
    const registration = agentRegistry.get(view.identity.agentId);
    if (registration?.nonce) { view.registration = registration; view.nonce = registration.nonce; }
  }
  private sameAgentSession(view: View): boolean {
    return !view.registration || agentRegistry.get(view.identity.agentId) === view.registration && view.registration.nonce === view.nonce;
  }
  private view(owner: WebContents, id: string): View {
    const view = this.views.get(id);
    if (!view || !view.ready || view.owner !== owner || owner.isDestroyed() || owner.mainFrame !== view.ownerFrame || view.sandbox.guest.isDestroyed() || !this.sameAgentSession(view)) throw new Error('agent-artifact:denied');
    return view;
  }
  private fence(view: View): AgentArtifactFence {
    this.view(view.owner, view.id);
    return { ...view.identity, ownerWindow: view.owner.id, version: view.version, documentGeneration: view.sandbox.documentGeneration, clearGeneration: view.data.clearGeneration, connectionGeneration: 'local', agentGeneration: view.openedAsleep ? '' : view.registration?.nonce ?? '' };
  }
  /** Opens a sealed version, whether or not the agent that published it is running. */
  async open(owner: WebContents, artifactId: string, version: number): Promise<{ view: string; documentGeneration: string; draftScope: string }> {
    if (this.clearing.has(artifactId)) throw new Error('agent-artifact:busy');
    const identity = this.identity(artifactId), live = agentRegistry.get(identity.agentId);
    const registration = live?.nonce ? live : undefined, nonce = registration?.nonce;
    const manifest = this.snapshots.versions(identity).find(row => row.version === version);
    if (!manifest) throw new Error('agent-artifact:unavailable');
    for (const old of [...this.views.values()]) if (old.owner === owner && old.identity.artifactId === artifactId) await this.close(owner, old.id);
    const store = this.store(identity), mountedClear = store.clearGeneration, id = randomUUID(), entries: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const entry of manifest.entries) {
      const resource = this.snapshots.openResource(identity, version, entry.name);
      try { entries.push({ name: entry.name, bytes: resource.read(0, CAPS.snapshotBytes) }); }
      finally { resource.close(); }
    }
    const sandbox = await openAgentArtifactSandbox({ owner, binding: { ...identity, immutableVersion: String(version), clearGeneration: store.clearGeneration }, entries, preload: this.preload,
      operate: async operation => {
        const live = this.views.get(id);
        if (!live || live.owner !== owner || owner.isDestroyed() || owner.mainFrame !== live.ownerFrame || !this.sameAgentSession(live) || store.clearGeneration !== mountedClear) throw new Error('agent-artifact:stale');
        const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `guest:${sandbox.guest.webContents.id}`);
        try {
          if (operation.op === 'subscribe' || operation.op === 'unsubscribe') return null;
          return store.operate(operation as AgentArtifactDataOperation, false, () => { if (this.views.get(id) !== live || store.clearGeneration !== mountedClear) throw new Error('agent-artifact:stale'); });
        } finally { release(); }
      } });
    const view: View = { id, owner, ownerFrame: owner.mainFrame, sandbox, identity, version, title: sanitizeEmbeddedPaths(manifest.title), data: store, registration, nonce, openedAsleep: !registration, remote: false, ready: false, mountedClear,
      stop: store.subscribe(delta => { if (this.views.get(id) === view) sandbox.notify(delta.dataRevision); }),
      theme: () => {
        if (sandbox.guest.isDestroyed()) return;
        const generation = sandbox.documentGeneration;
        void sandbox.guest.webContents.insertCSS(agentArtifactThemeCss(nativeTheme.shouldUseDarkColors), { cssOrigin: 'user' }).then(async key => {
          if (sandbox.guest.isDestroyed() || generation !== sandbox.documentGeneration) return;
          const old = view.css; view.css = key; if (old) await sandbox.guest.webContents.removeInsertedCSS(old);
        }).catch(() => {}); // telemetry-exempt: a retired document cannot accept theme bytes; no content is logged.
      } };
    if (!registration) this.tieToRunningAgent(view); // It may have woken while the sandbox was being made.
    this.views.set(id, view);
    nativeTheme.on('updated', view.theme);
    sandbox.guest.webContents.on('did-finish-load', view.theme);
    sandbox.guest.webContents.once('destroyed', () => { view.stop(); nativeTheme.off('updated', view.theme); this.views.delete(id); this.confirmations.invalidate(artifactId); });
    const checkOpening = () => {
      if (this.views.get(id) !== view || this.clearing.has(artifactId) || store.clearGeneration !== mountedClear ||
          !this.sameAgentSession(view)) throw new Error('agent-artifact:stale');
    };
    try {
      await sandbox.load();
      checkOpening();
      await sandbox.guest.webContents.executeJavaScriptInIsolatedWorld(AGENT_ARTIFACT_COMMENT_WORLD, [{ code: AGENT_ARTIFACT_ANCHOR_SCRIPT }]);
      checkOpening();
      view.ready = true;
    } catch (error) {
      if (this.views.get(id) === view) await this.close(owner, id);
      throw error;
    }
    // No artifact identity or grant is exposed. A replacement store starts a new scope,
    // even if deleting and recreating the artifact reset its generation to zero.
    let scope = this.draftScopes.get(store);
    if (!scope || scope.generation !== mountedClear) {
      scope = { generation: mountedClear, id: randomUUID() };
      this.draftScopes.set(store, scope);
    }
    return { view: id, documentGeneration: sandbox.documentGeneration, draftScope: scope.id };
  }
  setBounds(owner: WebContents, id: string, bounds: Electron.Rectangle | null): void {
    const view = this.view(owner, id);
    view.sandbox.setBounds(bounds);
    if (bounds) {
      view.positioned = true;
      view.width = bounds.width;
      view.height = bounds.height;
    }
  }
  status(owner: WebContents, id: string): AgentArtifactStatus {
    const { sandbox, data } = this.view(owner, id);
    return { dirty: data.dirty, hasRemoteUrls: sandbox.manifest.hasRemoteUrls, blockedRemoteRequests: sandbox.blockedRemoteRequests, documentGeneration: sandbox.documentGeneration };
  }
  /** Raster bytes come only from native capture, never from artifact HTML or guest IPC. */
  async frame(owner: WebContents, id: string, width: number, height: number): Promise<AgentArtifactFrame> {
    const view = this.view(owner, id), fence = JSON.stringify(this.fence(view));
    // A full-size native viewport can exceed the standalone raster budget. It
    // may only be captured at its existing size, never resized by frame IPC.
    const limit = view.positioned ? 4096 : 2048;
    if (![width, height].every(n => Number.isSafeInteger(n) && n >= 1 && n <= limit) || width * height > limit * limit / 2 ||
        (view.positioned && (width !== view.width || height !== view.height))) throw new Error('agent-artifact:bounds');
    if (view.capturing || view.capturedAt !== undefined && Date.now() - view.capturedAt < AGENT_ARTIFACT_CAPTURE_INTERVAL_MS) throw new Error('agent-artifact:busy');
    view.capturing = true;
    try {
      if (view.width !== width || view.height !== height) {
        view.sandbox.guest.setContentSize(width, height); view.width = width; view.height = height;
      }
      const image = await view.sandbox.guest.webContents.capturePage();
      if (JSON.stringify(this.fence(view)) !== fence || image.isEmpty()) throw new Error('agent-artifact:stale');
      // Keep CSS coordinates for anchors and the full native representation for display.
      const bytes = image.toPNG({ scaleFactor: Math.max(1, ...image.getScaleFactors()) });
      if (bytes.length > 8 * 1024 * 1024) throw new Error('agent-artifact:capture');
      return { image: 'data:image/png;base64,' + bytes.toString('base64'), width, height, dirty: view.data.dirty, dataRevision: view.data.dataRevision, clearGeneration: view.data.clearGeneration, documentGeneration: view.sandbox.documentGeneration };
    } finally { view.capturing = false; view.capturedAt = Date.now(); }
  }
  input(owner: WebContents, id: string, input: AgentArtifactInput): void {
    const view = this.view(owner, id), guest = view.sandbox.guest.webContents;
    if ('keyCode' in input && /^(?:Shift|Control|Alt|Meta|CapsLock|AltGraph|Fn|Dead|Unidentified)$/i.test(input.keyCode)) return;
    const release = agentArtifactRateBudget.enter(artifactIdentityKey(view.identity), `input:${owner.id}`);
    try {
      if (input.type === 'click' || input.type === 'wheel') {
        // Drop stale coordinates from a resize instead of clicking the wrong element.
        if (input.x >= (view.width ?? 0) || input.y >= (view.height ?? 0)) return;
        guest.focus();
        if (input.type === 'click') {
          guest.sendInputEvent({ type: 'mouseDown', x: input.x, y: input.y, button: 'left', clickCount: 1 });
          guest.sendInputEvent({ type: 'mouseUp', x: input.x, y: input.y, button: 'left', clickCount: 1 });
        } else guest.sendInputEvent({ type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY });
      } else {
        guest.focus();
        try { guest.sendInputEvent({ type: input.type, keyCode: input.keyCode, modifiers: input.modifiers }); }
        catch { // telemetry-exempt: Electron rejects unmapped platform keys. Never log key input.
          this.view(owner, id);
        }
      }
    } finally { release(); }
  }
  async close(owner: WebContents, id: string): Promise<void> {
    const view = this.views.get(id);
    if (!view || view.owner !== owner) throw new Error('agent-artifact:denied');
    this.views.delete(id); view.stop(); nativeTheme.off('updated', view.theme); this.confirmations.invalidate(view.identity.artifactId);
    await view.sandbox.close();
  }
  async consent(owner: WebContents, id: string, enabled: boolean): Promise<AgentArtifactConsent> {
    const pending = this.views.get(id);
    if (!enabled && pending && pending.owner === owner && !pending.ready) {
      // Revocation during a pending load closes the native guest immediately instead of waiting
      // for the document to become ready. Reopening always starts with consent off.
      await this.close(owner, id); return { enabled: false, version: pending.version, disclosure: AGENT_ARTIFACT_REMOTE_DISCLOSURE };
    }
    const view = this.view(owner, id);
    this.confirmations.invalidate(view.identity.artifactId); view.observation = undefined; view.remote = enabled; view.ready = false;
    await view.sandbox.load(enabled);
    if (this.views.get(id) !== view || owner.isDestroyed()) throw new Error('agent-artifact:stale');
    await view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld(AGENT_ARTIFACT_COMMENT_WORLD, [{ code: AGENT_ARTIFACT_ANCHOR_SCRIPT }]);
    view.ready = true;
    return { enabled, version: view.version, disclosure: AGENT_ARTIFACT_REMOTE_DISCLOSURE };
  }
  async observe(owner: WebContents, id: string, x: number, y: number): Promise<AgentArtifactObservation | null> {
    if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x > 8192 || y > 8192) throw new Error('agent-artifact:anchor');
    const view = this.view(owner, id), generation = view.sandbox.documentGeneration;
    const anchor = await this.observeAnchor(view, x, y);
    this.view(owner, id); if (view.sandbox.documentGeneration !== generation) throw new Error('agent-artifact:stale');
    if (anchor === null) return null;
    const observation = { token: randomUUID(), anchor, documentGeneration: generation };
    view.observation = observation; return JSON.parse(JSON.stringify(observation)) as AgentArtifactObservation;
  }
  private reviewFence(view: View) {
    const fence = this.fence(view), revision = view.data.dataRevision;
    const current = () => ({ fence: this.fence(view), revision: view.data.dataRevision });
    const beforeInput = () => {
      const live = current();
      if (JSON.stringify(live.fence) !== JSON.stringify(fence) || live.revision !== revision) throw new Error('agent-artifact:stale');
    };
    return { fence, revision, current, beforeInput };
  }
  async preview(owner: WebContents, id: string, comment?: { observationToken: string; comment: string; options?: AgentArtifactCommentOptions }) {
    const view = this.view(owner, id), review = this.reviewFence(view), { fence, revision, current, beforeInput } = review;
    if (comment) {
      if (!view.observation || view.observation.token !== comment.observationToken || view.observation.documentGeneration !== fence.documentGeneration) throw new Error('agent-artifact:stale');
      if (typeof comment.comment !== 'string' || Buffer.byteLength(comment.comment, 'utf8') > AGENT_ARTIFACT_COMMENT_CAPS.bodyBytes) throw new Error('agent-artifact:comment');
    } else if (!view.data.dirty) throw new Error('agent-artifact:clean');
    const reviewedAnchor = comment ? artifactAnchor(view.observation!.anchor) : undefined;
    const reviewedComment = comment?.comment;
    const reviewedOptions = comment?.options;
    const availableTargets: AgentArtifactMentionTarget[] = comment
      ? await this.mentionTargets().catch((): AgentArtifactMentionTarget[] => []) // telemetry-exempt: unavailable mention list safely falls back to owner routing.
      : [];
    const routing = comment
      ? resolveCommentRouting(reviewedComment!, view.identity.agentId, reviewedOptions, availableTargets)
      : undefined;
    if (routing) this.assertDeliverableTargets(routing);
    if (!comment) {
      return this.confirmations.preview('send-changes', fence, revision, view.data.diff(), current, async (payload) => {
        const runtime = getAgentRuntime(view.identity.agentId);
        if (!runtime?.isRunning()) throw new Error('agent-artifact:unavailable');
        // A confirmed message is never an answer to a terminal prompt.
        const source = runtime.kind === 'pty' ? 'system' : 'user';
        await deliverWithRuntime(runtime, payload, { asleep: 'refuse', busy: 'send', options: { source }, beforeInput }, () => new Error('agent-artifact:unavailable')).catch((error: unknown) => {
          throw isAgentWaitingError(error) ? new Error(AGENT_ARTIFACT_AGENT_WAITING) : error;
        });
      });
    }
    const picture = await this.captureCommentPicture(view, reviewedAnchor!, () => {
      beforeInput();
      if (view.observation?.token !== comment.observationToken) throw new Error('agent-artifact:stale');
    });
    return this.reviewNewComment(view, review, {
      anchor: reviewedAnchor!, comment: reviewedComment!, routing: routing!, picture,
      observationToken: comment.observationToken, authorName: reviewedOptions?.authorName,
    }, sendTyped);
  }
  /** The one confirmation for a new comment, whether it was just typed or kept as a draft. */
  private reviewNewComment(
    view: View,
    { fence, revision, current, beforeInput }: ReturnType<AgentArtifactManager['reviewFence']>,
    { threadId = randomUUID(), anchor, comment, routing, picture, observationToken, authorName }: { threadId?: string; anchor: AgentArtifactAnchor; comment: string; routing: ResolvedCommentRouting; picture?: Buffer; observationToken?: string; authorName?: string },
    send: CommentSend,
  ) {
    const image = picture && 'data:image/png;base64,' + picture.toString('base64');
    const reviewed = prepareArtifactComment(fence, revision, view.title, comment, {
      artifactId: view.identity.artifactId,
      version: view.version,
      threadId,
      ...(observationToken !== undefined && { observationToken }),
      anchor,
      mentions: routing.recordedMentions,
    }, image);
    const confirmation = this.confirmations.review('comment', fence, revision, reviewed.payload, current, payload => send(async deliver => {
      // Save-before-deliver: validate fence/clearGeneration and persist synchronously BEFORE messaging/waking agents.
      this.assertDeliverableTargets(routing);
      beforeInput();
      const savedClearGeneration = view.data.clearGeneration;
      const comments = this.commentStore(view.identity);
      // A draft sent again keeps the comment it already has.
      const existed = comments.revise(threadId, undefined, comment, routing.recordedMentions);
      if (!existed) comments.add(view.version, anchor, comment, {
        id: threadId,
        authorName: authorName?.trim() || undefined,
        mentions: routing.recordedMentions,
      });
      const undo = () => { if (!existed && view.data.clearGeneration === savedClearGeneration) comments.removePinIfUnmodified(threadId); };
      const delivery = await deliver({ payload, comment: { ...reviewed, picture }, targets: routing.targets, beforeInput }, undo);
      if (delivery.deliveredCount === 0 && delivery.unconfirmedCount === 0) {
        undo();
        throw this.deliveryFailureError(delivery);
      }
      return { threadId, deliveries: delivery.outcomes };
    }));
    return { ...confirmation, ...(image && { image }), imageOmission: reviewed.imageOmission };
  }
  /** Finds a stored spot in the live document, and pictures it only if it holds still. */
  private async pictureSpot(view: View, stored: AgentArtifactAnchor, beforeInput: () => void, check: () => void): Promise<{ anchor: AgentArtifactAnchor; picture?: Buffer }> {
    let picture: Buffer | undefined;
    let anchor = stored;
    try {
      // Insert only bounded numeric data into the fixed isolated-world call.
      const { selector, textQuote } = artifactAnchor(anchor);
      const code = `globalThis.__chArtifactReplyAnchor(${JSON.stringify(artifactCodePoints(selector))},${JSON.stringify(artifactCodePoints(textQuote))})`;
      const lookup = async () => {
        const observed = await view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld(
          AGENT_ARTIFACT_COMMENT_WORLD, [{ code }],
        ) as AgentArtifactAnchor | null;
        beforeInput();
        check();
        const match = observed && artifactAnchor(observed);
        return match?.selector === selector && match.textQuote === stored.textQuote ? match : null;
      };
      const match = await lookup();
      if (match?.rect.width && match.rect.height) {
        const captured = await this.captureCommentPicture(view, match, beforeInput);
        const after = await lookup();
        if (after && JSON.stringify(after.rect) === JSON.stringify(match.rect)) picture = captured;
        anchor = match;
      }
    } catch {
      // telemetry-exempt: a comment can proceed without its optional crop if the review is still current.
      beforeInput();
    }
    return { anchor, picture };
  }
  async previewReply(owner: WebContents, id: string, threadId: string, comment: string, options?: AgentArtifactCommentOptions) {
    const view = this.view(owner, id), review = this.reviewFence(view);
    const existing = this.commentStore(view.identity).get(threadId);
    if (!existing) throw new Error('agent-artifact:not-found');
    if (typeof comment !== 'string' || !comment.trim() || Buffer.byteLength(comment, 'utf8') > AGENT_ARTIFACT_COMMENT_CAPS.bodyBytes) {
      throw new Error('agent-artifact:comment');
    }
    if ((existing.replies?.length ?? 0) >= AGENT_ARTIFACT_COMMENT_CAPS.repliesPerThread) {
      throw new Error('agent-artifact:comment-budget');
    }
    const availableTargets = await this.mentionTargets().catch((): AgentArtifactMentionTarget[] => []); // telemetry-exempt: unavailable mention list safely falls back to owner routing.
    const routing = resolveCommentRouting(comment, view.identity.agentId, options, availableTargets);
    this.assertDeliverableTargets(routing);
    return this.reviewThreadReply(view, review, { existing, comment, routing, authorName: options?.authorName }, sendTyped);
  }
  /** The one confirmation for a reply, bound to the thread it was written on. */
  private async reviewThreadReply(
    view: View,
    { fence, revision, current, beforeInput }: ReturnType<AgentArtifactManager['reviewFence']>,
    { replyId = randomUUID(), existing, comment, routing, authorName }: { replyId?: string; existing: AgentArtifactPin; comment: string; routing: ResolvedCommentRouting; authorName?: string },
    send: CommentSend,
    check: () => void = () => {},
  ) {
    const comments = this.commentStore(view.identity);
    const checkThread = () => {
      const live = comments.get(existing.id);
      if (!live || live.detached !== existing.detached || live.anchor.selector !== existing.anchor.selector ||
          live.anchor.textQuote !== existing.anchor.textQuote) {
        throw new Error('agent-artifact:stale');
      }
    };
    const spot: { anchor: AgentArtifactAnchor; picture?: Buffer } = existing.detached
      ? { anchor: existing.anchor }
      : await this.pictureSpot(view, existing.anchor, beforeInput, () => { checkThread(); check(); });
    const { anchor, picture } = spot;
    beforeInput();
    checkThread();
    check();
    const image = picture && 'data:image/png;base64,' + picture.toString('base64');
    const reviewed = prepareArtifactComment(fence, revision, view.title, comment, {
      artifactId: view.identity.artifactId,
      version: view.version,
      threadId: existing.id,
      replyId,
      anchor,
      mentions: routing.recordedMentions,
    }, image);
    const confirmation = this.confirmations.review('comment', fence, revision, reviewed.payload, current, payload => send(async deliver => {
      this.assertDeliverableTargets(routing);
      beforeInput();
      const savedClearGeneration = view.data.clearGeneration;
      checkThread();
      const existed = comments.revise(existing.id, replyId, comment, routing.recordedMentions);
      if (!existed) comments.addReply(existing.id, {
        id: replyId,
        authorKind: 'user',
        authorName: authorName?.trim() || 'User',
        body: comment,
        mentions: routing.recordedMentions,
      });
      const undo = () => { if (!existed && view.data.clearGeneration === savedClearGeneration) comments.removeReply(existing.id, replyId); };
      const delivery = await deliver({ payload, comment: { ...reviewed, picture }, targets: routing.targets, beforeInput }, undo);
      if (delivery.deliveredCount === 0 && delivery.unconfirmedCount === 0) {
        undo();
        throw this.deliveryFailureError(delivery);
      }
      return { threadId: existing.id, replyId, deliveries: delivery.outcomes };
    }));
    return { ...confirmation, ...(image && { image }), imageOmission: reviewed.imageOmission };
  }
  /** Drafts are the person's at this desktop: an owned view opened since the last Clear, and no other route. */
  private draftView(owner: WebContents, id: string): View {
    const view = this.view(owner, id);
    if (this.clearing.has(view.identity.artifactId)) throw new Error('agent-artifact:busy');
    if (view.data.clearGeneration !== view.mountedClear) throw new Error('agent-artifact:stale');
    return view;
  }
  /** Every version's drafts for this artifact. */
  drafts(owner: WebContents, id: string): AgentArtifactDraft[] {
    return this.draftStore(this.draftView(owner, id).identity).list();
  }
  /** A new draft takes its spot from this view's observation or an existing thread, never from the caller. */
  saveDraft(owner: WebContents, id: string, input: AgentArtifactDraftWrite): AgentArtifactDraft {
    const view = this.draftView(owner, id), drafts = this.draftStore(view.identity);
    if (!input || typeof input !== 'object') throw new Error('agent-artifact:envelope');
    const { text, picks, assignToDispatcher, ...rest } = input as AgentArtifactDraftBody & Partial<Record<'observationToken' | 'threadId' | 'id' | 'revision', string>>;
    const body = { text, picks, assignToDispatcher }, target = Object.keys(rest).sort().join(',');
    if (target === 'id,revision') return drafts.update(rest.id!, rest.revision!, view.version, body);
    if (target === 'observationToken') {
      const observation = view.observation;
      if (!observation || observation.token !== rest.observationToken || observation.documentGeneration !== view.sandbox.documentGeneration) throw new Error('agent-artifact:stale');
      return drafts.add(view.version, artifactAnchor(observation.anchor), body);
    }
    if (target === 'threadId') {
      const thread = this.commentStore(view.identity).get(rest.threadId!);
      if (!thread) throw new Error('agent-artifact:not-found');
      return drafts.add(view.version, thread.anchor, body, thread.id);
    }
    throw new Error('agent-artifact:envelope');
  }
  removeDraft(owner: WebContents, id: string, draftId: string, revision: string): void {
    const view = this.draftView(owner, id);
    this.draftStore(view.identity).remove(draftId, revision, view.version);
  }
  /** Live recipients for a draft. Refuses rather than sending to fewer or other agents than it names. */
  private async draftRouting(ownerAgentId: string, draft: AgentArtifactDraft) {
    const available = await this.mentionTargets();
    const named = (agentId: string) => available.find(target => target.agentId === agentId);
    if (draft.picks.some(pick => named(pick.agentId)?.name.trim().toLowerCase() !== pick.name.toLowerCase()) ||
        draft.assignToDispatcher && !available.some(target => target.kind === 'dispatcher')) throw new Error('agent-artifact:recipients');
    const routing = resolveCommentRouting(draft.text, ownerAgentId, {
      mentions: [...new Set(draft.picks.map(pick => pick.agentId))], assignToDispatcher: draft.assignToDispatcher,
    }, available);
    if (routing.targets.some(target => target.refusalReason === 'ambiguous_mention')) throw new Error('agent-artifact:ambiguous');
    if (routing.targets.some(target => target.remote || target.refusalReason)) throw new Error('agent-artifact:denied');
    const labels = await Promise.all(routing.targets.map(async ({ agentId }) => {
      const target = named(agentId);
      if (!target) return resolveAgentDisplayName(agentId);
      return target.projectName ? `${target.name} (${target.projectName})` : target.name;
    }));
    return { routing, labels, signature: JSON.stringify(routing.targets.map((target, i) => [target.agentId, target.kind, labels[i]])) };
  }
  /** Reviews one draft as it is saved now. Its picture is taken again; none is ever stored. */
  async previewDraft(owner: WebContents, id: string, draftId: string, revision: string): Promise<AgentArtifactConfirmation> {
    const view = this.draftView(owner, id), review = this.reviewFence(view);
    const drafts = this.draftStore(view.identity);
    const draft = drafts.exact(draftId, revision, view.version);
    if (!draft.text.trim()) throw new Error('agent-artifact:comment');
    const unchanged = () => { drafts.exact(draft.id, draft.revision, view.version); };
    const thread = draft.threadId === undefined ? undefined : this.commentStore(view.identity).get(draft.threadId);
    if (draft.threadId !== undefined && !thread) throw new Error('agent-artifact:not-found');
    const replyId = draft.sent?.replyId ?? randomUUID(), newThreadId = draft.sent?.threadId ?? randomUUID();
    if ((thread?.replies?.length ?? 0) >= AGENT_ARTIFACT_COMMENT_CAPS.repliesPerThread && !thread?.replies?.some(reply => reply.id === replyId)) throw new Error('agent-artifact:comment-budget');
    const reviewed = await this.draftRouting(view.identity.agentId, draft);
    // Whoever confirmed these very words is not sent them again.
    const done = new Set(confirmedAsIs(draft)), left = reviewed.routing.targets.map(target => !done.has(target.agentId));
    const resend = done.size > 0 && left.includes(true);
    const routing = resend ? { ...reviewed.routing, targets: reviewed.routing.targets.filter((_, i) => left[i]) } : reviewed.routing;
    const labels = resend ? reviewed.labels.filter((_, i) => left[i]) : reviewed.labels;
    review.beforeInput();
    unchanged();
    const send: CommentSend = async run => {
      // Resolved again: a rename, removal or new namesake since the review sends nothing.
      if ((await this.draftRouting(view.identity.agentId, draft)).signature !== reviewed.signature) throw new Error('agent-artifact:recipients');
      review.beforeInput();
      const settle = drafts.claim(draft.id, draft.revision, view.version, thread ? { threadId: thread.id, replyId } : { threadId: newThreadId });
      const receipts = new DraftReceipts(resend ? [...done] : [], settle);
      try {
        return await run(async (request, undo) => {
          receipts.sending(undo);
          const delivery = await deliverArtifactComment({ ...request, onReceipt: receipts.report });
          return { ...delivery, outcomes: receipts.delivered(delivery.outcomes) };
        });
      } finally { receipts.finish(); }
    };
    if (thread) {
      const confirmation = await this.reviewThreadReply(view, review, { replyId, existing: thread, comment: draft.text, routing }, send, unchanged);
      return { ...confirmation, draftRecipients: labels };
    }
    const { anchor, picture } = await this.pictureSpot(view, draft.anchor, review.beforeInput, unchanged);
    review.beforeInput();
    unchanged();
    const confirmation = this.reviewNewComment(view, review, { threadId: newThreadId, anchor, comment: draft.text, routing, picture }, send);
    return { ...confirmation, draftRecipients: labels };
  }
  private async observeAnchor(view: View, x: number, y: number): Promise<AgentArtifactAnchor | null> {
    const observed = await view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld(AGENT_ARTIFACT_COMMENT_WORLD, [{ code: `globalThis.__chArtifactObserve(${x},${y})` }]) as AgentArtifactAnchor | null;
    return observed && artifactAnchor(observed);
  }
  private async captureCommentPicture(view: View, anchor: AgentArtifactAnchor, beforeCapture: () => void): Promise<Buffer> {
    const bytes = await captureArtifactComment(view.sandbox.guest.webContents, anchor.rect, beforeCapture);
    const picture = nativeImage.createFromBuffer(bytes).resize({ width: 240, height: 180 }).toPNG();
    if (!picture.length) throw new Error('agent-artifact:capture');
    return picture;
  }
  async submitMobileComment(
    identity: AgentArtifactIdentity,
    input: { version: number; anchor: AgentArtifactAnchor; comment: string; options?: AgentArtifactCommentOptions; clientRequestId?: string; callerScope?: string },
    authorized: () => void,
  ): Promise<{ comment: AgentArtifactPin; deliveries: ArtifactDeliveryOutcome[] }> {
    authorized();
    const store = this.store(identity);
    const savedClearGeneration = store.clearGeneration;
    const callerScope = input.callerScope ?? 'mobile';
    const payloadDigest = createHash('sha256').update(JSON.stringify({
      version: input.version,
      anchor: input.anchor,
      comment: input.comment,
      mentions: input.options?.mentions ?? null,
      assignToDispatcher: input.options?.assignToDispatcher ?? false,
      authorName: input.options?.authorName ?? null,
    })).digest('hex');
    return this.withMobileIdempotency(identity, savedClearGeneration, callerScope, 'comment', '', input.clientRequestId, payloadDigest, async () => {
      authorized();
      if (typeof input.comment !== 'string' || !input.comment.trim() || Buffer.byteLength(input.comment, 'utf8') > AGENT_ARTIFACT_COMMENT_CAPS.bodyBytes) {
        throw new Error('agent-artifact:comment');
      }
      const safeAnchor = artifactAnchor(input.anchor);
      const availableTargets = await this.mentionTargets().catch((): AgentArtifactMentionTarget[] => []); // telemetry-exempt: unavailable mention list safely falls back to owner routing.
      authorized();
      const routing = resolveCommentRouting(input.comment, identity.agentId, input.options, availableTargets);
      this.assertDeliverableTargets(routing);
      const threadId = randomUUID();
      const title = this.snapshots.versions(identity).find(row => row.version === input.version)?.title ?? '';
      const reviewed = prepareArtifactComment(
        { ...identity, version: input.version, ownerWindow: 0, documentGeneration: 'mobile-comment', clearGeneration: store.clearGeneration, connectionGeneration: 'mobile', agentGeneration: '' },
        store.dataRevision, sanitizeEmbeddedPaths(title), input.comment,
        {
          artifactId: identity.artifactId,
          version: input.version,
          threadId,
          anchor: safeAnchor,
          mentions: routing.recordedMentions,
        },
        undefined, COMMENT_IMAGE_OMITTED,
      );
      // Save-before-deliver: enforce caps, disk budget, and clearGeneration synchronously before messaging/waking agents.
      authorized();
      const comments = this.commentStore(identity);
      const pin = comments.add(input.version, safeAnchor, input.comment, {
        id: threadId,
        authorName: input.options?.authorName?.trim() || 'Mobile',
        mentions: routing.recordedMentions,
      });
      const delivery = await deliverArtifactComment({ payload: reviewed.payload, comment: reviewed, targets: routing.targets, beforeInput: authorized });
      if (delivery.deliveredCount === 0 && delivery.unconfirmedCount === 0) {
        if (store.clearGeneration === savedClearGeneration) {
          comments.removePinIfUnmodified(threadId);
        }
        throw this.deliveryFailureError(delivery);
      }
      return { comment: pin, deliveries: delivery.outcomes };
    });
  }
  async submitMobileReply(
    identity: AgentArtifactIdentity,
    threadId: string,
    input: { comment: string; options?: AgentArtifactCommentOptions; clientRequestId?: string; callerScope?: string },
    authorized: () => void,
  ): Promise<{ reply: AgentArtifactCommentReply; deliveries: ArtifactDeliveryOutcome[] }> {
    authorized();
    const store = this.store(identity);
    const savedClearGeneration = store.clearGeneration;
    const callerScope = input.callerScope ?? 'mobile';
    const payloadDigest = createHash('sha256').update(JSON.stringify({
      threadId,
      comment: input.comment,
      mentions: input.options?.mentions ?? null,
      assignToDispatcher: input.options?.assignToDispatcher ?? false,
      authorName: input.options?.authorName ?? null,
    })).digest('hex');
    return this.withMobileIdempotency(identity, savedClearGeneration, callerScope, 'reply', threadId, input.clientRequestId, payloadDigest, async () => {
      authorized();
      const comments = this.commentStore(identity);
      const existing = comments.get(threadId);
      if (!existing) throw new Error('agent-artifact:not-found');
      if (typeof input.comment !== 'string' || !input.comment.trim() || Buffer.byteLength(input.comment, 'utf8') > AGENT_ARTIFACT_COMMENT_CAPS.bodyBytes) {
        throw new Error('agent-artifact:comment');
      }
      if ((existing.replies?.length ?? 0) >= AGENT_ARTIFACT_COMMENT_CAPS.repliesPerThread) {
        throw new Error('agent-artifact:comment-budget');
      }
      const availableTargets = await this.mentionTargets().catch((): AgentArtifactMentionTarget[] => []); // telemetry-exempt: unavailable mention list safely falls back to owner routing.
      authorized();
      const routing = resolveCommentRouting(input.comment, identity.agentId, input.options, availableTargets);
      this.assertDeliverableTargets(routing);
      const replyId = randomUUID();
      const title = this.snapshots.versions(identity).find(row => row.version === existing.version)?.title ?? '';
      const reviewed = prepareArtifactComment(
        { ...identity, version: existing.version, ownerWindow: 0, documentGeneration: 'mobile-reply', clearGeneration: store.clearGeneration, connectionGeneration: 'mobile', agentGeneration: '' },
        store.dataRevision, sanitizeEmbeddedPaths(title), input.comment,
        {
          artifactId: identity.artifactId,
          version: existing.version,
          threadId: existing.id,
          replyId,
          anchor: existing.anchor,
          mentions: routing.recordedMentions,
        },
        undefined, COMMENT_IMAGE_OMITTED,
      );
      authorized();
      const reply = comments.addReply(existing.id, {
        id: replyId,
        authorKind: 'user',
        authorName: input.options?.authorName?.trim() || 'Mobile',
        body: input.comment,
        mentions: routing.recordedMentions,
      });
      const delivery = await deliverArtifactComment({ payload: reviewed.payload, comment: reviewed, targets: routing.targets, beforeInput: authorized });
      if (delivery.deliveredCount === 0 && delivery.unconfirmedCount === 0) {
        if (store.clearGeneration === savedClearGeneration) {
          comments.removeReply(existing.id, replyId);
        }
        throw this.deliveryFailureError(delivery);
      }
      return { reply, deliveries: delivery.outcomes };
    });
  }
  async pins(owner: WebContents, id: string): Promise<AgentArtifactPin[]> {
    const view = this.view(owner, id), generation = view.sandbox.documentGeneration;
    const comments = this.commentStore(view.identity);
    const pins = comments.list();
    // One group per selector, so pins on repeated rows share a scan and resolve by their own quote.
    const groups = new Map<string, Set<string>>();
    for (const { anchor } of pins) groups.set(anchor.selector, (groups.get(anchor.selector) ?? new Set<string>()).add(anchor.textQuote));
    const selectors = [...groups.keys()];
    const request = Array.from(groups, ([selector, quotes]) => [artifactCodePoints(selector), Array.from(quotes, artifactCodePoints)]);
    const candidates = await view.sandbox.guest.webContents.executeJavaScriptInIsolatedWorld(
      AGENT_ARTIFACT_COMMENT_WORLD, [{ code: `globalThis.__chArtifactAnchors(${JSON.stringify(request)})` }],
    ) as { exact?: unknown; missing?: unknown; general?: unknown } | null;
    this.view(owner, id);
    if (generation !== view.sandbox.documentGeneration || !Array.isArray(candidates?.exact) ||
        !Array.isArray(candidates.missing) || !Array.isArray(candidates.general) || candidates.exact.length > pins.length ||
        candidates.missing.length > selectors.length || candidates.general.length > ARTIFACT_ANCHOR_SCAN_CAP) throw new Error('agent-artifact:stale');
    const requested = new Set(pins.map(pin => artifactAnchorKey(pin.anchor)));
    const exact = new Map<string, AgentArtifactAnchor>();
    for (const candidate of candidates.exact) {
      const anchor = artifactAnchor(candidate as AgentArtifactAnchor), key = artifactAnchorKey(anchor);
      if (!requested.has(key) || exact.has(key)) throw new Error('agent-artifact:stale');
      exact.set(key, anchor);
    }
    const missing = new Set<string>();
    for (const index of candidates.missing) {
      const selector = typeof index === 'number' ? selectors[index] : undefined;
      if (selector === undefined || missing.has(selector)) throw new Error('agent-artifact:stale');
      missing.add(selector);
    }
    // Polls can overlap pin creation or another refresh. Only apply observations
    // to the anchors that were current when the lookup started.
    const current = comments.list();
    const anchorState = (items: AgentArtifactPin[]) => JSON.stringify(items.map(({ id, anchor, detached }) => [id, anchor, detached]));
    if (anchorState(current) !== anchorState(pins)) return current;
    return comments.reanchor(view.version, candidates.general.map(candidate => artifactAnchor(candidate as AgentArtifactAnchor)), { exact, missing });
  }
  storage(): AgentArtifactStorageRow[] {
    return this.list().map(row => ({ ...row, versions: [...row.versions], snapshotBytes: this.snapshots.versions(row).reduce((sum, version) => sum + version.bytes, 0), dataBytes: this.store(row).bytes, commentBytes: this.commentStore(row).bytes, draftBytes: fs.lstatSync(this.draftFile(artifactIdentityKey(row)), { throwIfNoEntry: false })?.size ?? 0, clearGeneration: this.store(row).clearGeneration }));
  }
  async clear(artifactId: string): Promise<void> {
    const identity = this.identity(artifactId);
    if (this.clearing.has(artifactId)) throw new Error('agent-artifact:busy');
    this.clearing.add(artifactId);
    try {
      this.confirmations.invalidate(artifactId);
      this.clearMobileIdempotency(identity);
      // Publish Clear before awaited native teardown; every mounted data closure and Annex lease
      // immediately sees the new generation, including guests whose opening load is in flight.
      this.store(identity).clear();
      try { this.commentStore(identity).clear(); }
      finally { this.dropDrafts(identity); }
      for (const view of [...this.views.values()]) if (view.identity.artifactId === artifactId) await this.close(view.owner, view.id);
      await this.clearDraftTemps(identity);
    } finally { this.clearing.delete(artifactId); }
  }
  async deleteSnapshots(artifactId: string): Promise<void> {
    const identity = this.identity(artifactId);
    await this.clear(artifactId);
    const previous = this.publicSummary(identity);
    this.snapshots.delete(identity);
    if (previous) this.changed(identity, 'deleted', previous);
    const key = artifactIdentityKey(identity);
    for (const prefix of ['data', 'comments']) { const file = path.join(this.snapshots.root, `${prefix}-${key}.json`); if (fs.existsSync(file)) fs.unlinkSync(file); }
    this.data.delete(key); this.comments.delete(key);
  }
  /** Paired desktop route admission derives project/agent from the host's sealed identity. */
  remoteIdentity(agentId: string, artifactId: string): AgentArtifactIdentity {
    const identity = this.identity(artifactId);
    if (identity.agentId !== agentId || !agentRegistry.get(agentId)) throw new Error('agent-artifact:denied');
    return identity;
  }
  remoteAdmission(agentId: string, artifactId: string): { identity: AgentArtifactIdentity; current(): void } {
    const identity = this.remoteIdentity(agentId, artifactId), registration = agentRegistry.get(agentId)!, nonce = registration.nonce;
    return { identity, current: () => {
      if (agentRegistry.get(agentId) !== registration || registration.nonce !== nonce || this.clearing.has(artifactId)) throw new Error('agent-artifact:retired');
      this.remoteIdentity(agentId, artifactId);
    } };
  }
}
let manager: AgentArtifactManager | undefined;
export function agentArtifactManager(): AgentArtifactManager;
export function agentArtifactManager(mode: 'existing'): AgentArtifactManager | undefined;
export function agentArtifactManager(mode?: 'existing'): AgentArtifactManager | undefined {
  if (!manager) {
    const base = getBaseDirPath();
    // Browsing an unused host must not initialize storage or mint a host ID.
    if (mode === 'existing' && !fs.existsSync(path.join(base, 'agent-artifacts', 'host.json'))) return undefined;
    manager = new AgentArtifactManager(base, path.join(__dirname, 'agent-artifact-data.js'));
  }
  return manager;
}
