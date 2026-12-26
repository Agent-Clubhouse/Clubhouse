import { AGENT_ARTIFACT_CAPS as CAPS, type ArtifactJson, type AgentArtifactDataOperation, type AgentArtifactDataPage, type AgentArtifactDataValue, type AgentArtifactDelta, type AgentArtifactDiff, type AgentArtifactKeyRevision } from '../../../shared/agent-artifact-types';
import { artifactJson, artifactKey } from './validation';

interface Cell { revision: number; deleted: boolean; value?: ArtifactJson }
export interface ArtifactDataCheckpoint {
  dataRevision: number; clearGeneration: number; agentClearGeneration: number;
  cells: Array<[string, Cell]>; lastAgentReadRevisionByKey: Array<[string, number]>;
}
/** Shared by every guest, agent and Annex entry point on this host. Clock injection is test-only. */
export class AgentArtifactRateBudget {
  private readonly buckets = new Map<string, { began: number; count: number; active: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  enter(artifact: string, principal: string): () => void {
    const rows = [[`host`, 1024, 64], [`artifact:${artifact}`, 256, 16], [`principal:${principal}`, 64, 8]] as const;
    const used: Array<{ began: number; count: number; active: number }> = [];
    for (const [key, burst, concurrent] of rows) {
      let row = this.buckets.get(key);
      if (!row) {
        // Retire only idle limiter metadata, never artifact data.
        for (const [name, bucket] of this.buckets) if (!bucket.active && this.now() - bucket.began >= 1000) this.buckets.delete(name);
        if (this.buckets.size >= 4096) throw new Error('agent-artifact:rate');
        row = { began: this.now(), count: 0, active: 0 }; this.buckets.set(key, row);
      }
      if (this.now() - row.began >= 1000) { row.began = this.now(); row.count = 0; }
      if (++row.count > burst || row.active >= concurrent) throw new Error('agent-artifact:rate');
      used.push(row);
    }
    for (const row of used) row.active++;
    let released = false;
    return () => { if (!released) { released = true; for (const row of used) row.active--; } };
  }
}
export const agentArtifactRateBudget = new AgentArtifactRateBudget();
interface Subscriber { revision: number; pending: boolean; live: boolean; callback(delta: AgentArtifactDelta): void }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Synchronous transactions serialize all transports before publication. A failed durable commit
 * never changes the live store. The host supplies an atomic private-file checkpoint writer. */
export class AgentArtifactDataStore {
  private cells = new Map<string, Cell>();
  private watermarks = new Map<string, number>();
  private subscribers = new Set<Subscriber>();
  private revision = 0;
  private generation = 0;
  private agentGeneration = 0;
  constructor(private readonly persist: (checkpoint: ArtifactDataCheckpoint) => void = () => {}, checkpoint?: ArtifactDataCheckpoint,
    private readonly changed?: (action: 'data' | 'cleared') => void) {
    if (checkpoint) this.restore(checkpoint);
  }
  get dataRevision(): number { return this.revision; }
  get clearGeneration(): number { return this.generation; }
  get bytes(): number { return size(this.checkpoint()); }
  private checkpoint(cells = this.cells, watermarks = this.watermarks, revision = this.revision, generation = this.generation, agentGeneration = this.agentGeneration): ArtifactDataCheckpoint {
    return { dataRevision: revision, clearGeneration: generation, agentClearGeneration: agentGeneration, cells: [...cells], lastAgentReadRevisionByKey: [...watermarks] };
  }
  private restore(input: ArtifactDataCheckpoint): void {
    if (size(input) > CAPS.storeBytes) throw new Error('agent-artifact:quota');
    if (Object.keys(input).sort().join(',') !== 'agentClearGeneration,cells,clearGeneration,dataRevision,lastAgentReadRevisionByKey' ||
      ![input.dataRevision, input.clearGeneration, input.agentClearGeneration].every(x => Number.isSafeInteger(x) && x >= 0) || input.agentClearGeneration > input.clearGeneration ||
      !Array.isArray(input.cells) || !Array.isArray(input.lastAgentReadRevisionByKey) || input.cells.length > CAPS.keys || input.lastAgentReadRevisionByKey.length > CAPS.keys) throw new Error('agent-artifact:checkpoint');
    for (const [key, cell] of input.cells) {
      artifactKey(key);
      if (this.cells.has(key) || !cell || !Number.isSafeInteger(cell.revision) || cell.revision < 1 || cell.revision > input.dataRevision || typeof cell.deleted !== 'boolean' ||
        Object.keys(cell).sort().join(',') !== (cell.deleted ? 'deleted,revision' : 'deleted,revision,value')) throw new Error('agent-artifact:checkpoint');
      if (!cell.deleted) artifactJson(cell.value);
      this.cells.set(key, clone(cell));
    }
    for (const [key, revision] of input.lastAgentReadRevisionByKey) {
      artifactKey(key);
      if (this.watermarks.has(key) || !this.cells.has(key) || !Number.isSafeInteger(revision) || revision < 0 || revision > input.dataRevision) throw new Error('agent-artifact:checkpoint');
      this.watermarks.set(key, revision);
    }
    this.revision = input.dataRevision; this.generation = input.clearGeneration; this.agentGeneration = input.agentClearGeneration;
    if (this.bytes > CAPS.storeBytes) throw new Error('agent-artifact:quota');
  }
  private commit(cells: Map<string, Cell>, watermarks = this.watermarks, revision = this.revision + 1, generation = this.generation, agentGeneration = this.agentGeneration): void {
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(generation)) throw new Error('agent-artifact:revision');
    const checkpoint = this.checkpoint(cells, watermarks, revision, generation, agentGeneration);
    if (cells.size > CAPS.keys || size(checkpoint) > CAPS.storeBytes) throw new Error('agent-artifact:quota');
    this.persist(clone(checkpoint));
    const changed = revision !== this.revision, cleared = generation !== this.generation;
    this.cells = cells; this.watermarks = watermarks; this.revision = revision; this.generation = generation; this.agentGeneration = agentGeneration;
    // Agent read watermarks do not advance the revision. This observer survives Clear,
    // unlike the per-view subscriptions, and sees only durable changes.
    if (changed) this.changed?.(cleared ? 'cleared' : 'data');
  }
  get(key: string, agentRead = false): AgentArtifactDataValue {
    artifactKey(key);
    const cell = this.cells.get(key);
    if (agentRead) {
      const marks = new Map(this.watermarks);
      if (cell) marks.set(key, cell.revision);
      this.commit(this.cells, marks, this.revision, this.generation, this.generation);
    }
    return { exists: !!cell && !cell.deleted, value: cell && !cell.deleted ? clone(cell.value!) : null, revision: cell?.revision ?? 0, dataRevision: this.revision, clearGeneration: this.generation };
  }
  set(key: string, value: ArtifactJson, current: () => void = () => {}): AgentArtifactDataValue {
    artifactKey(key); artifactJson(value);
    const cells = new Map(this.cells); cells.set(key, { revision: this.revision + 1, deleted: false, value: clone(value) });
    current(); this.commit(cells); this.notify(); return this.get(key);
  }
  delete(key: string, current: () => void = () => {}): AgentArtifactDataValue {
    artifactKey(key);
    const cells = new Map(this.cells); cells.set(key, { revision: this.revision + 1, deleted: true });
    current(); this.commit(cells); this.notify(); return this.get(key);
  }
  list(prefix = '', cursor = '', limit = 128): AgentArtifactDataPage {
    artifactKey(prefix, true); artifactKey(cursor, true);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error('agent-artifact:bounds');
    const rows = [...this.cells].filter(([key]) => key.startsWith(prefix) && key > cursor).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const keys = rows.slice(0, limit).map(([key, cell]) => ({ key, revision: cell.revision, deleted: cell.deleted }));
    return { keys, cursor: rows.length > keys.length ? keys[keys.length - 1].key : null, dataRevision: this.revision, clearGeneration: this.generation };
  }
  operate(operation: AgentArtifactDataOperation, agentRead = false, current: () => void = () => {}): AgentArtifactDataValue | AgentArtifactDataPage {
    current();
    if (operation.op === 'get') return this.get(operation.key, agentRead);
    if (operation.op === 'set') return this.set(operation.key, operation.value, current);
    if (operation.op === 'delete') return this.delete(operation.key, current);
    if (operation.op === 'list') return this.list(operation.prefix, operation.cursor, operation.limit);
    throw new Error('agent-artifact:envelope');
  }
  get dirty(): boolean { return this.agentGeneration !== this.generation || [...this.cells].some(([key, cell]) => cell.revision > (this.watermarks.get(key) ?? 0)); }
  diff(): AgentArtifactDiff {
    const changes = [...this.cells].filter(([key, cell]) => cell.revision > (this.watermarks.get(key) ?? 0)).map(([key, cell]) => ({ key, ...clone(cell) }));
    const diff = { dataRevision: this.revision, clearGeneration: this.generation, cleared: this.agentGeneration !== this.generation, changes };
    if (size(diff) > CAPS.envelopeBytes) throw new Error('agent-artifact:preview-too-large');
    return diff;
  }
  /** Called exclusively by the host's human Settings authority, never the data operation dispatcher. */
  clear(): void {
    this.commit(new Map(), new Map(), this.revision + 1, this.generation + 1);
    for (const subscriber of this.subscribers) subscriber.live = false;
    this.subscribers.clear();
  }
  subscribe(callback: (delta: AgentArtifactDelta) => void, fromRevision = this.revision): () => void {
    if (this.subscribers.size >= CAPS.subscribers || !Number.isSafeInteger(fromRevision) || fromRevision < 0 || fromRevision > this.revision) throw new Error('agent-artifact:subscriber');
    const state: Subscriber = { callback, revision: fromRevision, pending: false, live: true };
    this.subscribers.add(state);
    if (fromRevision !== this.revision) this.schedule(state);
    return () => { state.live = false; this.subscribers.delete(state); };
  }
  private notify(): void { for (const state of this.subscribers) this.schedule(state); }
  private schedule(state: Subscriber): void {
    if (state.pending) return;
    state.pending = true;
    queueMicrotask(() => {
      state.pending = false;
      if (!state.live) return;
      const keys: AgentArtifactKeyRevision[] = [...this.cells].filter(([, cell]) => cell.revision > state.revision).map(([key, cell]) => ({ key, revision: cell.revision, deleted: cell.deleted }));
      const reset = keys.length > CAPS.deltaKeys || this.revision - state.revision > CAPS.deltaKeys;
      const delta = { fromRevision: state.revision, dataRevision: this.revision, clearGeneration: this.generation, reset, keys: reset ? [] : keys };
      state.revision = this.revision;
      try { state.callback(delta); }
      catch { // telemetry-exempt: a failing untrusted consumer is retired without exporting content.
        state.live = false; this.subscribers.delete(state);
      }
    });
  }
}
