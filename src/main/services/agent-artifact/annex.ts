import { createHash, randomUUID } from 'crypto';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactsCapability, type AgentArtifactChunk, type AgentArtifactDataOperation, type AgentArtifactDelta, type AgentArtifactVersion } from '../../../shared/agent-artifact-types';
import { artifactJson, artifactOperation } from './validation';
import { artifactIdentityKey, artifactResourceName, type AgentArtifactVerifiedResource } from './snapshot-store';
import { agentArtifactRateBudget } from './data-store';
import type { AgentArtifactManager } from './manager';

export const AGENT_ARTIFACTS_CAPABILITY: AgentArtifactsCapability = Object.freeze({ version: 1, snapshot: true, data: true, subscribe: true, caps: CAPS });
export function negotiateAgentArtifacts(raw: unknown): AgentArtifactsCapability {
  artifactJson(raw, 8192);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('agent-artifact:peer-update-required');
  const value = raw as Record<string, unknown>, caps = value.caps as Record<string, unknown>;
  if (value.version !== 1 || !caps || typeof caps !== 'object' || Object.keys(value).some(key => !['version', 'snapshot', 'data', 'subscribe', 'caps'].includes(key)) || !['snapshot', 'data', 'subscribe'].every(key => typeof value[key] === 'boolean') || Object.keys(caps).some(key => !Object.prototype.hasOwnProperty.call(CAPS, key))) throw new Error('agent-artifact:peer-update-required');
  const negotiated: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const key of Object.keys(CAPS) as Array<keyof typeof CAPS>) {
    if (!Number.isSafeInteger(caps[key]) || Number(caps[key]) < 1) throw new Error('agent-artifact:peer-update-required');
    negotiated[key] = Math.min(CAPS[key], Number(caps[key]));
  }
  return { version: 1, snapshot: value.snapshot as boolean, data: value.data as boolean, subscribe: value.subscribe as boolean, caps: negotiated as unknown as typeof CAPS };
}
export interface AgentArtifactRemoteAuthority {
  /** Host-authenticated paired desktop + pairing incarnation, never a wire field. */
  owner: string; current(): void;
  /** Stable pairing/server/link fence across requests, independent of a completed request. */
  leaseCurrent(): void;
  /** Original transport link, independent of a completed/cancelled individual request. */
  linkLive(): boolean;
}
interface Transfer { owner: string; admissionId: string; identity: ReturnType<AgentArtifactManager['remoteIdentity']>; manifest: AgentArtifactVersion; entry: number; offset: number; expires: number; expiryTimer: ReturnType<typeof setTimeout>; current(): void; chunkBytes: number; resource?: AgentArtifactVerifiedResource }
interface Subscription { owner: string; artifact: string; admissionId: string; expires: number; current(): void; stop(): void; delta: AgentArtifactDelta | null }
interface Admission { owner: string; artifact: string; agentId: string; artifactId: string; expires: number; current(): void }
const closed = (raw: unknown, fields: string[]): Record<string, unknown> => {
  artifactJson(raw, CAPS.envelopeBytes, 36);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== fields.length || fields.some(key => !Object.prototype.hasOwnProperty.call(raw, key))) throw new Error('agent-artifact:envelope');
  return raw as Record<string, unknown>;
};
/** Same dispatcher for direct and reverse Annex. No credentials or host paths reach guests. */
export class AgentArtifactAnnexHost {
  private readonly transfers = new Map<string, Transfer>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly admissions = new Map<string, Admission>();
  constructor(private readonly manager: AgentArtifactManager, private readonly now: () => number = Date.now) {}
  private retireTransfer(token: string): void {
    const transfer = this.transfers.get(token);
    if (transfer) {
      this.transfers.delete(token); clearTimeout(transfer.expiryTimer);
      const resource = transfer.resource; transfer.resource = undefined; resource?.close();
    }
  }
  /** Retire only admissions whose stored owner and route scope have already been authenticated.
   * Other admissions of that owner retire only when their own retained fence independently fails. */
  private retireAdmissionScope(token: string): void {
    const original = this.admissions.get(token);
    if (!original) return;
    const retired = new Set([token]);
    for (const [id, admission] of this.admissions) if (id !== token && admission.owner === original.owner) {
      try { admission.current(); }
      catch { // telemetry-exempt: expired/revoked retained authority is expected; release private buffers without logging peer content.
        retired.add(id);
      }
    }
    for (const [id, transfer] of this.transfers) if (retired.has(transfer.admissionId)) this.retireTransfer(id);
    for (const [id, subscription] of this.subscriptions) if (retired.has(subscription.admissionId)) { subscription.stop(); this.subscriptions.delete(id); }
    for (const id of retired) this.admissions.delete(id);
  }
  private ownedAdmission(agentId: string, artifactId: string, raw: unknown, owner: string): string | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const field = Object.getOwnPropertyDescriptor(raw, 'admission');
    const token: unknown = field && 'value' in field ? field.value : undefined;
    if (typeof token !== 'string') return undefined;
    const admission = this.admissions.get(token);
    return admission?.owner === owner && admission.agentId === agentId && admission.artifactId === artifactId ? token : undefined;
  }
  private fence<T>(token: string | undefined, current: () => T): T {
    try { return current(); }
    catch (error) { if (token) this.retireAdmissionScope(token); throw error; }
  }
  /** Main-service/test teardown: no retained timer, subscriber or verified buffer survives reset. */
  reset(): void {
    for (const token of this.transfers.keys()) this.retireTransfer(token);
    for (const subscription of this.subscriptions.values()) subscription.stop();
    this.subscriptions.clear(); this.admissions.clear();
  }
  private sweep(): void {
    for (const [token, value] of this.transfers) if (value.expires <= this.now()) this.retireTransfer(token);
    for (const [token, value] of this.admissions) if (value.expires <= this.now()) this.admissions.delete(token);
    for (const [token, value] of this.subscriptions) if (value.expires <= this.now()) { value.stop(); this.subscriptions.delete(token); }
  }
  dispatch(agentId: string, artifactId: string, action: string, raw: unknown, authority: AgentArtifactRemoteAuthority): unknown {
    this.sweep();
    const owned = this.ownedAdmission(agentId, artifactId, raw, authority.owner);
    this.fence(owned, () => authority.current());
    const leaseCurrent = () => { authority.leaseCurrent(); if (!authority.linkLive()) throw new Error('agent-artifact:retired'); };
    this.fence(owned, leaseCurrent);
    const admission = this.fence(owned, () => this.manager.remoteAdmission(agentId, artifactId)), identity = admission.identity, store = this.manager.store(identity);
    this.fence(owned, () => admission.current());
    const release = agentArtifactRateBudget.enter(artifactIdentityKey(identity), `peer:${authority.owner}`);
    try {
      if (action === 'capabilities') {
        closed(raw, []);
        if (this.admissions.size >= 64) throw new Error('agent-artifact:budget');
        const token = randomUUID(), clear = store.clearGeneration;
        this.admissions.set(token, { owner: authority.owner, artifact: artifactIdentityKey(identity), agentId, artifactId, expires: this.now() + 60000, current: () => {
          leaseCurrent(); admission.current(); if (store.clearGeneration !== clear) throw new Error('agent-artifact:retired');
        } });
        return { agentArtifacts: AGENT_ARTIFACTS_CAPABILITY, admission: token };
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('agent-artifact:envelope');
      const admitted = this.admissions.get(String((raw as Record<string, unknown>).admission));
      if (!admitted || admitted.owner !== authority.owner || admitted.artifact !== artifactIdentityKey(identity)) throw new Error('agent-artifact:retired');
      this.fence(owned, () => admitted.current());
      const operationCurrent = () => this.fence(owned, () => { authority.current(); admission.current(); admitted.current(); });
      if (action === 'manifest') {
        const input = closed(raw, ['admission', 'version', 'capability']), capability = negotiateAgentArtifacts(input.capability);
        if (!capability.snapshot || !Number.isSafeInteger(input.version)) throw new Error('agent-artifact:unavailable');
        const manifest = this.manager.snapshots.versions(identity).find(row => row.version === input.version);
        if (!manifest || manifest.bytes > capability.caps.snapshotBytes || manifest.entries.length > capability.caps.files || this.transfers.size >= 8 || [...this.transfers.values()].filter(row => row.owner === authority.owner).length >= 2) throw new Error('agent-artifact:budget');
        const transfer = randomUUID(), clear = store.clearGeneration, expires = this.now() + 30000;
        const current = () => this.fence(owned, () => { leaseCurrent(); admission.current(); admitted.current(); if (store.clearGeneration !== clear) throw new Error('agent-artifact:retired'); });
        const expiryTimer = setTimeout(() => this.retireTransfer(transfer), Math.max(0, expires - this.now()));
        expiryTimer.unref();
        this.transfers.set(transfer, { owner: authority.owner, admissionId: String(input.admission), identity, manifest, entry: 0, offset: 0, expires, expiryTimer, current, chunkBytes: capability.caps.chunkBytes });
        return { version: 1, transfer, manifest };
      }
      if (action === 'chunk') {
        const input = closed(raw, ['admission', 'transfer', 'entry', 'offset']), transfer = this.transfers.get(String(input.transfer));
        if (!transfer || transfer.owner !== authority.owner || transfer.admissionId !== input.admission || artifactIdentityKey(transfer.identity) !== artifactIdentityKey(identity)) throw new Error('agent-artifact:transfer');
        try {
          transfer.current();
          if (input.entry !== transfer.entry || input.offset !== transfer.offset) throw new Error('agent-artifact:chunk-order');
          const entry = transfer.manifest.entries[transfer.entry];
          if (!entry) throw new Error('agent-artifact:chunk-order');
          if (!transfer.resource) transfer.resource = this.manager.snapshots.openResource(identity, transfer.manifest.version, entry.name);
          const bytes = transfer.resource.read(transfer.offset, transfer.chunkBytes);
          this.fence(owned, () => authority.current()); transfer.current();
          const result: AgentArtifactChunk = { version: 1, transfer: String(input.transfer), entry: transfer.entry, offset: transfer.offset, bytes: bytes.toString('base64'), done: transfer.offset + bytes.length === entry.bytes };
          transfer.offset += bytes.length;
          if (result.done) { transfer.resource.close(); transfer.resource = undefined; transfer.entry++; transfer.offset = 0; }
          if (transfer.entry === transfer.manifest.entries.length) this.retireTransfer(String(input.transfer));
          return result;
        } catch (error) { this.retireTransfer(String(input.transfer)); throw error; }
      }
      if (action === 'data') {
        const input = closed(raw, ['admission', 'operation']); artifactOperation(input.operation);
        if (input.operation.op === 'subscribe' || input.operation.op === 'unsubscribe') throw new Error('agent-artifact:envelope');
        const result = store.operate(input.operation as AgentArtifactDataOperation, false, operationCurrent);
        this.fence(owned, () => authority.current()); artifactJson(result, CAPS.envelopeBytes, 34); return result;
      }
      if (action === 'subscribe') {
        const input = closed(raw, ['admission', 'subscription', 'revision']);
        if (!Number.isSafeInteger(input.revision) || Number(input.revision) < 0 || Number(input.revision) > store.dataRevision || typeof input.subscription !== 'string') throw new Error('agent-artifact:envelope');
        if (input.subscription) {
          const state = this.subscriptions.get(input.subscription);
          if (!state || state.owner !== authority.owner || state.artifact !== artifactIdentityKey(identity) || state.admissionId !== input.admission) throw new Error('agent-artifact:subscriber');
          state.current(); state.expires = this.now() + 30000;
          const delta = state.delta ?? { fromRevision: Number(input.revision), dataRevision: store.dataRevision, clearGeneration: store.clearGeneration, reset: Number(input.revision) !== store.dataRevision, keys: [] };
          if (delta.fromRevision !== input.revision) { delta.reset = true; delta.keys = []; }
          state.delta = null; return { subscription: input.subscription, delta };
        }
        if (this.subscriptions.size >= CAPS.subscribers) throw new Error('agent-artifact:subscriber');
        const token = randomUUID(), clear = store.clearGeneration;
        const state: Subscription = { owner: authority.owner, artifact: artifactIdentityKey(identity), admissionId: String(input.admission), expires: this.now() + 30000, current: () => this.fence(owned, () => { leaseCurrent(); admission.current(); admitted.current(); if (store.clearGeneration !== clear) throw new Error('agent-artifact:retired'); }), stop: () => {}, delta: null };
        state.stop = store.subscribe(delta => { state.current(); if (state.delta) { delta.reset = true; delta.keys = []; } state.delta = delta; }, Number(input.revision));
        this.subscriptions.set(token, state); return { subscription: token, delta: { fromRevision: Number(input.revision), dataRevision: store.dataRevision, clearGeneration: clear, reset: Number(input.revision) !== store.dataRevision, keys: [] } };
      }
      throw new Error('agent-artifact:route');
    } finally { release(); }
  }
}
export type AgentArtifactTransport = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
/** Bounded receiver rejects duplicates, gaps, order changes and cross-transfer replies. */
export class AgentArtifactChunkReceiver {
  private entry = 0; private offset = 0; private total = 0;
  private hash = createHash('sha256');
  constructor(private readonly transfer: string, private readonly manifest: AgentArtifactVersion, private readonly chunkBytes = CAPS.chunkBytes) {
    if (!manifest || !Array.isArray(manifest.entries) || !manifest.entries.length || manifest.entries.length > CAPS.files || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0 || manifest.bytes > CAPS.snapshotBytes) throw new Error('agent-artifact:manifest');
    const names = new Set<string>(); let total = 0;
    for (const entry of manifest.entries) {
      artifactResourceName(entry.name);
      const alias = entry.name.normalize('NFC').toLowerCase();
      if (names.has(alias) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/.test(entry.digest)) throw new Error('agent-artifact:manifest');
      names.add(alias); total += entry.bytes;
    }
    if (total !== manifest.bytes || !names.has('index.html')) throw new Error('agent-artifact:manifest');
  }
  accept(raw: unknown): Buffer {
    const value = closed(raw, ['version', 'transfer', 'entry', 'offset', 'bytes', 'done']);
    if (value.version !== 1 || value.transfer !== this.transfer || value.entry !== this.entry || value.offset !== this.offset || typeof value.bytes !== 'string' || value.bytes.length > 256 * 1024 || typeof value.done !== 'boolean' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.bytes)) throw new Error('agent-artifact:chunk-order');
    const bytes = Buffer.from(value.bytes, 'base64'), entry = this.manifest.entries[this.entry];
    if (!entry || bytes.length > this.chunkBytes || (!bytes.length && entry.bytes !== 0) || this.offset + bytes.length > entry.bytes || value.done !== (this.offset + bytes.length === entry.bytes) || this.total + bytes.length > CAPS.snapshotBytes) throw new Error('agent-artifact:chunk-bounds');
    this.offset += bytes.length; this.total += bytes.length; this.hash.update(bytes);
    if (value.done) {
      if (this.hash.digest('hex') !== entry.digest) throw new Error('agent-artifact:chunk-digest');
      this.hash = createHash('sha256'); this.entry++; this.offset = 0;
    }
    return bytes;
  }
  get complete(): boolean { return this.entry === this.manifest.entries.length && this.total === this.manifest.bytes; }
}
export class AgentArtifactAnnexProxy {
  private capability?: AgentArtifactsCapability;
  private admission?: string;
  private requestCount = 0;
  private requestWindow = Date.now();
  constructor(private readonly agent: string, private readonly artifact: string, private readonly transport: AgentArtifactTransport, private readonly current: () => void) {}
  private async call(action: string, body: Record<string, unknown>): Promise<unknown> {
    if (action !== 'capabilities') {
      if (!this.admission) throw new Error('agent-artifact:peer-update-required');
      body = { ...body, admission: this.admission };
    }
    this.current(); artifactJson(body, this.capability?.caps.envelopeBytes ?? CAPS.envelopeBytes, 36);
    if (Date.now() - this.requestWindow >= 1000) { this.requestWindow = Date.now(); this.requestCount = 0; }
    if (this.requestCount >= 48) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.max(1, 1001 - (Date.now() - this.requestWindow))));
      this.current(); this.requestWindow = Date.now(); this.requestCount = 0;
    }
    this.requestCount++;
    const result = await this.transport(`/api/v1/agents/${encodeURIComponent(this.agent)}/agent-artifacts/${encodeURIComponent(this.artifact)}/${action}`, body);
    this.current();
    if (result.status !== 200) throw new Error(result.status === 404 ? 'agent-artifact:peer-update-required' : 'agent-artifact:remote-unavailable');
    artifactJson(result.body, this.capability?.caps.envelopeBytes ?? CAPS.envelopeBytes, 36); return result.body;
  }
  async negotiate(): Promise<AgentArtifactsCapability> {
    const response = closed(await this.call('capabilities', {}), ['agentArtifacts', 'admission']);
    if (typeof response.admission !== 'string' || !/^[a-f0-9-]{36}$/.test(response.admission)) throw new Error('agent-artifact:peer-update-required');
    this.capability = negotiateAgentArtifacts(response.agentArtifacts); this.admission = response.admission; return this.capability;
  }
  async data(operation: AgentArtifactDataOperation): Promise<unknown> {
    if (!this.capability?.data) throw new Error('agent-artifact:peer-update-required');
    artifactOperation(operation);
    if ('key' in operation && Buffer.byteLength(operation.key) > this.capability.caps.keyBytes) throw new Error('agent-artifact:bounds');
    if (operation.op === 'set') artifactJson(operation.value, this.capability.caps.valueBytes);
    return this.call('data', { operation });
  }
  async snapshot(version: number): Promise<Array<{ name: string; bytes: Uint8Array }>> {
    const capability = this.capability;
    if (!capability?.snapshot) throw new Error('agent-artifact:peer-update-required');
    const response = closed(await this.call('manifest', { version, capability }), ['version', 'transfer', 'manifest']);
    if (response.version !== 1 || typeof response.transfer !== 'string') throw new Error('agent-artifact:manifest');
    const manifest = response.manifest as AgentArtifactVersion;
    if (!manifest || !Array.isArray(manifest.entries) || manifest.agentId !== this.agent || manifest.artifactId !== this.artifact || manifest.version !== version || manifest.bytes > capability.caps.snapshotBytes || manifest.entries.length > capability.caps.files) throw new Error('agent-artifact:manifest');
    const receiver = new AgentArtifactChunkReceiver(response.transfer, manifest, capability.caps.chunkBytes), result: Array<{ name: string; bytes: Uint8Array }> = [];
    for (let index = 0; index < manifest.entries.length; index++) {
      const entry = manifest.entries[index], parts: Buffer[] = [];
      let offset = 0;
      do {
        const bytes = receiver.accept(await this.call('chunk', { transfer: response.transfer, entry: index, offset })); parts.push(bytes); offset += bytes.length;
      } while (offset < entry.bytes);
      result.push({ name: entry.name, bytes: Buffer.concat(parts) });
    }
    if (!receiver.complete) throw new Error('agent-artifact:incomplete');
    return result;
  }
  async subscribe(subscription: string, revision: number): Promise<unknown> {
    if (!this.capability?.subscribe) throw new Error('agent-artifact:peer-update-required');
    return this.call('subscribe', { subscription, revision });
  }
}
