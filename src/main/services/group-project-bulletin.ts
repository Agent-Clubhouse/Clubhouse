/**
 * BulletinBoard — per-project message board with topic-based organization.
 * Supports posting, digest, topic reading, automatic pruning, topic protection,
 * configurable retention limits, and message/topic deletion.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { BulletinMessage, TopicDigest, DigestSince } from '../../shared/group-project-types';
import { isValidPostId } from '../../shared/group-project-identity';
import { appLog } from './log-service';
import { persist } from '../telemetry/persist';
import { tel } from '../telemetry/facade';
import { ATTR } from '../../shared/telemetry/attributes';
import { replaceFile } from './settings-store';
import { bulletinPath, groupProjectDir } from './group-project-paths';
import { StaleAnswerError } from './group-project-json-file';
import { currentGroupWriteScope, groupWritePrecondition, beforeGroupWriteEffect } from './group-project-write-authority';

type BulletinPostResult = Parameters<typeof ATTR.bulletinPostResult>[0];

/** Counted for every post, MCP or UI (spec §12 H8; P0 while #1830 is open). */
function recordBulletinPost(result: BulletinPostResult): void {
  tel.count('clubhouse.group.bulletin.posts', 1, [ATTR.bulletinPostResult(result)]);
}

/** Default max message body size in bytes. */
const MAX_BODY_BYTES = 100 * 1024;
/** Default max messages per topic before pruning. */
const DEFAULT_MAX_PER_TOPIC = 100;
/** Default max unprotected messages per board before global pruning. */
const DEFAULT_MAX_TOTAL = 500;

const FLUSH_DELAY_MS = 500;

async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Canonicalize a channel/topic name for storage and lookup. Channel names are
 * case-insensitive — `inbox-My-Agent` and `inbox-my-agent` are the same channel —
 * so an agent posting with one casing and reading with another must converge on a
 * single key. Lowercasing (plus surrounding-whitespace trim) mirrors the
 * normalization already applied by `inboxChannelName()`, and is idempotent and
 * safe for the already-lowercase reserved channels (`general`, `control`).
 */
export function normalizeChannelName(topic: string): string {
  return topic.trim().toLowerCase();
}

interface BulletinData {
  topics: Record<string, BulletinMessage[]>;
  protectedTopics?: string[];
  /** Inbox channel -> the member address it belongs to (#3356, #1646). */
  inboxOwners?: Record<string, string>;
}

/**
 * Normalize a `since` argument into a lookup usable per topic: either a single
 * cutoff applied everywhere, or a Map keyed by canonical channel name.
 *
 * A Map (not a plain object) so a channel named `toString` or `__proto__`
 * cannot pick up an inherited prototype member as its cutoff. Keys are
 * canonicalized because channel names are case-insensitive.
 */
function buildSinceLookup(since: DigestSince | undefined): string | Map<string, string> | null {
  if (!since) return null;
  if (typeof since === 'string') return since;
  const lookup = new Map<string, string>();
  for (const [topic, iso] of Object.entries(since)) {
    if (typeof iso === 'string' && iso) lookup.set(normalizeChannelName(topic), iso);
  }
  return lookup;
}

/**
 * Resolve the unread cutoff for a topic. Returns 0 (meaning "everything is
 * unread") when there is no usable timestamp for that topic.
 */
function resolveSince(lookup: string | Map<string, string> | null, topic: string): number {
  if (!lookup) return 0;
  const iso = typeof lookup === 'string' ? lookup : lookup.get(topic);
  if (!iso) return 0;
  const time = new Date(iso).getTime();
  return Number.isNaN(time) ? 0 : time;
}

// This capability is module-private: public postMessage callers cannot choose provenance.
const POST_HOUSEKEEPING = Symbol('postHousekeeping');
const PROJECT_CHANNEL_BODIES = {
  general: 'general — broad announcements and introductions. Keep traffic low; prefer scoped work channels for focused coordination.',
  control: 'control — coordination channel. Use it to point other agents at specific work channels (e.g. "follow #fix-login-bug").',
};
const INBOX_BODY_SUFFIX = '. Other agents post here for direct, async messages. New posts send notices; read this channel when notified.';

/** Recognize only an unmarked first seed on a protected legacy channel. Never rewrite its sender. */
function markLegacyHousekeeping(topics: Map<string, BulletinMessage[]>, protectedTopics: Set<string>): boolean {
  let changed = false;
  for (const [topic, messages] of topics) {
    const first = messages[0];
    if (!protectedTopics.has(topic) || !first || first.housekeeping !== undefined || first.sender !== 'system' || first.senderAddress || typeof first.body !== 'string') continue;
    const projectSeed = (topic === 'general' || topic === 'control') && first.body === PROJECT_CHANNEL_BODIES[topic];
    const inboxName = first.body.startsWith('Inbox channel for ') && first.body.endsWith(INBOX_BODY_SUFFIX)
      ? first.body.slice('Inbox channel for '.length, -INBOX_BODY_SUFFIX.length) : undefined;
    const base = inboxName !== undefined ? inboxChannelName(inboxName) : undefined;
    const inboxSeed = base !== undefined && (topic === base || topic.startsWith(`${base}-`));
    if (projectSeed || inboxSeed) {
      messages[0] = { ...first, housekeeping: true };
      changed = true;
    }
  }
  return changed;
}

class BulletinBoard {
  private projectId: string;
  private topics = new Map<string, BulletinMessage[]>();
  private protectedTopics = new Set<string>();
  private inboxOwners = new Map<string, string>();
  /** Raw invalid-id messages preserved per topic on load so later flushes never delete persisted data. */
  private preservedInvalidMessages = new Map<string, unknown[]>();
  private pendingProtectionChanges = new Map<string, boolean>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private dirty = false;
  private revision = 0;
  /** A board made again (deleted and recreated, or reset) never matches a witness taken from an earlier one. */
  private readonly instance = randomBytes(8).toString('hex');
  private creationPrecondition?: import('./settings-store').SettingsCommitPrecondition;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFlush: Promise<void> | null = null;

  /** Configurable limits — set via setLimits(), default to module constants. */
  private maxPerTopic = DEFAULT_MAX_PER_TOPIC;
  private maxTotal = DEFAULT_MAX_TOTAL;

  constructor(projectId: string) {
    this.projectId = projectId;
  }

  /** Override the per-topic and total message limits for this board. */
  setLimits(maxPerTopic: number, maxTotal: number): void {
    this.maxPerTopic = maxPerTopic;
    this.maxTotal = maxTotal;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      const bp = bulletinPath(this.projectId);
      if (await pathExists(bp)) {
        try {
          const data: BulletinData = JSON.parse(await fsp.readFile(bp, 'utf-8'));
          if (!data || typeof data.topics !== 'object' || data.topics === null || Array.isArray(data.topics)) {
            throw new Error('Invalid bulletin board');
          }
          const topics = new Map<string, BulletinMessage[]>();
          const protectedTopics = new Set(this.protectedTopics);
          // Silent one-time migration: canonicalize topic keys to lowercase. Boards
          // written before channel names were case-insensitive may hold mixed-case
          // keys (e.g. `inbox-My-Agent`) that collide with the canonical form once
          // lowercased. Merge colliding topics — concatenated and re-sorted by
          // timestamp — so no message history is dropped.
          let migrated = false;
          const sourceTopics = new Map<string, string>();
          const seenIds = new Set<string>();
          const preservedInvalidMessages = new Map<string, unknown[]>();
          for (const [topic, messages] of Object.entries(data.topics || {})) {
            if (!Array.isArray(messages)) {
              throw new Error(`Invalid bulletin topic: ${topic}`);
            }
            const key = normalizeChannelName(topic);
            if (key !== topic) migrated = true;
            // Rewrite each valid message's stored topic to the canonical form; skip invalid ids in memory only without deleting them on disk.
            const unique: BulletinMessage[] = [];
            for (const m of messages) {
              if (!m || typeof m !== 'object' || !isValidPostId(m.id)) {
                const kept = preservedInvalidMessages.get(key) ?? [];
                kept.push(m);
                preservedInvalidMessages.set(key, kept);
                appLog('core:group-project', 'warn', 'Skipped bulletin message with invalid id on load; preserving raw record', { meta: { projectId: this.projectId, topic: key } });
                continue;
              }
              if (seenIds.has(m.id)) {
                migrated = true;
                appLog('core:group-project', 'warn', 'Skipped duplicate bulletin message id on load', { meta: { projectId: this.projectId, topic: key, messageId: m.id } });
                continue;
              }
              seenIds.add(m.id);
              unique.push(m.topic === key ? m : { ...m, topic: key });
            }
            const existing = topics.get(key);
            const existingTopic = sourceTopics.get(key);
            if (existing && existingTopic !== undefined && existingTopic !== topic) {
              migrated = true;
              const mergedIds = new Set<string>();
              const merged = [...existing, ...unique].filter(message => {
                if (mergedIds.has(message.id)) return false;
                mergedIds.add(message.id);
                return true;
              }).sort(
                (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
              );
              if (merged.length !== existing.length + unique.length) migrated = true;
              topics.set(key, merged);
            } else {
              topics.set(key, unique);
            }
            sourceTopics.set(key, existingTopic ?? topic);
          }
          if (Array.isArray(data.protectedTopics)) {
            for (const t of data.protectedTopics) {
              const key = normalizeChannelName(t);
              if (key !== t) migrated = true;
              protectedTopics.add(key);
            }
          }
          const inboxOwners = new Map<string, string>();
          if (data.inboxOwners && typeof data.inboxOwners === 'object' && !Array.isArray(data.inboxOwners)) {
            for (const [channel, owner] of Object.entries(data.inboxOwners)) {
              if (typeof owner === 'string' && owner) inboxOwners.set(normalizeChannelName(channel), owner);
            }
          }
          this.inboxOwners = inboxOwners;
          for (const [topic, isProtected] of this.pendingProtectionChanges) {
            if (isProtected) protectedTopics.add(topic);
            else protectedTopics.delete(topic);
          }
          if (markLegacyHousekeeping(topics, protectedTopics)) migrated = true;
          this.topics = topics;
          this.protectedTopics = protectedTopics;
          this.preservedInvalidMessages = preservedInvalidMessages;
          // Persist the canonical form once so the migration is durable rather than
          // re-run on every load.
          if (migrated) {
            this.markDirty();
          }
        } catch (err) {
          this.preservedInvalidMessages.clear();
          appLog('core:group-project', 'error', 'Failed to parse bulletin board', {
            meta: { projectId: this.projectId, error: err instanceof Error ? err.message : String(err) },
          });
          throw err;
        }
      }
      this.pendingProtectionChanges.clear();
      this.loaded = true;
    })().finally(() => { this.loadPromise = null; });

    return this.loadPromise;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      void this.flush().catch((err) => {
        appLog('core:group-project', 'error', 'Failed to write bulletin board', {
          meta: { projectId: this.projectId, error: err instanceof Error ? err.message : String(err) },
        });
      });
    }, FLUSH_DELAY_MS);
  }

  private markDirty(): void {
    if (currentGroupWriteScope(this.projectId)?.creation) this.creationPrecondition = groupWritePrecondition(this.projectId, 'create-bulletin');
    this.dirty = true;
    this.revision++;
    this.scheduleFlush();
  }

  async flush(): Promise<void> {
    if (this.dirty && !this.loaded) await this.ensureLoaded();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingFlush) {
      await this.pendingFlush;
      return this.flush();
    }
    if (!this.dirty) return;

    const topicsOut: Record<string, unknown> = {};
    for (const [topic, messages] of this.topics) {
      const preserved = this.preservedInvalidMessages.get(topic);
      topicsOut[topic] = preserved && preserved.length > 0 ? [...messages, ...preserved] : messages;
    }
    for (const [topic, preserved] of this.preservedInvalidMessages) {
      if (!(topic in topicsOut) && preserved.length > 0) topicsOut[topic] = preserved;
    }
    const data = {
      topics: topicsOut,
      ...(this.protectedTopics.size > 0 && { protectedTopics: [...this.protectedTopics] }),
      ...(this.inboxOwners.size > 0 && { inboxOwners: Object.fromEntries(this.inboxOwners) }),
    };
    const revision = this.revision;
    const contents = JSON.stringify(data, null, 2);
    const precondition = this.creationPrecondition;

    const flushPromise = (async () => {
      if (precondition) { await precondition.prepare(); precondition.check(); }
      await ensureDir(path.dirname(bulletinPath(this.projectId)));
      await persist.timed('bulletin', () => replaceFile(bulletinPath(this.projectId), contents, undefined, precondition));
      if (this.revision === revision) { this.dirty = false; this.creationPrecondition = undefined; }
    })().finally(() => {
      if (this.pendingFlush === flushPromise) this.pendingFlush = null;
    });

    this.pendingFlush = flushPromise;
    await flushPromise;
    if (this.dirty) await this.flush();
  }

  /** Post a message to a topic. `seq` is the host's sequence number for the post (#3356). */
  async postMessage(sender: string, topic: string, body: string, seq?: number, id?: string, senderAddress?: string, urgent?: boolean): Promise<BulletinMessage> {
    // Extra input properties are never spread into a persisted message.
    return this.appendMessage(sender, topic, body, false, seq, id, senderAddress, urgent);
  }

  async [POST_HOUSEKEEPING](topic: string, body: string, seq?: number): Promise<BulletinMessage> {
    return this.appendMessage('system', topic, body, true, seq);
  }

  private async appendMessage(sender: string, topic: string, body: string, housekeeping: boolean, seq?: number, id?: string, senderAddress?: string, urgent?: boolean): Promise<BulletinMessage> {
    await this.ensureLoaded();

    if (Buffer.byteLength(body, 'utf-8') > MAX_BODY_BYTES) {
      recordBulletinPost('rejected');
      throw new Error(`Message body exceeds ${MAX_BODY_BYTES} byte limit`);
    }

    const canonicalTopic = normalizeChannelName(topic);
    if (id !== undefined) {
      if (!isValidPostId(id)) {
        recordBulletinPost('rejected');
        throw new Error('Invalid bulletin message id');
      }
      for (const existing of this.topics.values()) {
        if (existing.some((m) => m.id === id)) {
          recordBulletinPost('rejected');
          throw new Error(`Duplicate bulletin message id: ${id}`);
        }
      }
    }
    const nextId = id ?? `msg_${Date.now()}_${randomBytes(6).toString('hex')}`;
    const message: BulletinMessage = {
      id: nextId,
      housekeeping,
      sender,
      ...(senderAddress && { senderAddress }),
      ...(urgent && { urgent: true }),
      topic: canonicalTopic,
      body,
      timestamp: new Date().toISOString(),
      ...(seq !== undefined && { seq }),
    };

    beforeGroupWriteEffect(this.projectId, 'post');
    let topicMessages = this.topics.get(canonicalTopic);
    if (!topicMessages) {
      topicMessages = [];
      this.topics.set(canonicalTopic, topicMessages);
    }
    topicMessages.push(message);

    // Prune per-topic (skip protected topics)
    let evictedOwn = 0;
    if (!this.protectedTopics.has(canonicalTopic) && topicMessages.length > this.maxPerTopic) {
      evictedOwn = topicMessages.splice(0, topicMessages.length - this.maxPerTopic).length;
    }

    // Prune globally
    const evictedBoard = this.pruneGlobal(message.id);
    recordBulletinPost(evictedBoard > 0 ? 'evicted_topic' : evictedOwn > 0 ? 'evicted_message' : 'ok');

    this.markDirty();
    return message;
  }

  /** Check whether a topic has been created (has at least one message). */
  async hasTopic(topic: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.topics.has(normalizeChannelName(topic));
  }

  /**
   * Get a digest of topics (no message bodies). Pass `channels` to restrict the
   * digest to a named list — omitted topics are still present on the board but
   * skipped in the result to reduce token cost for agents polling a small set.
   *
   * `since` may be a single ISO timestamp applied to every topic, or a
   * per-topic map of `topic -> ISO timestamp` (what the UI passes so each
   * channel's unread count reflects when that channel was last read).
   * Topics absent from the map are treated as never read.
   */
  async getDigest(since?: DigestSince, channels?: string[]): Promise<TopicDigest[]> {
    await this.ensureLoaded();
    const sinceLookup = buildSinceLookup(since);
    const filter = channels && channels.length > 0
      ? new Set(channels.map(normalizeChannelName))
      : null;
    const digests: TopicDigest[] = [];

    for (const [topic, messages] of this.topics) {
      if (messages.length === 0) continue;
      if (filter && !filter.has(topic)) continue;
      const sinceTime = resolveSince(sinceLookup, topic);
      const newMessages = sinceTime > 0
        ? messages.filter(m => new Date(m.timestamp).getTime() > sinceTime)
        : messages;
      digests.push({
        topic,
        messageCount: messages.length,
        newMessageCount: newMessages.length,
        latestTimestamp: messages[messages.length - 1].timestamp,
        isProtected: this.protectedTopics.has(topic),
      });
    }

    return digests;
  }

  /** Bounded sequence page for notices: never sort or copy the whole board. */
  async getRecentMessagesBySeq(limit: number): Promise<BulletinMessage[]> {
    await this.ensureLoaded();
    if (limit <= 0) return [];
    const recent: BulletinMessage[] = [];
    for (const messages of this.topics.values()) for (const message of messages) {
      if (message.seq === undefined) continue;
      if (recent.length === limit && message.seq <= recent[0].seq!) continue;
      let low = 0; let high = recent.length;
      while (low < high) { const mid = (low + high) >>> 1; if (recent[mid].seq! < message.seq) low = mid + 1; else high = mid; }
      recent.splice(low, 0, message);
      if (recent.length > limit) recent.shift();
    }
    return recent;
  }

  /** Get all messages across all topics, sorted by timestamp. */
  async getAllMessages(since?: string, limit?: number): Promise<BulletinMessage[]> {
    await this.ensureLoaded();
    let all: BulletinMessage[] = [];
    for (const messages of this.topics.values()) {
      all.push(...messages);
    }
    if (since) {
      const sinceTime = new Date(since).getTime();
      all = all.filter(m => new Date(m.timestamp).getTime() > sinceTime);
    }
    all.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    const effectiveLimit = limit ?? 100;
    if (all.length > effectiveLimit) {
      all = all.slice(-effectiveLimit);
    }
    return all;
  }

  /** Get messages from a specific topic. */
  async getTopicMessages(topic: string, since?: string, limit?: number): Promise<BulletinMessage[]> {
    await this.ensureLoaded();
    let messages = this.topics.get(normalizeChannelName(topic)) ?? [];
    if (since) {
      const sinceTime = new Date(since).getTime();
      messages = messages.filter(m => new Date(m.timestamp).getTime() > sinceTime);
    }
    const effectiveLimit = limit ?? 50;
    if (messages.length > effectiveLimit) {
      messages = messages.slice(-effectiveLimit);
    }
    return messages;
  }

  /** Returns how many messages were evicted to stay under the board-wide cap. */
  private pruneGlobal(retainMessageId?: string): number {
    let total = 0;
    for (const [topic, messages] of this.topics) {
      if (this.protectedTopics.has(topic)) continue;
      total += messages.length;
    }
    if (total <= this.maxTotal) return 0;

    // Collect all messages from NON-protected topics, sort oldest first, remove until under limit
    const all: Array<{ topic: string; index: number; timestamp: number }> = [];
    for (const [topic, messages] of this.topics) {
      if (this.protectedTopics.has(topic)) continue;
      for (let i = 0; i < messages.length; i++) {
        // A successful post must remain readable even if the clock moved backwards.
        if (messages[i].id === retainMessageId) continue;
        all.push({ topic, index: i, timestamp: new Date(messages[i].timestamp).getTime() });
      }
    }
    all.sort((a, b) => a.timestamp - b.timestamp);

    const toRemove = total - this.maxTotal;
    const removals = new Map<string, Set<number>>();
    for (let i = 0; i < toRemove && i < all.length; i++) {
      const entry = all[i];
      let set = removals.get(entry.topic);
      if (!set) {
        set = new Set();
        removals.set(entry.topic, set);
      }
      set.add(entry.index);
    }

    for (const [topic, indices] of removals) {
      const messages = this.topics.get(topic)!;
      const filtered = messages.filter((_, i) => !indices.has(i));
      if (filtered.length === 0) {
        this.topics.delete(topic);
      } else {
        this.topics.set(topic, filtered);
      }
    }
    return Math.min(toRemove, all.length);
  }

  // ── Topic protection ────────────────────────────────────────────────────

  /** Mark a topic as protected (skip pruning) or unprotected. */
  setTopicProtected(topic: string, isProtected: boolean): void {
    beforeGroupWriteEffect(this.projectId, 'topic-protection');
    const canonicalTopic = normalizeChannelName(topic);
    if (!this.loaded) this.pendingProtectionChanges.set(canonicalTopic, isProtected);
    if (isProtected) {
      this.protectedTopics.add(canonicalTopic);
    } else {
      this.protectedTopics.delete(canonicalTopic);
    }
    this.markDirty();
  }

  /** Check whether a topic is protected. */
  isTopicProtected(topic: string): boolean {
    return this.protectedTopics.has(normalizeChannelName(topic));
  }

  /** Return all protected topic names. */
  getProtectedTopics(): string[] {
    return [...this.protectedTopics];
  }

  // ── Network copies (#3363) ──────────────────────────────────────────────

  /** What a copy needs to catch up from `since`: newer messages, and every id still held. */
  async replicaSince(since: number): Promise<{ messages: BulletinMessage[]; ids: Record<string, string[]>; protectedTopics: string[]; inboxOwners: Record<string, string> }> {
    await this.ensureLoaded();
    const messages: BulletinMessage[] = [];
    const ids: Record<string, string[]> = {};
    for (const [topic, list] of this.topics) {
      ids[topic] = list.map((m) => m.id);
      for (const m of list) if (since === 0 || (m.seq ?? 0) > since) messages.push(m);
    }
    return { messages, ids, protectedTopics: [...this.protectedTopics], inboxOwners: Object.fromEntries(this.inboxOwners) };
  }

  /**
   * Bring a cached copy in line with its host: keep what the host still holds,
   * add what is new. Returns how many held messages the copy couldn't fill in,
   * plus `invalidReason` if the incoming snapshot contained invalid or duplicate
   * message ids so the caller can hold delivery with a visible reason.
   */
  async applyReplica(
    board: { messages: BulletinMessage[]; ids: Record<string, string[]>; protectedTopics: string[]; inboxOwners: Record<string, string> },
    current: () => boolean = () => true,
  ): Promise<{ missing: number; invalidReason?: string }> {
    await this.ensureLoaded();
    // The answer it came from no longer holds: the copy's board stays as it is.
    if (!current()) throw new StaleAnswerError();
    let invalidReason: string | undefined;
    const incoming = new Map<string, BulletinMessage[]>();
    for (const m of board.messages) {
      if (!m || typeof m !== 'object' || !isValidPostId(m.id)) {
        invalidReason ??= 'Automatic delivery is held because the host snapshot contained an invalid message id.';
        appLog('core:group-project', 'warn', 'Replica bulletin snapshot contained message with invalid id', { meta: { projectId: this.projectId } });
        continue;
      }
      const topic = normalizeChannelName(m.topic);
      const list = incoming.get(topic) ?? [];
      list.push({ ...m, topic });
      incoming.set(topic, list);
    }
    const topics = new Map<string, BulletinMessage[]>();
    const seenBoardIds = new Set<string>();
    let missing = 0;
    for (const [rawTopic, keepIds] of Object.entries(board.ids)) {
      const topic = normalizeChannelName(rawTopic);
      const wantedIds: string[] = [];
      for (const id of keepIds) {
        if (!isValidPostId(id)) {
          invalidReason ??= 'Automatic delivery is held because the host snapshot contained an invalid message id.';
          appLog('core:group-project', 'warn', 'Replica bulletin snapshot contained invalid message id in topic list', { meta: { projectId: this.projectId, topic } });
          continue;
        }
        if (seenBoardIds.has(id)) {
          invalidReason ??= 'Automatic delivery is held because the host snapshot contained a duplicate message id across topics.';
          appLog('core:group-project', 'warn', 'Replica bulletin snapshot contained duplicate message id across topics', { meta: { projectId: this.projectId, topic, messageId: id } });
          continue;
        }
        seenBoardIds.add(id);
        wantedIds.push(id);
      }
      const keep = new Set(wantedIds);
      const byId = new Map<string, BulletinMessage>();
      for (const m of this.topics.get(topic) ?? []) if (isValidPostId(m.id) && keep.has(m.id)) byId.set(m.id, m);
      for (const m of incoming.get(topic) ?? []) if (keep.has(m.id) && !byId.has(m.id)) byId.set(m.id, m);
      // The host's order: the valid, unique ids it listed.
      const ordered = wantedIds.map((id) => byId.get(id)).filter((m): m is BulletinMessage => !!m);
      missing += wantedIds.length - ordered.length;
      if (ordered.length > 0) topics.set(topic, ordered);
    }
    this.topics = topics;
    this.preservedInvalidMessages.clear();
    this.protectedTopics = new Set(board.protectedTopics.map(normalizeChannelName));
    markLegacyHousekeeping(this.topics, this.protectedTopics);
    this.inboxOwners = new Map(Object.entries(board.inboxOwners).map(([c, o]) => [normalizeChannelName(c), o]));
    this.markDirty();
    return { missing, ...(invalidReason && { invalidReason }) };
  }

  // ── Inbox ownership (#1646) ─────────────────────────────────────────────

  /** The member address an inbox channel belongs to, if one was recorded. */
  async inboxOwner(channel: string): Promise<string | undefined> {
    await this.ensureLoaded();
    return this.inboxOwners.get(normalizeChannelName(channel));
  }

  /** The inbox channel recorded for a member address, if any. */
  async inboxOf(address: string): Promise<string | undefined> {
    await this.ensureLoaded();
    for (const [channel, owner] of this.inboxOwners) if (owner === address) return channel;
    return undefined;
  }

  async claimInbox(channel: string, address: string): Promise<void> {
    await this.ensureLoaded();
    const canonical = normalizeChannelName(channel);
    const owner = this.inboxOwners.get(canonical);
    if (owner && owner !== address) throw new Error('This inbox already belongs to another member.');
    if (owner === address) return;
    beforeGroupWriteEffect(this.projectId, 'inbox-owner');
    this.inboxOwners.set(canonical, address);
    this.markDirty();
  }

  // ── Delete operations ───────────────────────────────────────────────────

  /** Delete a single message by ID within a topic. Returns true if found. */
  async deleteMessage(topic: string, messageId: string): Promise<boolean> {
    await this.ensureLoaded();
    const canonicalTopic = normalizeChannelName(topic);
    const messages = this.topics.get(canonicalTopic);
    if (!messages) return false;

    const idx = messages.findIndex(m => m.id === messageId);
    if (idx === -1) return false;

    beforeGroupWriteEffect(this.projectId, 'delete-message');
    messages.splice(idx, 1);
    if (messages.length === 0) {
      this.topics.delete(canonicalTopic);
      this.protectedTopics.delete(canonicalTopic);
    }

    this.markDirty();
    return true;
  }

  /** Delete an entire topic and all its messages. Returns true if the topic existed. */
  async deleteTopic(topic: string): Promise<boolean> {
    await this.ensureLoaded();
    const canonicalTopic = normalizeChannelName(topic);
    const existed = this.topics.has(canonicalTopic);
    if (!existed) return false;

    beforeGroupWriteEffect(this.projectId, 'delete-topic');
    this.topics.delete(canonicalTopic);
    this.protectedTopics.delete(canonicalTopic);

    this.markDirty();
    return true;
  }

  // ── Clear & trim operations ─────────��───────────────────────────────

  /** Clear ALL topics and messages from the board. Returns the number of messages removed. */
  async clearAll(): Promise<number> {
    await this.ensureLoaded();
    let total = 0;
    for (const messages of this.topics.values()) {
      total += messages.length;
    }
    beforeGroupWriteEffect(this.projectId, 'clear');
    this.topics.clear();
    this.preservedInvalidMessages.clear();
    this.protectedTopics.clear();
    this.markDirty();
    return total;
  }

  /**
   * Immediately enforce current limits — prune per-topic and global.
   * Returns the number of messages removed. Use after changing retention config
   * to trim existing boards.
   */
  async trimToLimits(): Promise<number> {
    await this.ensureLoaded();
    const beforeCount = this.totalMessageCount();
    if (this.estimateTrimCount(this.maxPerTopic, this.maxTotal) > 0) beforeGroupWriteEffect(this.projectId, 'trim');

    // Per-topic trim (skip protected)
    for (const [topic, messages] of this.topics) {
      if (this.protectedTopics.has(topic)) continue;
      if (messages.length > this.maxPerTopic) {
        messages.splice(0, messages.length - this.maxPerTopic);
      }
    }

    // Global trim
    this.pruneGlobal();

    const afterCount = this.totalMessageCount();
    const removed = beforeCount - afterCount;
    if (removed > 0) {
      this.markDirty();
    }
    return removed;
  }

  /**
   * Estimate how many messages would be removed if limits were changed
   * to the given values. Does NOT mutate state.
   */
  estimateTrimCount(maxPerTopic: number, maxTotal: number): number {
    let removed = 0;
    let remainingTotal = 0;

    // Estimate per-topic removals
    for (const [topic, messages] of this.topics) {
      if (this.protectedTopics.has(topic)) continue;
      if (messages.length > maxPerTopic) {
        removed += messages.length - maxPerTopic;
        remainingTotal += maxPerTopic;
      } else {
        remainingTotal += messages.length;
      }
    }

    // Estimate global removals
    if (remainingTotal > maxTotal) {
      removed += remainingTotal - maxTotal;
    }

    return removed;
  }

  /**
   * This board's in-memory revision. Any change to its messages, topics or protection moves it,
   * and a board made again never repeats one. Synchronous, for a check just before an effect.
   */
  revisionWitness(): string {
    return `${this.instance}:${this.revision}:${this.loaded ? 1 : 0}`;
  }

  /**
   * Exactly what `trimToLimits` with these limits (or `clearAll`, with null) would remove, per topic,
   * without changing anything. `digest` names the removed message ids, so a later check can prove the
   * same messages would go. Mirrors `trimToLimits` and `pruneGlobal` step for step.
   */
  async retentionPreview(limits: { maxPerTopic: number; maxTotal: number } | null): Promise<{
    revision: string; messageCount: number; topicCount: number;
    topics: Array<{ topic: string; remove: number; remain: number }>; remove: number; digest: string;
  }> {
    await this.ensureLoaded();
    const kept = new Map<string, BulletinMessage[]>();
    const removed = new Map<string, string[]>();
    const drop = (topic: string, messages: BulletinMessage[]) => {
      if (!messages.length) return;
      const list = removed.get(topic) ?? [];
      list.push(...messages.map(m => m.id));
      removed.set(topic, list);
    };
    for (const [topic, messages] of this.topics) {
      if (!limits) { drop(topic, messages); kept.set(topic, []); continue; }
      if (!this.protectedTopics.has(topic) && messages.length > limits.maxPerTopic) {
        drop(topic, messages.slice(0, messages.length - limits.maxPerTopic));
        kept.set(topic, messages.slice(messages.length - limits.maxPerTopic));
      } else kept.set(topic, messages.slice());
    }
    if (limits) {
      let total = 0;
      for (const [topic, messages] of kept) if (!this.protectedTopics.has(topic)) total += messages.length;
      if (total > limits.maxTotal) {
        const all: Array<{ topic: string; index: number; timestamp: number }> = [];
        for (const [topic, messages] of kept) {
          if (this.protectedTopics.has(topic)) continue;
          for (let i = 0; i < messages.length; i++) all.push({ topic, index: i, timestamp: new Date(messages[i].timestamp).getTime() });
        }
        all.sort((a, b) => a.timestamp - b.timestamp);
        const gone = new Map<string, Set<number>>();
        for (let i = 0; i < total - limits.maxTotal && i < all.length; i++) {
          const set = gone.get(all[i].topic) ?? new Set<number>();
          set.add(all[i].index); gone.set(all[i].topic, set);
        }
        for (const [topic, indices] of gone) {
          const messages = kept.get(topic)!;
          drop(topic, messages.filter((_, i) => indices.has(i)));
          kept.set(topic, messages.filter((_, i) => !indices.has(i)));
        }
      }
    }
    const topics = [...removed].map(([topic, ids]) => ({ topic, remove: ids.length, remain: kept.get(topic)?.length ?? 0 }))
      .sort((a, b) => (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0));
    const digest = createHash('sha256').update(JSON.stringify(topics.map(t => [t.topic, removed.get(t.topic)]))).digest('hex');
    return { revision: this.revisionWitness(), messageCount: this.totalMessageCount(), topicCount: this.topics.size,
      topics, remove: topics.reduce((sum, t) => sum + t.remove, 0), digest };
  }

  /** Get a single message by ID (searches all topics). Returns null if not found. */
  async getMessageById(messageId: string): Promise<BulletinMessage | null> {
    await this.ensureLoaded();
    for (const messages of this.topics.values()) {
      const msg = messages.find(m => m.id === messageId);
      if (msg) return msg;
    }
    return null;
  }

  /** Total number of messages across all topics. */
  totalMessageCount(): number {
    let total = 0;
    for (const messages of this.topics.values()) {
      total += messages.length;
    }
    return total;
  }

  /** For testing: reset state. */
  _resetForTesting(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pendingFlush = null;
    this.creationPrecondition = undefined;
    this.topics.clear();
    this.preservedInvalidMessages.clear();
    this.protectedTopics.clear();
    this.inboxOwners.clear();
    this.pendingProtectionChanges.clear();
    this.loaded = false;
    this.loadPromise = null;
    this.dirty = false;
    this.revision = 0;
    this.maxPerTopic = DEFAULT_MAX_PER_TOPIC;
    this.maxTotal = DEFAULT_MAX_TOTAL;
  }
}

// --- Factory ---

const boards = new Map<string, BulletinBoard>();

/** Get or create a bulletin board for a project. */
export function getBulletinBoard(projectId: string): BulletinBoard {
  let board = boards.get(projectId);
  if (!board) {
    board = new BulletinBoard(projectId);
    boards.set(projectId, board);
  }
  return board;
}

/** Retire only this scope's unpublished private cache; never remove native files. */
export function retireGroupCreationBoard(id: string): void {
  const scope = currentGroupWriteScope(id);
  if (!scope?.creation || scope.creation.published) return;
  const board = boards.get(id);
  board?._resetForTesting(); boards.delete(id);
}

/** Flush all live bulletin boards before shutdown so pending writes hit disk. */
export async function flushAllBulletinBoards(): Promise<void> {
  const results = await Promise.allSettled([...boards.values()].map((board) => board.flush()));
  const failures: unknown[] = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw Object.assign(new Error(`Failed to flush bulletin boards: ${
      failures.map((error) => error instanceof Error ? error.message : String(error)).join('; ')
    }`), { errors: failures });
  }
}

/**
 * Destroy a bulletin board instance and remove its data directory from disk.
 * With `strict`, a failed removal rejects rather than being logged and ignored.
 * With `current`, nothing is removed unless it is still true right before the removal, after every wait.
 */
export async function destroyBulletinBoard(projectId: string, options: { strict?: boolean; current?: () => boolean } = {}): Promise<void> {
  const { current } = options;
  const dropBoard = () => {
    const board = boards.get(projectId);
    if (board) {
      board._resetForTesting();
      boards.delete(projectId);
    }
  };
  if (!current) dropBoard();
  // Remove the project's data directory (bulletin.json, membership.json, host.json)
  const dir = groupProjectDir(projectId);
  const exists = await pathExists(dir);
  if (current) {
    if (!current()) throw new StaleAnswerError();
    dropBoard();
  }
  try {
    if (exists) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  } catch (err) {
    appLog('core:group-project', 'warn', 'Failed to remove bulletin data directory', { meta: { projectId, dir } });
    if (options.strict) throw err;
  }
}

/** For testing: clear all boards. */
export function _resetAllBoardsForTesting(): void {
  for (const board of boards.values()) {
    board._resetForTesting();
  }
  boards.clear();
}

// --- Channel bootstrap helpers ---

/** Reserved project-level channels that agents always poll. */
export const PROJECT_CHANNELS = ['general', 'control'] as const;

/**
 * Seed the `general` and `control` channels on a project board and mark them
 * protected so they survive retention pruning. Idempotent — safe to call on
 * project create and again for pre-existing boards on first agent join.
 */
export async function ensureProjectChannels(projectId: string, seq?: number): Promise<void> {
  const board = getBulletinBoard(projectId);
  for (const name of PROJECT_CHANNELS) {
    if (!(await board.hasTopic(name))) {
      await board[POST_HOUSEKEEPING](
        name,
        PROJECT_CHANNEL_BODIES[name],
        seq,
      );
    }
    board.setTopicProtected(name, true);
  }
}

/**
 * Build the inbox channel name for an agent. Sanitized to the set
 * /[a-z0-9-]/ so arbitrary display names don't produce odd channel names.
 */
export function inboxChannelName(agentName: string): string {
  const safe = agentName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return `inbox-${safe || 'unknown'}`;
}

/**
 * The inbox channel for a member: `inbox-<name>`, unless another member with
 * the same name already owns it, when a short suffix from the address keeps
 * them apart (#1646). Reads only.
 */
export async function resolveInboxChannel(projectId: string, agentName: string, address?: string): Promise<string> {
  const base = inboxChannelName(agentName);
  if (!address) return base;
  const board = getBulletinBoard(projectId);
  const owned = await board.inboxOf(address);
  if (owned) return owned;
  const owner = await board.inboxOwner(base);
  if (!owner || owner === address) return base;
  const hash = createHash('sha256').update(address).digest('hex');
  for (let attempt = 0; ; attempt++) {
    const candidate = `${base}-${hash.slice(0, 6)}${attempt ? `-${attempt}` : ''}`;
    const candidateOwner = await board.inboxOwner(candidate);
    if (!candidateOwner || candidateOwner === address) return candidate;
  }
}

/**
 * Seed an agent's personal inbox channel and mark it protected. Idempotent.
 * Returns the resolved channel name. With an address, the channel is recorded
 * as that member's, so a later member with the same name gets its own.
 */
export async function ensureInboxChannel(projectId: string, agentName: string, address?: string, seq?: number): Promise<string> {
  const board = getBulletinBoard(projectId);
  const name = await resolveInboxChannel(projectId, agentName, address);
  if (address && (await board.inboxOwner(name)) !== address) await board.claimInbox(name, address);
  if (!(await board.hasTopic(name))) {
    await board[POST_HOUSEKEEPING](
      name,
      `Inbox channel for ${agentName}${INBOX_BODY_SUFFIX}`,
      seq,
    );
  }
  board.setTopicProtected(name, true);
  return name;
}
