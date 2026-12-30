/** Unsent desktop comments: host-private, person-typed text, kept apart from pins so no agent,
 * phone or paired computer can read it. Nothing here sends or retries anything. */
import * as fs from 'fs';
import { randomUUID } from 'crypto';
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

function draftRecord(value: unknown): AgentArtifactDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('comment');
  const record = value as AgentArtifactDraft;
  const required = Object.keys(record).filter(key => key !== 'threadId' && key !== 'deliveryUncertain').sort().join(',');
  if (required !== RECORD_KEYS || typeof record.id !== 'string' || !UUID_PATTERN.test(record.id) ||
      typeof record.revision !== 'string' || !UUID_PATTERN.test(record.revision) ||
      !Number.isSafeInteger(record.version) || record.version < 1 || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0 ||
      ('threadId' in record && (typeof record.threadId !== 'string' || !UUID_PATTERN.test(record.threadId))) ||
      ('deliveryUncertain' in record && record.deliveryUncertain !== true)) fail('comment');
  return {
    id: record.id,
    revision: record.revision,
    version: record.version,
    anchor: artifactAnchor(record.anchor),
    ...(record.threadId !== undefined && { threadId: record.threadId }),
    updatedAt: record.updatedAt,
    ...(record.deliveryUncertain && { deliveryUncertain: true as const }),
    ...artifactDraftBody(record),
  };
}

/** `sent` removes the draft, `refused` (nothing can have arrived) restores it, and `uncertain`
 * leaves it marked so the person checks before sending again. */
export type ArtifactDraftOutcome = 'sent' | 'refused' | 'uncertain';

/** One artifact's drafts for one clear generation. Clear and Delete retire the instance, so
 * anything still in flight can no longer write its text back. */
export class AgentArtifactDrafts {
  private records: AgentArtifactDraft[];
  private readonly sending = new Set<string>();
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
    const largest = this.file(records.map(record => ({ ...record, deliveryUncertain: true as const })));
    if (records.length > AGENT_ARTIFACT_DRAFT_CAPS.drafts || Buffer.byteLength(JSON.stringify(largest)) > AGENT_ARTIFACT_DRAFT_CAPS.fileBytes) fail('comment-budget');
    this.persist(clone(this.file(records)));
    this.records = records;
  }

  private replace(next: AgentArtifactDraft): void {
    this.commit(this.records.map(record => (record.id === next.id ? next : record)));
  }

  list(): AgentArtifactDraft[] {
    return clone(this.records);
  }

  /** The draft exactly as the caller last saw it, on the version it was written on. */
  exact(id: string, revision: string, version: number): AgentArtifactDraft {
    const record = this.records.find(item => item.id === id);
    if (!record) fail('not-found');
    if (record.version !== version) fail('version-mismatch');
    if (this.sending.has(record.id)) fail('busy');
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
    const next = { ...this.exact(id, revision, version), ...artifactDraftBody(body), revision: randomUUID(), updatedAt: Date.now() };
    this.replace(next);
    return clone(next);
  }

  remove(id: string, revision: string, version: number): void {
    this.exact(id, revision, version);
    this.commit(this.records.filter(record => record.id !== id));
  }

  /** Marks the draft on disk before anything is delivered, so a crash or a lost answer never
   * reads as unsent, and refuses every other writer and sender until the result is in. */
  claim(id: string, revision: string, version: number): (outcome: ArtifactDraftOutcome) => void {
    const original = this.exact(id, revision, version);
    this.replace({ ...original, revision: randomUUID(), deliveryUncertain: true });
    this.sending.add(id);
    return outcome => {
      this.sending.delete(id);
      if (this.retired || outcome === 'uncertain') return;
      try {
        if (outcome === 'sent') this.commit(this.records.filter(record => record.id !== id));
        else this.replace(original);
      } catch {
        // telemetry-exempt: the saved mark already says "check first"; a finished send is never reported as failed.
      }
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
