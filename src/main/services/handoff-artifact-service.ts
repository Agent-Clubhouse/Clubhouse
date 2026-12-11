/** Main-owned artifact coordination. Receivers pull/save only after their own explicit human action. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { HANDOFF_ARTIFACT_LIMITS, HANDOFF_ARTIFACT_CHUNK_BYTES, HANDOFF_ARTIFACT_READ_LIMITS, HANDOFF_ARTIFACT_TRANSFER, supportsHandoffArtifactTransfer, HANDOFF_ARTIFACT_ROUTES, isArtifactId, parseHandoffArtifactOffer, type HandoffArtifactOffer } from '../../shared/handoff-artifacts';
import { parseHandoffTransferRequest } from '../../shared/handoff-transfer';
import { HandoffArtifactError, artifactFailure } from './handoff-artifact-errors';
import { openFrozenHandoffArtifact, type FrozenHandoffArtifact } from './handoff-artifact-files';
import { HandoffArtifactReadQueue } from './handoff-artifact-read-queue';
import { receiveHandoffArtifact } from './handoff-artifact-receiver';
import { reviewArtifactDestination, saveHandoffArtifact, unattendedArtifactDestination, type ArtifactDestinationPrompts, type ArtifactDestinationReview } from './handoff-artifact-save';
import { HandoffArtifactSelections, type ArtifactHumanDocument, type ArtifactAgentSourceAuthority } from './handoff-artifact-selections';
import { HandoffArtifactStore, type StoredHandoffArtifact } from './handoff-artifact-store';
import { HandoffTransferInterrupted, Staging } from './handoff-transfer-receiver';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS, type ArtifactPreviewValue, type NativeReceivedArtifactPreview, type ReceivedArtifactsView } from '../../shared/received-artifact-previews';
import { ArtifactPreviewNotReadyError, readArtifactPreviewContent, unstagedPreviewMetadata } from './artifact-preview-content';
import { ZipPreviewError, ZipPreviewBusyError } from './zip-preview';

export interface ArtifactTransport { machine: string; current(): void; post(route: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<{ status: number; body: unknown }> }
export interface ArtifactNetworkAuthority { machine: string; owner: string; current(): void }
export interface HumanArtifactOptions {
  machine: string; name(): string; currentApp(): void; incomingAllowed(): boolean;
  /** Positive current saved computer binding, private to main and never projected. */
  peerOwner(machine: string): string | undefined;
  captureTransport(machine: string, current: () => void, signal: AbortSignal): ArtifactTransport;
  roots(): Promise<{ sent: string; received: string }>;
  store?: HandoffArtifactStore; now?: () => number;
}
interface SourceFile { artifact?: FrozenHandoffArtifact; record: StoredHandoffArtifact; restored: boolean; agentCurrent?(): void; release?(): Promise<void>; cleanup?: Promise<void> }
interface ActiveOffer { document: ArtifactHumanDocument; controller: AbortController; posted: boolean; offer?: HandoffArtifactOffer; release?(): Promise<void>; registered?: boolean }
interface PreviewStage { artifact: FrozenHandoffArtifact; record: StoredHandoffArtifact; timer?: ReturnType<typeof setTimeout>; cleanup?: Promise<void>; retired?: boolean }
const fail = (code: 'refused' | 'busy' | 'invalid' | 'cancelled' | 'outcome_unknown' | 'incompatible_peer'): never => { throw new HandoffArtifactError(code); };
const terminal = (value: HandoffArtifactOffer) => ['saved', 'cancelled', 'declined', 'expired', 'failed'].includes(value.state);
/** Received states that still take Save or Decline. */
export const pendingReceivedState = (state: HandoffArtifactOffer['state']) => ['offered', 'transferring', 'verified'].includes(state);
const immutable = ({ state: _state, result: _result, ...value }: HandoffArtifactOffer) => value;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export class HumanArtifactService {
  private readonly store: HandoffArtifactStore;
  private readonly now: () => number;
  private readonly sources = new Map<string, SourceFile>();
  private readonly received = new Map<string, StoredHandoffArtifact>();
  private readonly offering = new Map<string, ActiveOffer>();
  private readonly saving = new Map<string, { document: ArtifactHumanDocument; controller: AbortController; preview?: boolean }>();
  private readonly previews = new Map<string, PreviewStage>();
  private previewReads = 0;
  private readonly readQueue = new HandoffArtifactReadQueue();
  private readonly reads = new Map<string, number>();
  private selections!: HandoffArtifactSelections;
  private roots!: { sent: string; received: string };
  private initialized?: Promise<void>;
  constructor(private readonly options: HumanArtifactOptions) { this.store = options.store ?? new HandoffArtifactStore(); this.now = options.now ?? Date.now; }
  private init(): Promise<void> {
    return this.initialized ??= (async () => {
      this.options.currentApp(); this.roots = await this.options.roots(); this.options.currentApp();
      const records = this.store.list(); // unreadable private journal cannot authorize cleanup or replacement
      for (const direction of ['sent', 'received'] as const) {
        const root = this.roots[direction];
        for (const id of await fs.promises.readdir(root)) {
          if (!isArtifactId(id)) return fail('refused');
          const value = records.find(item => item.offer.id === id && item.direction === direction);
          if (!value || value.offer.expiresAt <= this.now() || terminal(value.offer)) { await this.remove(root, id); continue; }
          if (direction === 'sent') this.sources.set(id, { record: value, restored: true }); else this.received.set(id, value);
        }
      }
      await this.store.prune(this.now(), new Set(), () => this.options.currentApp());
      this.selections = new HandoffArtifactSelections({ stagingRoot: this.roots.sent, now: this.now, externalResources: () => {
        const restored = [...this.sources.values()].filter(value => value.restored);
        return { count: restored.length, bytes: restored.reduce((sum, value) => sum + value.record.offer.manifest.file.size, 0)
          + [...this.received.values()].reduce((sum, value) => sum + value.offer.manifest.file.size, 0) };
      } });
    })();
  }
  private async remove(root: string, id: string): Promise<void> {
    const stage = new Staging(path.join(root, id)); await stage.directory(root, false);
    try { await fs.promises.lstat(stage.root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { stage.checkSync(); return; } throw error; }
    await stage.directory(stage.root, false); await stage.remove();
  }
  private async maintain(): Promise<void> {
    this.options.currentApp();
    const keep = new Set([...this.saving.keys(), ...[...this.offering.values()].flatMap(value => value.offer ? [value.offer.id] : [])]);
    for (const [id, value] of this.sources) if (value.record.offer.expiresAt <= this.now() && !keep.has(id)) {
      try { await this.cleanupSource(id); } catch { keep.add(id); /* telemetry-exempt: unsafe private-cache cleanup remains reserved */ }
    }
    for (const [id, value] of this.received) if ((value.offer.expiresAt <= this.now() || this.previews.get(id)?.retired) && !keep.has(id)) {
      try { await this.cleanupReceived(id); } catch { keep.add(id); /* telemetry-exempt: unsafe private-cache cleanup remains reserved */ }
    }
    await this.selections.sweep(); await this.store.prune(this.now(), keep, () => this.options.currentApp());
  }
  private sentBytes(): number {
    return this.selections.reservedBytes() + [...this.sources.values()].filter(value => value.restored)
      .reduce((sum, value) => sum + value.record.offer.manifest.file.size, 0);
  }
  private owner(machine: string): string { const owner = this.options.peerOwner(machine); if (!owner) return fail('refused'); return owner; }
  private guard(record: StoredHandoffArtifact, current: () => void): () => void {
    return () => {
      this.options.currentApp(); current();
      if ((record.direction === 'sent' ? record.offer.from.machine : record.offer.to.machine) !== this.options.machine) return fail('refused');
      const peer = record.direction === 'sent' ? record.offer.to.machine : record.offer.from.machine;
      if (this.owner(peer) !== record.owner || record.offer.expiresAt <= this.now()) return fail('refused');
    };
  }
  async pick(document: ArtifactHumanDocument, chooseFile: () => Promise<string | undefined>) {
    document.current(); await this.init(); document.current(); await this.maintain(); document.current(); return this.selections.pick(document, chooseFile);
  }
  async retire(document: ArtifactHumanDocument): Promise<void> {
    for (const value of this.offering.values()) if (value.document === document) value.controller.abort();
    for (const value of this.saving.values()) if (value.document === document) value.controller.abort();
    if (this.initialized) { await this.initialized; await this.selections.retire(document); }
  }
  private validateReply(raw: unknown, original: HandoffArtifactOffer): HandoffArtifactOffer {
    let reply: HandoffArtifactOffer;
    try { reply = parseHandoffArtifactOffer(raw); } catch { return fail('outcome_unknown'); }
    if (!isDeepStrictEqual(immutable(reply), immutable(original))) return fail('outcome_unknown'); return reply;
  }
  async offer(document: ArtifactHumanDocument, reference: string, machine: string): Promise<HandoffArtifactOffer> {
    document.current(); await this.init(); document.current();
    if (this.offering.has(reference)) return fail('busy');
    this.selections.assertAvailable(document, reference);
    return this.publishOffer(document, reference, machine, { actor: 'human', name: this.options.name() },
      async transport => this.selections.take(document, reference, transport), () => this.selections.cancel(document, reference));
  }
  /** Agent callers supply a main-owned file authority, never a human selection reference. */
  async offerAgentFile(authority: ArtifactAgentSourceAuthority, source: string, machine: string): Promise<HandoffArtifactOffer> {
    authority.current(); await this.init(); authority.current(); await this.maintain(); authority.current();
    if ([...this.sources.values()].filter(value => value.record.offer.to.machine === machine).length >= HANDOFF_ARTIFACT_LIMITS.perPeer) return fail('busy');
    return this.publishOffer(authority, `agent:${randomUUID()}`, machine, { actor: authority.actor, name: authority.name },
      transport => this.selections.prepareAgentSource(authority, source, transport));
  }
  private async publishOffer(document: ArtifactHumanDocument, reference: string, machine: string,
    sender: Pick<HandoffArtifactOffer['from'], 'actor' | 'name'>,
    take: (transport: ArtifactTransport) => Promise<ReturnType<HandoffArtifactSelections['take']>>, cancelDraft?: () => Promise<void>): Promise<HandoffArtifactOffer> {
    const active: ActiveOffer = { document, controller: new AbortController(), posted: false }; this.offering.set(reference, active);
    const current = () => { document.current(); if (active.controller.signal.aborted) return fail('cancelled'); };
    try {
      const transport = this.options.captureTransport(machine, current, active.controller.signal);
      const capability = await transport.post(HANDOFF_ARTIFACT_ROUTES.offers, { op: 'capabilities' }); current(); transport.current();
      if (capability.status === 404) return fail('incompatible_peer');
      if (capability.status !== 200 || !object(capability.body) || capability.body.accepts !== true) return fail('refused');
      if (capability.body.v !== 2 || capability.body.perFileBytes !== HANDOFF_ARTIFACT_LIMITS.perFileBytes
        || !supportsHandoffArtifactTransfer(capability.body.transfer)) return fail('incompatible_peer');
      const selected = await take(transport), at = this.now();
      active.release = selected.release;
      const offer = parseHandoffArtifactOffer({ v: 1, kind: 'artifact', id: selected.id, createdAt: at, expiresAt: at + HANDOFF_ARTIFACT_LIMITS.retentionMs,
        from: { machine: this.options.machine, ...sender }, to: { machine: selected.machine }, manifest: selected.artifact.manifest, state: 'offered' });
      active.offer = offer;
      const record: StoredHandoffArtifact = { offer: { ...offer, state: 'sending' }, direction: 'sent', owner: this.owner(selected.machine) };
      this.sources.set(offer.id, { artifact: selected.artifact, record, restored: false, release: selected.release, ...(sender.actor !== 'human' && { agentCurrent: () => document.current() }) });
      active.registered = true;
      const check = this.guard(record, () => { current(); selected.current(); transport.current(); });
      await this.store.transact(offer.id, check, old => { if (old) return fail('refused'); return record; }); check();
      active.posted = true;
      let response: Awaited<ReturnType<ArtifactTransport['post']>>;
      try { response = await transport.post(HANDOFF_ARTIFACT_ROUTES.offers, { op: 'offer', offer }); }
      catch (error) { if (error instanceof HandoffArtifactError && !error.indeterminate) active.posted = false; throw error; }
      check();
      if (response.status !== 200) return fail('outcome_unknown');
      const reply = this.validateReply(response.body, offer);
      await this.store.transact(offer.id, check, old => ({ ...old!, offer: reply })); return reply;
    } catch (error) {
      const failure = artifactFailure(error); failure.indeterminate = active.posted;
      // The human Send consumed the draft even when a capability probe refused before take().
      // Do not strand its source/quota until TTL or permit an implicit second offer from it.
      if (!active.release && !active.controller.signal.aborted && cancelDraft) {
        try { await cancelDraft(); }
        catch { failure.cleanupFailed = true; /* telemetry-exempt: private cleanup remains reserved, never log source paths */ }
      }
      throw failure;
    } finally {
      if (!active.posted && active.release) {
        try { if (active.registered && active.offer) await this.cleanupSource(active.offer.id); else await active.release(); }
        catch { /* telemetry-exempt: private cache remains reserved if safe cleanup fails */ }
      }
      if (this.offering.get(reference) === active) this.offering.delete(reference);
    }
  }
  async cancel(document: ArtifactHumanDocument, target: { reference: string } | { id: string }): Promise<HandoffArtifactOffer | undefined> {
    document.current(); await this.init(); document.current();
    if ('reference' in target) {
      const active = this.offering.get(target.reference);
      if (!active) { await this.selections.cancel(document, target.reference); return; }
      if (active.document !== document) return fail('refused'); active.controller.abort();
      if (!active.offer) { await this.selections.cancel(document, target.reference); return; }
      if (!active.posted) return;
      return this.cancel(document, { id: active.offer.id });
    }
    const record = this.store.get(target.id);
    if (!record || record.direction !== 'sent') return fail('refused');
    const controller = new AbortController(), check = this.guard(record, () => document.current());
    check(); const transport = this.options.captureTransport(record.offer.to.machine, check, controller.signal);
    const response = await transport.post(HANDOFF_ARTIFACT_ROUTES.offers, { op: 'cancel', offer: { ...record.offer, state: 'offered', result: undefined } }); check();
    if (response.status !== 200) return fail('outcome_unknown');
    const reply = this.validateReply(response.body, record.offer);
    await this.store.transact(record.offer.id, check, old => ({ ...old!, offer: reply }));
    if (terminal(reply)) await this.cleanupSource(record.offer.id);
    return reply;
  }
  async list(document: ArtifactHumanDocument, refresh?: string): Promise<Array<{ direction: StoredHandoffArtifact['direction']; offer: HandoffArtifactOffer }>> {
    document.current(); await this.init(); document.current(); await this.maintain(); document.current();
    if (refresh) {
      const record = this.store.get(refresh);
      if (!record || record.direction !== 'sent') return fail('refused');
      const check = this.guard(record, () => document.current()), controller = new AbortController();
      check(); const transport = this.options.captureTransport(record.offer.to.machine, check, controller.signal);
      const response = await transport.post(HANDOFF_ARTIFACT_ROUTES.offers, { op: 'status', id: refresh }); check();
      if (response.status !== 200) return fail('outcome_unknown');
      const reply = this.validateReply(response.body, record.offer);
      await this.store.transact(refresh, check, old => ({ ...old!, offer: reply }));
      if (terminal(reply)) await this.cleanupSource(refresh);
    }
    return this.store.list().map(({ direction, offer }) => ({ direction, offer: { ...offer, ...((offer.state === 'sending' || offer.state === 'saving' && !this.saving.has(offer.id)) && { state: 'unknown' as const }) } }));
  }
  async network(authority: ArtifactNetworkAuthority, raw: unknown): Promise<unknown> {
    this.options.currentApp(); authority.current();
    if (!object(raw) || typeof raw.op !== 'string') return fail('invalid');
    if (raw.op === 'capabilities' && Object.keys(raw).length === 1) return { v: 2, accepts: this.options.incomingAllowed(), perFileBytes: HANDOFF_ARTIFACT_LIMITS.perFileBytes, transfer: HANDOFF_ARTIFACT_TRANSFER };
    await this.init(); authority.current();
    await this.maintain(); authority.current();
    if (this.owner(authority.machine) !== authority.owner) return fail('refused');
    if (raw.op === 'status' && Object.keys(raw).length === 2 && isArtifactId(raw.id)) {
      const value = this.store.get(raw.id); authority.current();
      if (!value || value.direction !== 'received' || value.owner !== authority.owner || value.offer.from.machine !== authority.machine) return fail('refused');
      return value.offer.state === 'saving' && !this.saving.has(value.offer.id) ? { ...value.offer, state: 'unknown' } : value.offer;
    }
    if (!['offer', 'cancel'].includes(raw.op) || Object.keys(raw).length !== 2) return fail('invalid');
    let incoming: HandoffArtifactOffer;
    try { incoming = parseHandoffArtifactOffer(raw.offer); } catch { return fail('invalid'); }
    if (incoming.from.machine !== authority.machine || incoming.to.machine !== this.options.machine || incoming.state !== 'offered'
      || incoming.expiresAt <= this.now() || incoming.createdAt > this.now() + 5 * 60_000) return fail('refused');
    const value: StoredHandoffArtifact = { offer: incoming, direction: 'received', owner: authority.owner };
    let requireAdmission = raw.op === 'offer';
    const check = this.guard(value, () => { authority.current(); if (requireAdmission && !this.options.incomingAllowed()) return fail('refused'); });
    const result = await this.store.transact(incoming.id, check, old => {
      if (old && (old.direction !== 'received' || old.owner !== authority.owner || !isDeepStrictEqual(immutable(old.offer), immutable(incoming)))) return fail('refused');
      if (!old) { requireAdmission = true; check(); }
      const offer = old?.offer ?? incoming;
      return { ...value, offer: raw.op === 'cancel' && !terminal(offer) && !['saving', 'unknown'].includes(offer.state) ? { ...offer, state: 'cancelled' } : offer };
    }); check();
    if (result.offer.state === 'cancelled') {
      this.saving.get(incoming.id)?.controller.abort();
      if (!this.saving.has(incoming.id) && this.previews.has(incoming.id)) {
        try { await this.cleanupReceived(incoming.id); }
        catch { /* telemetry-exempt: cancelled private staging remains inaccessible and reserved if cleanup cannot be confirmed. */ }
      }
    }
    return result.offer.state === 'saving' && !this.saving.has(result.offer.id) ? { ...result.offer, state: 'unknown' } : result.offer;
  }
  private async cleanupSource(id: string): Promise<void> {
    const value = this.sources.get(id); if (!value) return;
    if (value.cleanup) return value.cleanup;
    const work = (async () => { if (value.release) await value.release(); else await this.remove(this.roots.sent, id); this.sources.delete(id); })();
    value.cleanup = work;
    try { await work; } finally { if (value.cleanup === work) delete value.cleanup; }
  }
  async decline(document: ArtifactHumanDocument, id: string): Promise<{ offer: HandoffArtifactOffer; cleanupFailed: boolean }> {
    document.current(); await this.init(); document.current();
    if (this.saving.has(id)) return fail('busy');
    const record = this.store.get(id);
    const pending = (value: StoredHandoffArtifact) => ['offered', 'transferring', 'verified', 'declined'].includes(value.offer.state);
    if (!record || record.direction !== 'received' || !pending(record)) return fail('refused');
    // Share the Save exclusion through journal publication and safe staging cleanup.
    const active = { document, controller: new AbortController() }; this.saving.set(id, active);
    const check = this.guard(record, () => {
      document.current(); if (active.controller.signal.aborted) return fail('cancelled');
      const original = this.store.get(id);
      if (!original || original.direction !== 'received' || original.owner !== record.owner
        || !isDeepStrictEqual(immutable(original.offer), immutable(record.offer)) || !pending(original)) return fail('refused');
    });
    try {
      const declined = await this.store.transact(id, check, old => {
        if (!old || old.direction !== record.direction || old.owner !== record.owner
          || !isDeepStrictEqual(immutable(old.offer), immutable(record.offer)) || !pending(old)) return fail('refused');
        return { ...old, offer: { ...old.offer, state: 'declined' } };
      });
      let cleanupFailed = false;
      this.received.set(id, declined); // Retain the reservation if private staging cannot be safely removed.
      try { await this.cleanupReceived(id); }
      catch { cleanupFailed = true; /* telemetry-exempt: declined receipt and private-cache cleanup are separate outcomes */ }
      return { offer: declined.offer, cleanupFailed };
    } finally { if (this.saving.get(id) === active) this.saving.delete(id); }
  }
  cancelSave(document: ArtifactHumanDocument, id: string): void | Promise<void> {
    document.current(); const active = this.saving.get(id);
    if (active) { if (active.document !== document) return fail('refused'); active.controller.abort(); return; }
    const cached = this.previews.get(id);
    if (!cached) return fail('refused');
    const record = this.previewRecord(id, () => document.current());
    if (record.owner !== cached.record.owner || !isDeepStrictEqual(immutable(record.offer), immutable(cached.record.offer))) return fail('refused');
    return this.cleanupReceived(id).catch(error => { const failure = artifactFailure(error); failure.cleanupFailed = true; throw failure; });
  }
  async transfer(authority: ArtifactNetworkAuthority, raw: unknown): Promise<{ body: unknown; current(): void }> {
    let request: ReturnType<typeof parseHandoffTransferRequest>;
    try { request = parseHandoffTransferRequest(raw); } catch { return fail('invalid'); }
    authority.current(); await this.init(); authority.current();
    const record = this.store.get(request.id), source = this.sources.get(request.id);
    if (!record || !source || record.direction !== 'sent' || record.offer.to.machine !== authority.machine || record.owner !== authority.owner || terminal(record.offer)) return fail('refused');
    const check = this.guard(record, () => {
      authority.current();
      if (record.offer.from.actor !== 'human') {
        if (!source.agentCurrent) return fail('refused'); // Restart cannot recreate an approved agent call.
        source.agentCurrent();
      }
      const now = this.store.get(request.id);
      if (!now || now.owner !== record.owner || terminal(now.offer)) return fail('refused'); source.artifact?.assertCurrent();
    });
    check();
    const all = [...this.reads.values()].reduce((sum, value) => sum + value, 0), count = this.reads.get(authority.machine) ?? 0;
    if (all >= HANDOFF_ARTIFACT_READ_LIMITS.total || count >= HANDOFF_ARTIFACT_READ_LIMITS.perPeer) return fail('busy');
    this.reads.set(authority.machine, count + 1);
    try {
      source.artifact ??= await openFrozenHandoffArtifact(path.join(this.roots.sent, request.id), record.offer.manifest, async () => check(), check); check();
      if (request.op === 'manifest') return { body: { manifest: source.artifact.manifest, transfer: HANDOFF_ARTIFACT_TRANSFER }, current: check };
      if (request.file !== 0 || request.offset > record.offer.manifest.file.size) return fail('invalid');
      const bytes = await source.artifact.read(request.offset, check); check();
      return { body: { offset: request.offset, totalBytes: record.offer.manifest.file.size, data: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'), eof: request.offset + bytes.length === record.offer.manifest.file.size }, current: check };
    } finally { const left = (this.reads.get(authority.machine) ?? 1) - 1; if (left) this.reads.set(authority.machine, left); else this.reads.delete(authority.machine); }
  }
  private previewRecord(id: string, current: () => void): StoredHandoffArtifact {
    current(); this.options.currentApp();
    if (!isArtifactId(id)) return fail('invalid');
    const record = this.store.get(id);
    if (!record || record.direction !== 'received' || !['offered', 'transferring', 'verified'].includes(record.offer.state)) return fail('refused');
    this.previewCheck(record, current)(); return record;
  }
  private previewCheck(record: StoredHandoffArtifact, current: () => void): () => void {
    return this.guard(record, () => {
      current(); if (!this.options.incomingAllowed()) return fail('refused');
      const latest = this.store.get(record.offer.id);
      if (!latest || latest.direction !== 'received' || latest.owner !== record.owner
        || !isDeepStrictEqual(immutable(latest.offer), immutable(record.offer))
        || !['offered', 'transferring', 'verified'].includes(latest.offer.state)) return fail('refused');
    });
  }
  private rememberPreview(record: StoredHandoffArtifact, artifact: FrozenHandoffArtifact): PreviewStage {
    const previous = this.previews.get(record.offer.id); if (previous?.timer) clearTimeout(previous.timer);
    const value: PreviewStage = { artifact, record };
    value.timer = setTimeout(() => {
      if (this.previews.get(record.offer.id) !== value) return;
      this.saving.get(record.offer.id)?.controller.abort();
      void this.cleanupReceived(record.offer.id).catch(() => {}); // telemetry-exempt: inaccessible cleanup failures retain their reservation for safe maintenance.
    }, Math.max(0, record.offer.expiresAt - this.now()));
    value.timer.unref?.(); this.previews.set(record.offer.id, value); return value;
  }
  private verifiedPreview(record: StoredHandoffArtifact): PreviewStage | undefined {
    const value = this.previews.get(record.offer.id);
    if (value && (value.retired || value.record.owner !== record.owner || value.record.direction !== record.direction
      || !isDeepStrictEqual(immutable(value.record.offer), immutable(record.offer)))) return fail('refused');
    value?.artifact.assertCurrent(); return value;
  }
  private async cleanupReceived(id: string, artifact?: FrozenHandoffArtifact): Promise<void> {
    this.options.currentApp(); const cached = this.previews.get(id);
    if (cached?.cleanup) return cached.cleanup;
    if (cached) cached.retired = true;
    const run = async () => {
      if (cached) await cached.artifact.cleanup(); else if (artifact) await artifact.cleanup(); else await this.remove(this.roots.received, id);
      if (cached?.timer) clearTimeout(cached.timer);
      if (this.previews.get(id) === cached) this.previews.delete(id);
      this.received.delete(id);
    };
    const work = run(); if (cached) cached.cleanup = work;
    try { await work; } catch (error) { if (cached) cached.cleanup = undefined; throw error; }
  }
  async listPreviews(current: () => void): Promise<ReceivedArtifactsView> {
    current(); await this.init(); current(); await this.maintain(); current();
    const artifacts: ReceivedArtifactsView['artifacts'] = [];
    for (const record of this.store.list()) {
      if (record.direction !== 'received' || !['offered', 'transferring', 'verified'].includes(record.offer.state)) continue;
      try { this.previewCheck(record, current)(); } catch (error) { if (error instanceof HandoffArtifactError && error.code === 'refused') continue; throw error; }
      const tooLarge = record.offer.manifest.file.size > RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes;
      let ready = false;
      const cached = this.verifiedPreview(record);
      if (!tooLarge && cached && !this.saving.has(record.offer.id)) { try { cached.artifact.assertCurrent(); ready = true; } catch { /* telemetry-exempt: a changed private stage is not advertised as ready. */ } }
      artifacts.push({ id: record.offer.id, name: record.offer.manifest.file.name, size: record.offer.manifest.file.size,
        reportedType: record.offer.manifest.inspection.detected, state: record.offer.state as 'offered' | 'transferring' | 'verified', expiresAt: record.offer.expiresAt,
        previewAvailable: ready, ...(!ready && { previewUnavailableReason: tooLarge ? 'preview_staging_limit' as const : 'not_staged' as const }) });
    }
    this.options.currentApp(); current(); return { version: 1, artifacts };
  }
  previewPublicationCurrent(id: string, current: () => void, requireStage = true): () => void {
    const original = this.previewRecord(id, current), check = this.previewCheck(original, current);
    let stage = this.previews.get(id);
    return () => {
      check();
      if (requireStage && original.offer.manifest.file.size <= RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes) {
        const cached = this.verifiedPreview(original); if (!cached) throw new ArtifactPreviewNotReadyError();
        stage ??= cached; if (cached !== stage) return fail('refused');
        stage.artifact.assertCurrent();
      }
    };
  }
  inboxPublicationCurrent(view: ReceivedArtifactsView, current: () => void): () => void {
    const checks = view.artifacts.map(row => {
      const original = this.previewRecord(row.id, current), check = this.previewCheck(original, current);
      const stage = row.previewAvailable ? this.verifiedPreview(original) : undefined;
      return () => { check(); if (row.previewAvailable && (!stage || this.verifiedPreview(original) !== stage)) throw new ArtifactPreviewNotReadyError(); };
    });
    return () => { this.options.currentApp(); current(); checks.forEach(check => check()); };
  }
  /** Read-only for phone GET. Opening an existing stage verifies it; no network/download is reachable. */
  async readPreview(id: string, current: () => void, mode: 'desktop' | 'phone', ownPreparation?: AbortController): Promise<NativeReceivedArtifactPreview> {
    current(); await this.init(); current();
    const record = this.previewRecord(id, current), check = this.previewCheck(record, current);
    const busy = () => { const active = this.saving.get(id); return !!active && !(active.preview && active.controller === ownPreparation); };
    if (busy()) throw new ZipPreviewBusyError();
    const metadata = { name: record.offer.manifest.file.name, size: record.offer.manifest.file.size, reportedType: record.offer.manifest.inspection.detected };
    if (metadata.size > RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes) { check(); return unstagedPreviewMetadata(metadata); }
    if (record.offer.state !== 'verified' || !this.received.has(id)) throw new ArtifactPreviewNotReadyError();
    if (this.previewReads >= 2) throw new ZipPreviewBusyError();
    this.previewReads++;
    try {
      let cached = this.verifiedPreview(record);
      if (!cached) {
        const artifact = await openFrozenHandoffArtifact(path.join(this.roots.received, id), record.offer.manifest, async () => check(), check);
        check(); cached = this.rememberPreview(record, artifact);
      }
      const artifact = cached.artifact;
      const currentStage = () => {
        check(); if (busy()) throw new ZipPreviewBusyError();
        if (cached!.retired || !this.previews.has(id) || this.previews.get(id)?.retired) return fail('refused');
        artifact.assertCurrent();
      };
      const result = await readArtifactPreviewContent({ ...metadata, current: currentStage, read: async (offset, length) => {
        currentStage(); const out = Buffer.alloc(length); let read = 0;
        while (read < length) {
          const chunk = await artifact.read(offset + read, currentStage, Math.min(length - read, HANDOFF_ARTIFACT_CHUNK_BYTES)); currentStage();
          const count = Math.min(chunk.length, length - read); if (!count) return fail('refused');
          chunk.copy(out, read, 0, count); read += count;
        }
        currentStage(); return out;
      } }, mode);
      currentStage(); return result;
    } finally { this.previewReads--; }
  }
  /** Only the native human IPC handler calls this preparation action. Phone GET never does. */
  async preview(document: ArtifactHumanDocument, id: string): Promise<ArtifactPreviewValue> {
    document.current(); await this.init(); document.current();
    const record = this.previewRecord(id, () => document.current());
    if (record.offer.manifest.file.size <= RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes) {
      if (this.saving.has(id) || [...this.saving.values()].filter(value => value.preview).length >= 2) return fail('busy');
      const active = { document, controller: new AbortController(), preview: true }; this.saving.set(id, active);
      const timer = setTimeout(() => active.controller.abort(), Math.max(0, record.offer.expiresAt - this.now())); timer.unref?.();
      const check = this.previewCheck(record, () => { document.current(); if (active.controller.signal.aborted) return fail('cancelled'); });
      try {
        check();
        const old = this.verifiedPreview(record);
        if (old) old.artifact.assertCurrent();
        else if (record.offer.state === 'verified' && this.received.has(id)) {
          const artifact = await openFrozenHandoffArtifact(path.join(this.roots.received, id), record.offer.manifest, async () => check(), check);
          check(); this.rememberPreview(record, artifact);
        } else {
          const peer = record.offer.from.machine, held = [...this.received.values()];
          if (!this.received.has(id) && (held.length >= HANDOFF_ARTIFACT_LIMITS.active || held.filter(value => value.offer.from.machine === peer).length >= HANDOFF_ARTIFACT_LIMITS.perPeer
            || this.sentBytes() + held.reduce((sum, value) => sum + value.offer.manifest.file.size, 0) + record.offer.manifest.file.size > HANDOFF_ARTIFACT_LIMITS.totalBytes)) return fail('busy');
          this.received.set(id, record);
          const transport = this.options.captureTransport(peer, check, active.controller.signal);
          await this.store.transact(id, check, old => ({ ...old!, offer: { ...old!.offer, state: 'transferring' } }));
          const artifact = await receiveHandoffArtifact({ id, stagingRoot: this.roots.received, manifest: record.offer.manifest, signal: active.controller.signal,
            authorize: async () => check(), current: check, request: async (request, signal) => {
              const reply = await this.readQueue.run(peer, signal!, check, () => transport.post(HANDOFF_ARTIFACT_ROUTES.transfer, request, signal)); check();
              if (reply.status !== 200) return fail('refused'); return reply.body;
            } });
          const saved = await this.store.transact(id, check, old => ({ ...old!, offer: { ...old!.offer, state: 'verified' } }));
          check(); this.received.set(id, saved); this.rememberPreview(saved, artifact);
        }
        check();
        const preview = await this.readPreview(id, check, 'desktop', active.controller); check();
        return { kind: 'preview', offer: this.previewRecord(id, check).offer, preview };
      } catch (error) {
        if (error instanceof ZipPreviewError) { check(); return { kind: 'unavailable', offer: this.previewRecord(id, check).offer, error: 'zip_preview_unavailable', reason: error.reason }; }
        if (error instanceof ZipPreviewBusyError) { check(); return fail('busy'); }
        const failure = artifactFailure(error);
        try { await this.cleanupReceived(id); } catch { failure.cleanupFailed = true; /* telemetry-exempt: failed safe cleanup stays reserved and inaccessible. */ }
        throw failure;
      } finally {
        clearTimeout(timer);
        if (active.controller.signal.aborted && this.previews.has(id)) {
          try { await this.cleanupReceived(id); } catch { /* telemetry-exempt: cancelled preview cleanup remains reserved if its original stage cannot be safely removed. */ }
        }
        if (this.saving.get(id) === active) this.saving.delete(id);
      }
    }
    try {
      const preview = await this.readPreview(id, () => document.current(), 'desktop'); document.current();
      return { kind: 'preview', offer: this.previewRecord(id, () => document.current()).offer, preview };
    } catch (error) {
      if (error instanceof ZipPreviewError) return { kind: 'unavailable', offer: this.previewRecord(id, () => document.current()).offer, error: 'zip_preview_unavailable', reason: error.reason };
      if (error instanceof ZipPreviewBusyError) return fail('busy'); throw error;
    }
  }
  async save(document: ArtifactHumanDocument, id: string, prompts: ArtifactDestinationPrompts): Promise<{ offer: HandoffArtifactOffer; cleanupFailed: boolean; savedAs: string }> {
    return this.saveTo(document, id, (artifact, authority) => reviewArtifactDestination(artifact, authority, prompts));
  }
  /** A paired device's Accept (#5167): main picks the folder (Downloads); the save never replaces a file. */
  async saveUnattended(document: ArtifactHumanDocument, id: string, folder: string): Promise<{ offer: HandoffArtifactOffer; cleanupFailed: boolean; savedAs: string }> {
    return this.saveTo(document, id, (artifact, authority) => unattendedArtifactDestination(artifact, authority, folder));
  }
  /** Received offers still waiting on an answer, after restoring the private journal. */
  async pendingReceived(current: () => void): Promise<StoredHandoffArtifact[]> {
    current(); await this.init(); current();
    return this.store.list().filter(value => {
      if (value.direction !== 'received' || !pendingReceivedState(value.offer.state)) return false;
      // The same offers File offers lists: a changed or unpaired sender, or receiving turned off, hides them.
      try { this.previewCheck(value, current)(); return true; } catch (error) { if (error instanceof HandoffArtifactError && error.code === 'refused') return false; throw error; }
    });
  }
  /** Every committed journal change, for Needs you (#5167). Listeners get offers only through their own projection. */
  onRecordsChanged(listener: (records: StoredHandoffArtifact[]) => void): () => void { return this.store.onCommit(listener); }
  private async saveTo(document: ArtifactHumanDocument, id: string,
    review: (artifact: FrozenHandoffArtifact, authority: { authorize(): Promise<void>; current(): void }) => Promise<ArtifactDestinationReview>): Promise<{ offer: HandoffArtifactOffer; cleanupFailed: boolean; savedAs: string }> {
    document.current(); await this.init(); document.current();
    if (this.saving.has(id)) return fail('busy');
    const record = this.store.get(id);
    if (!record || record.direction !== 'received' || !['offered', 'transferring', 'verified'].includes(record.offer.state)) return fail('refused');
    const active = { document, controller: new AbortController() }; this.saving.set(id, active);
    let applied = false;
    const check = this.guard(record, () => {
      document.current(); if (active.controller.signal.aborted) return fail('cancelled');
      if (!this.options.incomingAllowed()) return fail('refused');
      const now = this.store.get(id); if (!now || !['offered', 'transferring', 'verified', 'saving', 'saved'].includes(now.offer.state)) return fail('refused');
    });
    try {
      check(); const cached = this.verifiedPreview(record);
      const transport = cached ? undefined : this.options.captureTransport(record.offer.from.machine, check, active.controller.signal);
      const peer = record.offer.from.machine, held = [...this.received.values()];
      if (!this.received.has(id) && (held.length >= HANDOFF_ARTIFACT_LIMITS.active || held.filter(value => value.offer.from.machine === peer).length >= HANDOFF_ARTIFACT_LIMITS.perPeer
        || this.sentBytes() + held.reduce((sum, value) => sum + value.offer.manifest.file.size, 0) + record.offer.manifest.file.size > HANDOFF_ARTIFACT_LIMITS.totalBytes)) return fail('busy');
      this.received.set(id, record);
      let artifact: FrozenHandoffArtifact;
      if (cached) { check(); cached.artifact.assertCurrent(); artifact = cached.artifact; }
      else {
        await this.store.transact(id, check, old => ({ ...old!, offer: { ...old!.offer, state: 'transferring' } }));
        artifact = await receiveHandoffArtifact({ id, stagingRoot: this.roots.received, manifest: record.offer.manifest, signal: active.controller.signal, authorize: async () => check(), current: check,
          request: async (request, signal) => {
            let reply: Awaited<ReturnType<ArtifactTransport['post']>>;
            try { reply = await this.readQueue.run(peer, signal!, check, () => transport!.post(HANDOFF_ARTIFACT_ROUTES.transfer, request, signal)); }
            catch (error) {
              check();
              if (error instanceof HandoffArtifactError && ['interrupted', 'transport_retired'].includes(error.code)) throw new HandoffTransferInterrupted();
              throw error;
            }
            check(); if (reply.status === 503) throw new HandoffTransferInterrupted(); if (reply.status !== 200) return fail('refused'); return reply.body;
          } });
        await this.store.transact(id, check, old => ({ ...old!, offer: { ...old!.offer, state: 'verified' } }));
      }
      const destination = await review(artifact, { authorize: async () => check(), current: check });
      const result = await saveHandoffArtifact({ artifact, destination, authorize: async () => check(), current: check,
        beforeCommit: async () => { await this.store.transact(id, check, old => ({ ...old!, offer: { ...old!.offer, state: 'saving' } })); } });
      applied = true;
      const saved = await this.store.transact(id, check, old => ({ ...old!, offer: { ...old!.offer, state: 'saved', result: result.receipt } }));
      let cleanupFailed = result.cleanupFailed;
      try { await this.cleanupReceived(id, artifact); } catch { cleanupFailed = true; /* telemetry-exempt: known save and private-cache cleanup are separate outcomes */ }
      return { offer: saved.offer, cleanupFailed, savedAs: result.savedAs };
    } catch (caught) {
      let error = caught;
      if (error instanceof HandoffTransferInterrupted) {
        // A cancel/retirement after receiver teardown must still release owned staging.
        try { check(); }
        catch (retired) { error = artifactFailure(retired); } // telemetry-exempt: use the normal cleanup/reservation-release path.
        if (error instanceof HandoffTransferInterrupted) throw new HandoffArtifactError('interrupted');
      }
      const failure = applied ? new HandoffArtifactError('outcome_unknown') : artifactFailure(error);
      try { await this.cleanupReceived(id); }
      catch { failure.cleanupFailed = true; /* telemetry-exempt: never follow a retired private cache path */ }
      throw failure;
    }
    finally { if (this.saving.get(id) === active) this.saving.delete(id); }
  }
}
