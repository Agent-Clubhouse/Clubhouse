/**
 * Fills a helper eval in from outside the lifecycle call that prompts it
 * (#5937, docs/helper-evals.md): what the helper used, from the usage store,
 * and the pull requests its hand-off note names. Everything runs after the
 * caller has moved on and is best effort: a failure is logged by
 * captureHelperEval and never reaches hand_off or a disposal. No network, no
 * model call and no timer.
 */
import { getAgentRuntime } from './agent-runtime/registry';
import { isChatAgentMidTurn } from './agent-runtime/chat-busy';
import { getGithubRepo } from './git-service';
import { captureHelperEval, type HelperEvalsStore } from './helper-evals-store';
import type { HelperUsageReading } from './helper-evals-usage';
import { pullRequestRefs } from './helper-pr-refs';
import { activeUsageStoreDir, onUsageTurn, readStoredUsage, readUsageStoreCoverage, usageStoreFiles } from './usage-attribution-store';

/** Disposed helpers whose last line may still come: a terminal run's is written after the process has exited. */
const MAX_WATCHED = 64;
const watched = new Set<string>();
let stopWatching: (() => void) | null = null;

/** Pending helpers waiting for the next (or coalesced) day-file scan: helperId -> createdAtMs. */
const pending = new Map<string, number>();
/** Monotonic request counter per helper, incremented synchronously on each captureHelperUsage call. */
const MAX_SEQ_ENTRIES = 256;
const requestSeq = new Map<string, number>();
/** Latest requestSeq per helper already satisfied by a clean scan (no turns arrived mid-scan). */
const satisfiedSeq = new Map<string, number>();

function bumpRequestSeq(helperId: string): number {
  const seq = (requestSeq.get(helperId) ?? 0) + 1;
  // Re-insert so iteration order is oldest-first for bounded eviction.
  requestSeq.delete(helperId);
  requestSeq.set(helperId, seq);
  if (requestSeq.size > MAX_SEQ_ENTRIES) {
    for (const id of requestSeq.keys()) {
      if (id === helperId || pending.has(id) || activeBatch.has(id)) continue;
      requestSeq.delete(id);
      satisfiedSeq.delete(id);
      if (requestSeq.size <= MAX_SEQ_ENTRIES) break;
    }
  }
  return seq;
}
/** Helpers currently being scanned from the usage store day files. */
const activeBatch = new Set<string>();
/** Helpers in `activeBatch` that received a usage turn while the scan was in flight. */
const dirtyDuringScan = new Set<string>();
let drainScheduled = false;
let scanInFlight = false;
let resetGeneration = 0;

function ensureTurnListener(): void {
  stopWatching ??= onUsageTurn((agentId) => {
    if (activeBatch.has(agentId)) dirtyDuringScan.add(agentId);
    if (watched.has(agentId)) captureHelperUsage(agentId);
  });
}

/** Read again if a disposed helper's line arrives late. */
function watchLateTurns(helperId: string): void {
  watched.add(helperId);
  if (watched.size > MAX_WATCHED) watched.delete(watched.values().next().value!);
  ensureTurnListener();
}

function scheduleDrain(store: HelperEvalsStore, gen: number): void {
  if (drainScheduled || scanInFlight || pending.size === 0 || gen !== resetGeneration) return;
  drainScheduled = true;
  // Wait for any already-queued store reads/writes (e.g. sibling helpers in a cascade) before scanning day files.
  const ready = typeof store.flush === 'function' ? store.flush().catch((): void => undefined) : Promise.resolve();
  void ready.then(() => {
    drainScheduled = false;
    if (gen !== resetGeneration || scanInFlight || pending.size === 0) return;
    captureHelperEval(() => drainScans(store, gen));
  });
}

async function drainScans(store: HelperEvalsStore, gen: number): Promise<void> {
  if (scanInFlight || gen !== resetGeneration) return;
  scanInFlight = true;
  try {
    while (pending.size > 0 && gen === resetGeneration) {
      const targets = new Map(pending);
      pending.clear();
      await runBatchScan(store, targets, gen);
    }
  } finally {
    activeBatch.clear();
    dirtyDuringScan.clear();
    if (gen === resetGeneration) {
      scanInFlight = false;
      if (pending.size > 0) scheduleDrain(store, gen);
    }
  }
}

async function runBatchScan(store: HelperEvalsStore, targets: ReadonlyMap<string, number>, gen: number): Promise<void> {
  if (targets.size === 0 || gen !== resetGeneration) return;

  const startedAtMs = Date.now();
  const dir = activeUsageStoreDir();
  if (!dir) {
    const finishedAtMs = Date.now();
    for (const helperId of targets.keys()) {
      pending.delete(helperId);
      const seq = requestSeq.get(helperId);
      if (seq !== undefined) satisfiedSeq.set(helperId, Math.max(satisfiedSeq.get(helperId) ?? 0, seq));
      await store.recordUsage(helperId, { startedAtMs: finishedAtMs, finishedAtMs, records: [], gaps: ['no_store'] });
    }
    return;
  }

  let minCreatedAtMs = Infinity;
  for (const createdAtMs of targets.values()) {
    if (createdAtMs < minCreatedAtMs) minCreatedAtMs = createdAtMs;
  }
  const minSinceDay = new Date(minCreatedAtMs).toISOString().slice(0, 10);
  const files = usageStoreFiles(dir, minSinceDay, startedAtMs);
  if (!files) {
    const finishedAtMs = Date.now();
    for (const helperId of targets.keys()) {
      pending.delete(helperId);
      const seq = requestSeq.get(helperId);
      if (seq !== undefined) satisfiedSeq.set(helperId, Math.max(satisfiedSeq.get(helperId) ?? 0, seq));
      await store.recordUsage(helperId, { startedAtMs, finishedAtMs });
    }
    throw new Error('The usage store could not be listed');
  }

  activeBatch.clear();
  dirtyDuringScan.clear();
  for (const helperId of targets.keys()) activeBatch.add(helperId);

  const recordsByHelper = new Map<string, unknown[]>();
  for (const helperId of targets.keys()) recordsByHelper.set(helperId, []);

  let damagedDay: string | undefined;
  try {
    ({ damagedDay } = await readStoredUsage(files, (record) => {
      const agentId = (record as { meta?: { agentId?: unknown } } | null)?.meta?.agentId;
      if (typeof agentId === 'string') recordsByHelper.get(agentId)?.push(record);
    }));
  } catch (err) {
    const finishedAtMs = Date.now();
    activeBatch.clear();
    dirtyDuringScan.clear();
    for (const helperId of targets.keys()) {
      await store.recordUsage(helperId, { startedAtMs, finishedAtMs });
    }
    throw err;
  }

  if (gen !== resetGeneration) return;

  const finishedAtMs = Date.now();
  const storeUnchanged = activeUsageStoreDir() === dir;
  // Asked after reading, so a break meanwhile counts.
  const { startMs, joinsLogs } = readUsageStoreCoverage(dir, finishedAtMs);

  const readings: Array<{ helperId: string; reading: HelperUsageReading }> = [];
  for (const [helperId, createdAtMs] of targets) {
    const dirty = dirtyDuringScan.has(helperId) || !storeUnchanged;
    const sinceDay = new Date(createdAtMs).toISOString().slice(0, 10);
    const gaps: HelperUsageReading['gaps'] = [
      ...(startMs === undefined && joinsLogs ? ['no_store' as const] : startMs === undefined || startMs > createdAtMs ? ['not_recorded' as const] : []),
      ...(damagedDay && damagedDay >= sinceDay ? ['damaged_day' as const] : []),
    ];
    if (dirty) {
      // A turn arrived for this helper while the scan ran: keep conservative startedAtMs
      // and ensure a trailing scan picks up the new turn.
      pending.set(helperId, createdAtMs);
      readings.push({ helperId, reading: { startedAtMs, finishedAtMs, records: recordsByHelper.get(helperId) ?? [], gaps } });
    } else {
      // No turn arrived for this helper during the scan: this reading reflects every turn up to finishedAtMs,
      // so any overlapping request for it (even one whose store.read hasn't resolved yet) is already satisfied.
      pending.delete(helperId);
      const seq = requestSeq.get(helperId);
      if (seq !== undefined) satisfiedSeq.set(helperId, Math.max(satisfiedSeq.get(helperId) ?? 0, seq));
      readings.push({ helperId, reading: { startedAtMs: finishedAtMs, finishedAtMs, records: recordsByHelper.get(helperId) ?? [], gaps } });
    }
  }

  // Clear before writing to the eval store so any capture arriving during store.recordUsage queues a fresh scan.
  activeBatch.clear();
  dirtyDuringScan.clear();

  for (const { helperId, reading } of readings) {
    await store.recordUsage(helperId, reading);
  }
}

/** Record what a helper has used so far. `final`: it was just disposed. */
export function captureHelperUsage(helperId: string, options: { final?: boolean } = {}): void {
  ensureTurnListener();
  if (options.final) watchLateTurns(helperId);
  const gen = resetGeneration;
  const seq = bumpRequestSeq(helperId);
  captureHelperEval(async (store) => {
    const record = await store.read(helperId);
    if (!record || gen !== resetGeneration) return;
    if (seq <= (satisfiedSeq.get(helperId) ?? 0)) return;
    pending.set(helperId, record.execution.createdAtMs);
    scheduleDrain(store, gen);
  });
}

/** Whether a chat helper has a turn open. Ask before stopping it. */
export function isHelperMidTurn(helperId: string): boolean {
  try {
    const runtime = getAgentRuntime(helperId);
    return runtime?.kind === 'chat' && isChatAgentMidTurn(runtime.getState());
  } catch {
    // telemetry-exempt: only a hint for the eval, and a disposal must not fail over it
    return false;
  }
}

/** Record that a stop, sleep, quit, context clear, or crash cut off an open chat turn. */
export function captureHelperTurnCutOff(helperId: string): void {
  captureHelperEval((store) => store.turnCutOff(helperId));
}

/** Record that clearing a chat helper's context started a new session. */
export function captureHelperContextCleared(helperId: string): void {
  captureHelperEval((store) => store.contextCleared(helperId));
}

/** Record the pull requests a hand-off note names in short form, in the repository at `projectPath`. */
export function captureHelperPullRequests(helperId: string, note: string, projectPath: string): void {
  if (!/#\d+\s+as\b|\b(?:PRs?|pull\s+requests?)\b/i.test(note)) return;
  captureHelperEval(async (store) => {
    const repo = await getGithubRepo(projectPath);
    const refs = repo ? pullRequestRefs(note, repo) : [];
    if (refs.length > 0) await store.addArtifacts(helperId, refs);
  });
}

export function _resetHelperEvalsCaptureForTesting(): void {
  resetGeneration++;
  stopWatching?.();
  stopWatching = null;
  watched.clear();
  pending.clear();
  requestSeq.clear();
  satisfiedSeq.clear();
  activeBatch.clear();
  dirtyDuringScan.clear();
  drainScheduled = false;
  scanInFlight = false;
}
