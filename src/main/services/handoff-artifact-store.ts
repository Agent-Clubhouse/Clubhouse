import { serialQueue } from '../util/serial-queue';
/** Private journal. Callers project offer only; the pairing owner never enters a wire/IPC DTO. */
import { isDeepStrictEqual } from 'util';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { artifactMetadataFindings, canonicalHandoffArtifactManifest, HANDOFF_ARTIFACT_LIMITS, parseHandoffArtifactOffer, type HandoffArtifactOffer } from '../../shared/handoff-artifacts';
import { scanHandoffSecrets } from '../../shared/handoff-secrets';
import { peekStoredSettingsSync, replaceFile } from './settings-store';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { isRecord } from '../../shared/records';

export interface StoredHandoffArtifact { offer: HandoffArtifactOffer; direction: 'sent' | 'received'; owner: string }
interface ArtifactFile { v: 1; records: StoredHandoffArtifact[] }
const invalid = (): never => { throw new HandoffArtifactError('invalid'); };
function record(raw: unknown): StoredHandoffArtifact {
  if (!isRecord(raw) || Object.keys(raw).some(key => !['offer', 'direction', 'owner'].includes(key))
    || !['sent', 'received'].includes(String(raw.direction)) || typeof raw.owner !== 'string' || !/^[a-zA-Z0-9:_-]{16,512}$/.test(raw.owner)) return invalid();
  let offer: HandoffArtifactOffer;
  try { offer = parseHandoffArtifactOffer(raw.offer); } catch { /* telemetry-exempt: an unparseable stored offer is a closed invalid result */ return invalid(); }
  if (createHash('sha256').update(canonicalHandoffArtifactManifest(offer.manifest)).digest('hex') !== offer.manifest.manifest_sha256) return invalid();
  const findings = [...artifactMetadataFindings(offer.manifest), ...scanHandoffSecrets('artifact-offer.json', Buffer.from(JSON.stringify(offer)))];
  if (findings.length) throw new HandoffArtifactError('secret_blocked', findings);
  return { offer, direction: raw.direction as StoredHandoffArtifact['direction'], owner: raw.owner };
}
function file(raw: unknown): ArtifactFile {
  if (!isRecord(raw) || raw.v !== 1 || Object.keys(raw).some(key => key !== 'v' && key !== 'records')
    || !Array.isArray(raw.records) || raw.records.length > HANDOFF_ARTIFACT_LIMITS.records) return invalid();
  const records = raw.records.map(record);
  if (new Set(records.map(value => value.offer.id)).size !== records.length) return invalid();
  return { v: 1, records };
}
const immutable = (value: StoredHandoffArtifact) => {
  const { state: _state, result: _result, ...offer } = value.offer;
  return { offer, direction: value.direction, owner: value.owner };
};

/** A failed/ambiguous disk write blocks further writes; only committed snapshots are readable. */
export class HandoffArtifactStore {
  private committed?: ArtifactFile;
  private source?: { value: ArtifactFile | 'missing'; stamp?: string };
  private directory?: string;
  private blocked = false;
  private readonly lock = serialQueue();
  private readonly listeners = new Set<(records: StoredHandoffArtifact[]) => void>();
  /** Called after each committed change with the committed records. A listener cannot affect the commit. */
  onCommit(listener: (records: StoredHandoffArtifact[]) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notify(): void {
    for (const listener of this.listeners) {
      try { listener(structuredClone(this.committed?.records ?? [])); }
      catch { /* telemetry-exempt: a projection listener failing never changes a committed journal */ }
    }
  }
  private readPrimary(): { value: ArtifactFile | 'missing'; stamp?: string } {
    this.directory ??= app.getPath('userData');
    if (app.getPath('userData') !== this.directory) return invalid();
    const name = path.join(this.directory, 'artifact-handoffs.json');
    let before: fs.BigIntStats;
    try { before = fs.lstatSync(name, { bigint: true }); }
    catch (error) { /* telemetry-exempt: ENOENT is an absent store; anything else is a closed invalid result */ if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: 'missing' }; return invalid(); }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 1024n * 1024n) return invalid();
    const stamp = (value: fs.BigIntStats) => [value.dev, value.ino, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
    const raw = peekStoredSettingsSync('artifact-handoffs.json', { maxBytes: 1024 * 1024 });
    if (!isRecord(raw) || app.getPath('userData') !== this.directory || stamp(fs.lstatSync(name, { bigint: true })) !== stamp(before)) return invalid();
    return { value: file(raw), stamp: stamp(before) };
  }
  private snapshot(): ArtifactFile {
    if (!this.committed) {
      if (this.blocked) throw new HandoffArtifactError('refused');
      try { this.source = this.readPrimary(); }
      catch { this.blocked = true; throw new HandoffArtifactError('refused'); }
      this.committed = this.source.value === 'missing' ? { v: 1, records: [] } : structuredClone(this.source.value);
      // A previous process cannot prove whether a dispatched native save happened.
      for (const value of this.committed.records) if (value.offer.state === 'saving' || value.offer.state === 'sending') value.offer.state = 'unknown';
    }
    return this.committed;
  }
  private async commit(updated: ArtifactFile, current: () => void): Promise<void> {
    let guardFailure: unknown;
    const check = () => {
      try {
        current();
        let observed: ReturnType<HandoffArtifactStore['readPrimary']>;
        try { observed = this.readPrimary(); }
        catch { this.blocked = true; throw new HandoffArtifactError('changed'); }
        if (!isDeepStrictEqual(observed, this.source)) { this.blocked = true; throw new HandoffArtifactError('changed'); }
      } catch (error) { guardFailure = error; throw error; }
    };
    const encoded = JSON.stringify(updated);
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw new HandoffArtifactError('bounds_exceeded');
    try { await replaceFile(path.join(this.directory!, 'artifact-handoffs.json'), encoded, 0o600, { prepare: async () => check(), check }); }
    catch (error) {
      if (error === guardFailure) throw error; // known pre-dispatch authority or primary-file refusal
      this.blocked = true; throw new HandoffArtifactError('outcome_unknown');
    }
    try {
      const observed = this.readPrimary();
      if (!isDeepStrictEqual(observed.value, updated)) throw new HandoffArtifactError('changed');
      this.source = observed; this.committed = updated;
    } catch { this.blocked = true; throw new HandoffArtifactError('outcome_unknown'); }
    this.notify();
    current();
  }
  get(id: string): StoredHandoffArtifact | undefined {
    const value = this.snapshot().records.find(item => item.offer.id === id); return value && structuredClone(value);
  }
  list(): StoredHandoffArtifact[] { return structuredClone(this.snapshot().records); }
  transact(id: string, current: () => void, change: (old: StoredHandoffArtifact | undefined) => Promise<StoredHandoffArtifact> | StoredHandoffArtifact): Promise<StoredHandoffArtifact> {
    const work = async () => {
      current(); const snapshot = this.snapshot();
      if (this.blocked) throw new HandoffArtifactError('outcome_unknown');
      const before = snapshot.records.find(value => value.offer.id === id);
      const next = record(await change(before && structuredClone(before))); current();
      if (next.offer.id !== id || before && !isDeepStrictEqual(immutable(before), immutable(next))) throw new HandoffArtifactError('changed');
      if (!before && snapshot.records.length >= HANDOFF_ARTIFACT_LIMITS.records) throw new HandoffArtifactError('busy');
      if (before && ['saved', 'cancelled', 'declined', 'expired', 'failed'].includes(before.offer.state) && !isDeepStrictEqual(before, next)) throw new HandoffArtifactError('refused');
      if (before && isDeepStrictEqual(before, next)) return structuredClone(before);
      const updated: ArtifactFile = { v: 1, records: [...snapshot.records.filter(value => value.offer.id !== id), next] };
      await this.commit(updated, current); return structuredClone(next);
    };
    return this.lock(work);
  }
  prune(now: number, keep: ReadonlySet<string>, current: () => void): Promise<void> {
    const work = async () => {
      current(); const snapshot = this.snapshot();
      if (this.blocked || !Number.isSafeInteger(now) || now < 0) throw new HandoffArtifactError('refused');
      const records = snapshot.records.filter(value => value.offer.expiresAt > now || keep.has(value.offer.id));
      if (records.length !== snapshot.records.length) await this.commit({ v: 1, records }, current);
    };
    return this.lock(work);
  }
}
