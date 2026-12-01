/** Main-owned operation model. Production adapters must supply actual commit fences. */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { canonical } from '../../shared/canonical';
import { RELATIONSHIP_LIMITS as LIMIT, parseRelationshipAction, parseRelationshipSelection, relationshipActionRefusal,
  type RelationshipAction, type RelationshipAdmission, type RelationshipOutcome, type RelationshipSelection, type RelationshipView } from '../../shared/remote-relationships';
import type { SettingsCommitPrecondition } from './settings-store';

interface Claims {
  kind: 'intent'; version: 1; epoch: string; id: string; expiresAt: number; owner: string;
  selection: RelationshipSelection; revision: string; action: RelationshipAction;
}
interface RecordState { token: string; outcome: RelationshipOutcome; finishedAt?: number }
export interface RelationshipDependencies {
  read(selection: RelationshipSelection): Promise<Omit<RelationshipView, 'epoch' | 'readToken'>>;
  /** Rechecks original target/source identity after I/O; must not adopt replacement authority. */
  prepare(original: RelationshipView): Promise<void>;
  /** Local writers receive this exact original main-owned precondition through their commit. */
  commit(selection: RelationshipSelection, action: RelationshipAction, original: RelationshipView, fence: SettingsCommitPrecondition): Promise<{ changed: boolean }>;
}
export class RelationshipError extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}
const refuse = (code: string): RelationshipOutcome => ({ state: 'refused', code, notDispatched: true });

export class RemoteRelationships {
  readonly epoch = randomUUID();
  private readonly secret = randomBytes(32);
  private readonly records = new Map<string, RecordState>();
  private readonly chains = new Map<string, Promise<RelationshipOutcome>>();
  private latestWall: number;
  private latestElapsed: number;
  constructor(private readonly deps: RelationshipDependencies, private readonly wall = Date.now, private readonly elapsed = () => performance.now()) {
    this.latestWall = wall(); this.latestElapsed = elapsed();
  }
  private now() {
    const mono = this.elapsed();
    this.latestWall = Math.max(this.wall(), this.latestWall + Math.max(0, mono - this.latestElapsed));
    this.latestElapsed = Math.max(this.latestElapsed, mono);
    return Math.floor(this.latestWall);
  }
  private signature(bytes: string) { return createHmac('sha256', this.secret).update(bytes).digest('base64url'); }
  private sign(value: unknown) {
    const bytes = Buffer.from(canonical(value)).toString('base64url');
    return `${bytes}.${this.signature(bytes)}`;
  }
  private verified(token: string): unknown {
    if (typeof token !== 'string' || token.length > 8192) throw new RelationshipError('invalid_relationship_admission');
    const parts = token.split('.');
    if (parts.length !== 2) throw new RelationshipError('invalid_relationship_admission');
    const expected = Buffer.from(this.signature(parts[0]));
    const actual = Buffer.from(parts[1]);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new RelationshipError('invalid_relationship_admission');
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  }
  private decode(owner: string, admission: RelationshipAdmission): Claims {
    if (!admission || admission.version !== 1 || admission.epoch !== this.epoch) throw new RelationshipError('invalid_relationship_admission');
    const claims = this.verified(admission.token) as Claims;
    if (claims.kind !== 'intent' || typeof claims.id !== 'string' || !claims.id || !Number.isSafeInteger(claims.expiresAt)) throw new RelationshipError('invalid_relationship_admission');
    if (claims.owner !== owner || claims.epoch !== this.epoch || claims.id !== admission.id || claims.expiresAt !== admission.expiresAt) throw new RelationshipError('relationship_owner_changed', 403);
    return claims;
  }
  private prune() {
    const now = this.now();
    for (const [id, record] of this.records) if (record.finishedAt !== undefined && record.finishedAt + LIMIT.receiptMs <= now) this.records.delete(id);
  }
  private async serialize(claims: Claims, run: () => Promise<RelationshipOutcome>): Promise<RelationshipOutcome> {
    const pair = claims.action.kind === 'connect' ? [claims.selection.agentId, claims.action.targetId]
      : [claims.action.fromId, claims.action.toId];
    const key = canonical(pair.sort());
    const prior = this.chains.get(key) ?? Promise.resolve({ state: 'pending' } as RelationshipOutcome);
    const next = prior.catch(() => {
      // telemetry-exempt: the prior operation reported its own outcome/authority failure.
    }).then(run);
    this.chains.set(key, next);
    try { return await next; } finally { if (this.chains.get(key) === next) this.chains.delete(key); }
  }
  async read(owner: string, selection: RelationshipSelection, current: () => void): Promise<RelationshipView> {
    current(); const selected = parseRelationshipSelection(selection);
    const view = await this.deps.read(selected);
    current();
    if (view.version !== 1 || view.selection.projectId !== selected.projectId || view.selection.agentId !== selected.agentId
      || view.directions.length > LIMIT.rows || view.candidates.length > LIMIT.candidates || !view.revision) throw new RelationshipError('invalid_relationship_view');
    const readToken = this.sign({ kind: 'read', owner, epoch: this.epoch, selection: selected, revision: view.revision, expiresAt: this.now() + LIMIT.admissionMs });
    current();
    return structuredClone({ ...view, epoch: this.epoch, readToken });
  }
  /** Admission is bookkeeping behind a human click, not an extra human approval. */
  async admit(owner: string, selection: RelationshipSelection, readToken: string, raw: RelationshipAction, current: () => void): Promise<RelationshipAdmission> {
    current(); const action = parseRelationshipAction(raw);
    const reviewed = this.verified(readToken) as { kind: string; owner: string; epoch: string; selection: RelationshipSelection; revision: string; expiresAt: number };
    if (reviewed.kind !== 'read' || reviewed.owner !== owner || reviewed.epoch !== this.epoch || canonical(reviewed.selection) !== canonical(parseRelationshipSelection(selection))) throw new RelationshipError('relationship_owner_changed', 403);
    if (this.now() >= reviewed.expiresAt) throw new RelationshipError('relationship_read_expired');
    const view = await this.read(owner, selection, current);
    if (view.revision !== reviewed.revision) throw new RelationshipError('relationship_revision_changed');
    if (this.now() >= reviewed.expiresAt) throw new RelationshipError('relationship_read_expired');
    const reason = relationshipActionRefusal(view, action);
    if (reason) throw new RelationshipError(reason);
    this.prune();
    if (this.records.size >= LIMIT.receipts) throw new RelationshipError('relationship_capacity', 429);
    const claims: Claims = { kind: 'intent', version: 1, epoch: this.epoch, id: randomUUID(), expiresAt: this.now() + LIMIT.admissionMs, owner,
      selection: { ...view.selection }, revision: view.revision, action };
    current();
    return { version: 1, epoch: this.epoch, id: claims.id, expiresAt: claims.expiresAt, token: this.sign(claims) };
  }
  async submit(owner: string, admission: RelationshipAdmission, current: () => void): Promise<RelationshipOutcome> {
    current(); const claims = this.decode(owner, admission); this.prune();
    const existing = this.records.get(claims.id);
    if (existing) {
      if (existing.token !== admission.token) throw new RelationshipError('relationship_intent_conflict');
      current(); return existing.outcome;
    }
    if (this.now() >= claims.expiresAt) return refuse('relationship_admission_expired');
    if (this.records.size >= LIMIT.receipts) return refuse('relationship_capacity');
    // Reserve BEFORE the first await, so duplicates cannot race discovery/commit.
    const record: RecordState = { token: admission.token, outcome: { state: 'pending' } };
    this.records.set(claims.id, record);
    return this.serialize(claims, async () => {
    let attempted = false;
    let commitEntered = false;
    try {
      const view = await this.read(owner, claims.selection, current);
      const reason = view.revision !== claims.revision ? 'relationship_revision_changed' : relationshipActionRefusal(view, claims.action);
      if (reason) { record.outcome = refuse(reason); return record.outcome; }
      const fence: SettingsCommitPrecondition = {
        prepare: async () => { await this.deps.prepare(view); current(); },
        check: () => {
          current();
          if (this.now() >= claims.expiresAt) throw new RelationshipError('relationship_admission_expired');
          attempted = true;
        },
      };
      await fence.prepare();
      commitEntered = true;
      const result = await this.deps.commit(claims.selection, claims.action, view, fence);
      if (!attempted) throw new RelationshipError('relationship_commit_unfenced');
      record.outcome = { state: 'completed', changed: result.changed };
      current();
      return record.outcome;
    } catch (error) {
      // telemetry-exempt: normalized outcome reaches the human; private adapter errors are not reflected.
      record.outcome = attempted || commitEntered ? { state: 'unknown' } : refuse(error instanceof RelationshipError ? error.code : 'relationship_not_dispatched');
      current(); // Retired original pairing never receives a private result.
      return record.outcome;
    } finally { record.finishedAt = this.now(); }
    });
  }
  status(owner: string, admission: RelationshipAdmission, current: () => void): RelationshipOutcome {
    current(); const claims = this.decode(owner, admission); this.prune();
    const record = this.records.get(claims.id);
    current(); return record?.token === admission.token ? record.outcome : { state: 'unknown' };
  }
}
