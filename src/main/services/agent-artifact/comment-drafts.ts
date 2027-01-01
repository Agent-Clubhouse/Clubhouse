/** The desktop keeps drafts separate from pins. Clubhouse offers no draft API
 * to agents, phones or paired computers. This store never sends or retries a message. */
import * as fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import {
  AGENT_ARTIFACT_COMMENT_CAPS as COMMENT_CAPS,
  type AgentArtifactAnchor,
  type AgentArtifactDraft,
  type AgentArtifactDraftBody,
} from '../../../shared/agent-artifact-types';
import { parseArtifactMentionsDetailed } from '../../../shared/agent-artifact-ordering';
import { artifactAnchor } from './comments';

export const AGENT_ARTIFACT_DRAFT_CAPS = Object.freeze({
  drafts: COMMENT_CAPS.pins,
  fileBytes: COMMENT_CAPS.fileBytes,
  textLength: 2000,
  textBytes: COMMENT_CAPS.bodyBytes,
  picks: COMMENT_CAPS.mentionsPerMessage,
  nameBytes: 256,
});

const UUID_PATTERN = /^[a-f0-9-]{36}$/;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,256}$/;
const RECORD_KEYS = 'anchor,assignToDispatcher,id,picks,revision,text,updatedAt,version';

function fail(code: string): never {
  throw new Error(`agent-artifact:${code}`);
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Validates what the person typed and returns a copy. Text is kept exactly as typed; every
 * picked mention must still be written out, so a deleted name never notifies anyone. */
export function artifactDraftBody(value: AgentArtifactDraftBody): AgentArtifactDraftBody {
  const { text, picks, assignToDispatcher } = value;
  if (typeof text !== 'string' || text.length > AGENT_ARTIFACT_DRAFT_CAPS.textLength || Buffer.byteLength(text, 'utf8') > AGENT_ARTIFACT_DRAFT_CAPS.textBytes ||
      typeof assignToDispatcher !== 'boolean' || !Array.isArray(picks)) fail('comment');
  if (picks.length > AGENT_ARTIFACT_DRAFT_CAPS.picks) fail('comment-budget');
  const safe = Array.from(picks, pick => {
    if (!pick || typeof pick !== 'object' || Object.keys(pick).sort().join(',') !== 'agentId,name,start') fail('comment');
    const { agentId, name, start } = pick;
    if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId) || typeof name !== 'string' || !name || name !== name.trim() ||
        Buffer.byteLength(name, 'utf8') > AGENT_ARTIFACT_DRAFT_CAPS.nameBytes || !Number.isSafeInteger(start) || start < 0) fail('comment');
    return { agentId, name, start };
  });
  let end = 0;
  for (const pick of [...safe].sort((a, b) => a.start - b.start)) {
    // The composer's own liveness rule: two trailing characters settle the shared parser's boundary.
    if (pick.start < end || text[pick.start] !== '@' ||
        !parseArtifactMentionsDetailed(text.slice(pick.start, pick.start + pick.name.length + 3), [pick]).agentIds.length) fail('comment');
    end = pick.start + pick.name.length + 1;
  }
  return { text, picks: safe, assignToDispatcher };
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
/** Agents remembered per draft: every recipient of one send. */
const SENT_AGENTS = AGENT_ARTIFACT_DRAFT_CAPS.picks + 1;
/** Everything the person can change about a draft. Picks always come from artifactDraftBody, so their keys are in one order. */
const digestOf = ({ text, picks, assignToDispatcher }: AgentArtifactDraftBody) =>
  createHash('sha256').update(JSON.stringify([text, picks, assignToDispatcher])).digest('hex');

function isSentAs(value: AgentArtifactDraft['sent'] | null): boolean {
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['threadId', 'replyId', 'confirmed', 'body', 'missed'].includes(key))) return false;
  const { threadId, replyId, confirmed, body, missed } = value;
  const isDigest = (digest: unknown) => typeof digest === 'string' && DIGEST_PATTERN.test(digest);
  const areAgents = (ids: readonly unknown[]) => ids.length <= SENT_AGENTS && ids.every(id => typeof id === 'string' && AGENT_ID_PATTERN.test(id));
  return typeof threadId === 'string' && UUID_PATTERN.test(threadId) && (replyId === undefined || typeof replyId === 'string' && UUID_PATTERN.test(replyId)) &&
    (body === undefined || isDigest(body)) && (missed === undefined || Array.isArray(missed) && areAgents(missed)) &&
    (confirmed === undefined || !!confirmed && typeof confirmed === 'object' && !Array.isArray(confirmed) &&
      areAgents(Object.keys(confirmed)) && Object.values(confirmed).every(isDigest));
}

/** Who confirmed exactly the words the draft has now. */
export function confirmedAsIs(draft: AgentArtifactDraft): string[] {
  const words = digestOf(draft);
  return Object.entries(draft.sent?.confirmed ?? {}).filter(([, digest]) => digest === words).map(([agentId]) => agentId);
}

function draftRecord(value: unknown): AgentArtifactDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('comment');
  const record = value as AgentArtifactDraft;
  const required = Object.keys(record).filter(key => !['threadId', 'deliveryUncertain', 'notSent', 'sent'].includes(key)).sort().join(',');
  if (required !== RECORD_KEYS || typeof record.id !== 'string' || !UUID_PATTERN.test(record.id) ||
      typeof record.revision !== 'string' || !UUID_PATTERN.test(record.revision) ||
      !Number.isSafeInteger(record.version) || record.version < 1 || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0 ||
      ('threadId' in record && (typeof record.threadId !== 'string' || !UUID_PATTERN.test(record.threadId))) ||
      ('deliveryUncertain' in record && record.deliveryUncertain !== true) || ('notSent' in record && record.notSent !== true) ||
      ('sent' in record && !isSentAs(record.sent))) fail('comment');
  return {
    id: record.id,
    revision: record.revision,
    version: record.version,
    anchor: artifactAnchor(record.anchor),
    ...(record.threadId !== undefined && { threadId: record.threadId }),
    updatedAt: record.updatedAt,
    ...(record.deliveryUncertain && { deliveryUncertain: true as const }),
    ...(record.notSent && { notSent: true as const }),
    ...(record.sent && { sent: clone(record.sent) }),
    ...artifactDraftBody(record),
  };
}

/** `sent` (everyone confirmed) removes the draft. `refused` restores it: whoever did not confirm cannot
 * have it. `uncertain` leaves it marked so the person checks before sending again; a late confirmation
 * still removes it. `awaiting` keeps it closed to edits and further sends until one of the others. */
export type ArtifactDraftOutcome = 'sent' | 'refused' | 'uncertain' | 'awaiting';

/** One artifact's drafts for one clear generation. Clear and Delete retire the instance, so
 * anything still in flight can no longer write its text back. */
export class AgentArtifactDrafts {
  private records: AgentArtifactDraft[];
  private readonly live = new Map<string, 'sending' | 'awaiting'>();
  private retired = false;

  constructor(
    private readonly artifact: string,
    readonly clearGeneration: number,
    private readonly persist: (file: unknown) => void = () => {},
    records: readonly unknown[] = [],
  ) {
    if (records.length > AGENT_ARTIFACT_DRAFT_CAPS.drafts) fail('comment-budget');
    this.records = records.map(draftRecord);
    if (new Set(this.records.map(record => record.id)).size !== this.records.length ||
        new Set(this.records.map(record => record.revision)).size !== this.records.length) fail('comment');
  }

  private file(records: readonly AgentArtifactDraft[]) {
    return { artifact: this.artifact, clearGeneration: this.clearGeneration, drafts: records };
  }

  private commit(records: AgentArtifactDraft[]): void {
    if (this.retired) fail('stale');
    // Measured as if every draft were marked, so marking one before a send always fits.
    const largest = this.file(records.map(record => ({ ...record, deliveryUncertain: true as const, notSent: true as const, sent: { threadId: record.id, replyId: record.id, body: '0'.repeat(64), ...record.sent } })));
    if (records.length > AGENT_ARTIFACT_DRAFT_CAPS.drafts || Buffer.byteLength(JSON.stringify(largest)) > AGENT_ARTIFACT_DRAFT_CAPS.fileBytes) fail('comment-budget');
    this.persist(clone(this.file(records)));
    this.records = records;
  }

  private replace(next: AgentArtifactDraft): void {
    this.commit(this.records.map(record => (record.id === next.id ? next : record)));
  }

  list(): AgentArtifactDraft[] {
    return this.records.map(record => this.shown(record));
  }

  private shown(record: AgentArtifactDraft): AgentArtifactDraft {
    const partly = confirmedAsIs(record).length;
    const earlier = record.deliveryUncertain ? record.sent?.body !== digestOf(record) : Object.keys(record.sent?.confirmed ?? {}).length > partly;
    return { ...clone(record), ...(this.live.get(record.id) === 'awaiting' && { awaiting: true as const }),
      ...(earlier && { edited: true as const }), ...(partly > 0 && { partly: true as const }) };
  }

  /** The draft exactly as the caller last saw it, on the version it was written on. */
  exact(id: string, revision: string, version: number): AgentArtifactDraft {
    const record = this.records.find(item => item.id === id);
    if (!record) fail('not-found');
    if (record.version !== version) fail('version-mismatch');
    if (this.live.has(record.id)) fail('busy');
    if (record.revision !== revision) fail('stale');
    return clone(record);
  }

  add(version: number, anchor: AgentArtifactAnchor, body: AgentArtifactDraftBody, threadId?: string): AgentArtifactDraft {
    const safe = artifactDraftBody(body);
    if (!safe.text) fail('comment');
    const record = draftRecord({
      id: randomUUID(), revision: randomUUID(), version, anchor,
      ...(threadId !== undefined && { threadId }), updatedAt: Date.now(), ...safe,
    });
    this.commit([...this.records, record]);
    return clone(record);
  }

  /** May empty the text, so deleted words do not come back; only `remove` drops the draft. */
  update(id: string, revision: string, version: number, body: AgentArtifactDraftBody): AgentArtifactDraft {
    // `sent` stays: it says who got which words, so changed ones go to everyone and restored ones don't.
    const { notSent: _notSent, ...current } = this.exact(id, revision, version);
    const next: AgentArtifactDraft = { ...current, ...artifactDraftBody(body), revision: randomUUID(), updatedAt: Date.now() };
    this.replace(next);
    return this.shown(next);
  }

  remove(id: string, revision: string, version: number): void {
    // Removing a draft that waits for its confirmation takes nothing back; it only stops waiting.
    const awaiting = this.live.get(id) === 'awaiting';
    if (awaiting) this.live.delete(id);
    try {
      this.exact(id, revision, version);
      this.commit(this.records.filter(record => record.id !== id));
    } catch (error) {
      if (awaiting) this.live.set(id, 'awaiting');
      throw error;
    }
  }

  /** Marks the draft on disk before anything is delivered, so a crash or a lost answer never
   * reads as unsent, and refuses every other writer and sender until the result is in. The result
   * may be given again as more is known. False once the draft was changed, removed or sent again:
   * it is no longer this send's, and nothing was done. `missed`: who certainly didn't get this send. */
  claim(id: string, revision: string, version: number, as: { threadId: string; replyId?: string }): (outcome: ArtifactDraftOutcome, confirmed?: readonly string[], missed?: readonly string[]) => boolean {
    const { notSent: _notSent, ...original } = this.exact(id, revision, version);
    const words = digestOf(original);
    // An earlier send of these words may have reached whoever it isn't known to have missed.
    const doubted = !!original.deliveryUncertain && original.sent?.body === words;
    const { missed: missedBefore = [], ...past }: Partial<NonNullable<AgentArtifactDraft['sent']>> = original.sent ?? {};
    // Saved before sending: anyone may get these words, so no confirmation of other words can be relied on yet.
    const { confirmed: before = {}, ...rest } = past;
    const still = Object.fromEntries(Object.entries(before).filter(([, digest]) => digest === words));
    const sent = { ...rest, ...as, body: words, ...(Object.keys(still).length > 0 && { confirmed: still }) };
    const marked: AgentArtifactDraft = { ...original, sent, revision: randomUUID(), deliveryUncertain: true };
    this.replace(marked);
    this.live.set(id, 'sending');
    return (outcome, confirmed = [], missed = []) => {
      const current = this.records.find(record => record.id === id);
      if (this.retired || current?.revision !== marked.revision) return false;
      if (outcome === 'awaiting') this.live.set(id, 'awaiting');
      else this.live.delete(id);
      // An older confirmation holds only for whoever certainly didn't get these words.
      const older = outcome === 'refused' ? before : Object.fromEntries(Object.entries(before).filter(([agentId, digest]) => digest === words || missed.includes(agentId)));
      const got: Record<string, string> = { ...older, ...Object.fromEntries(confirmed.map(agentId => [agentId, words] as const)) };
      // Whoever has the current words comes first, so the limit only ever forgets older ones.
      const kept = Object.entries(got).sort(([, a], [, b]) => Number(b === words) - Number(a === words)).slice(0, SENT_AGENTS);
      const known = (body: string | undefined, who: readonly string[]) => {
        const without = who.filter(agentId => got[agentId] !== body).slice(0, SENT_AGENTS);
        const { confirmed: _confirmed, ...base } = sent;
        return { ...base, body, ...(kept.length > 0 && { confirmed: Object.fromEntries(kept) }), ...(without.length > 0 && { missed: without }) };
      };
      // Kept for this run even when it can't be saved, so nobody who missed it reads as possibly having it.
      const keep = (next: AgentArtifactDraft) => {
        try { this.replace(next); } catch {
          // telemetry-exempt: the saved mark already says "check first".
          this.records = this.records.map(record => (record.id === next.id ? next : record));
        }
      };
      try {
        if (outcome === 'sent') this.commit(this.records.filter(record => record.id !== id));
        // Only an earlier send can have arrived now, and it may have had other words.
        else if (outcome === 'refused') keep({ ...original, sent: known(original.sent?.body, missedBefore), notSent: true });
        else {
          // Saved while others are still awaited too, so a restart remembers who has it and who doesn't.
          const next = known(words, missed.filter(agentId => !doubted || missedBefore.includes(agentId)));
          if (JSON.stringify(next) !== JSON.stringify(current.sent)) keep({ ...marked, sent: next });
        }
      } catch {
        // telemetry-exempt: the saved mark already says "check first"; a finished send is never reported as failed.
      }
      return true;
    };
  }

  retire(): void {
    this.retired = true;
    this.records = [];
  }
}

/** Reads one private drafts file. A file from before the last Clear reads as empty; anything
 * else unexpected is refused and left in place. */
export function openArtifactDrafts(file: string, artifact: string, clearGeneration: number, persist: (value: unknown) => void): AgentArtifactDrafts {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return new AgentArtifactDrafts(artifact, clearGeneration, persist);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > AGENT_ARTIFACT_DRAFT_CAPS.fileBytes) fail('private-storage');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { artifact: string; clearGeneration: number; drafts: unknown[] };
    if (Object.keys(saved).sort().join(',') !== 'artifact,clearGeneration,drafts' || saved.artifact !== artifact || !Array.isArray(saved.drafts) ||
        !Number.isSafeInteger(saved.clearGeneration) || saved.clearGeneration < 0 || saved.clearGeneration > clearGeneration) fail('private-storage');
    return new AgentArtifactDrafts(artifact, clearGeneration, persist, saved.clearGeneration === clearGeneration ? saved.drafts : []);
  } catch {
    // telemetry-exempt: one bounded refusal, so no parser message can quote private text.
    fail('private-storage');
  }
}
