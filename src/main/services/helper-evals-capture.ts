/**
 * Fills a helper eval in from outside the lifecycle call that prompts it
 * (#5937, docs/helper-evals.md): what the helper used, from the usage store,
 * and the pull requests its hand-off note names. Everything runs after the
 * caller has moved on and is best effort: a failure is logged by
 * captureHelperEval and never reaches hand_off or a disposal. No network, no
 * model call and no timer.
 */
import { getAgentRuntime } from './agent-runtime';
import { isChatAgentMidTurn } from './agent-runtime/chat-busy';
import { getGithubRepo } from './git-service';
import { captureHelperEval } from './helper-evals-store';
import type { HelperUsageReading } from './helper-evals-usage';
import { pullRequestRefs } from './helper-pr-refs';
import { activeUsageStoreDir, onUsageTurn, readStoredUsage, readUsageStoreCoverage, usageStoreFiles } from './usage-attribution-store';

/** Disposed helpers whose last line may still come: a terminal run's is written after the process has exited. */
const MAX_WATCHED = 64;
const watched = new Set<string>();
let stopWatching: (() => void) | null = null;

/** Read what the store holds for a helper since it was created. Throws when the store can't be listed. */
async function readHelperUsage(helperId: string, createdAtMs: number, startedAtMs: number): Promise<HelperUsageReading> {
  const dir = activeUsageStoreDir();
  if (!dir) return { startedAtMs, finishedAtMs: Date.now(), records: [], gaps: ['no_store'] };
  const files = usageStoreFiles(dir, new Date(createdAtMs).toISOString().slice(0, 10), startedAtMs);
  if (!files) throw new Error('The usage store could not be listed');
  const records: unknown[] = [];
  const { damagedDay } = await readStoredUsage(files, (record) => {
    if ((record as { meta?: { agentId?: unknown } } | null)?.meta?.agentId === helperId) records.push(record);
  });
  const finishedAtMs = Date.now();
  // Asked after reading, so a break meanwhile counts.
  const { startMs, joinsLogs } = readUsageStoreCoverage(dir, finishedAtMs);
  const gaps: HelperUsageReading['gaps'] = [
    ...(startMs === undefined && joinsLogs ? ['no_store' as const] : startMs === undefined || startMs > createdAtMs ? ['not_recorded' as const] : []),
    ...(damagedDay ? ['damaged_day' as const] : []),
  ];
  return { startedAtMs, finishedAtMs, records, gaps };
}

/** Read again if a disposed helper's line arrives late. */
function watchLateTurns(helperId: string): void {
  watched.add(helperId);
  if (watched.size > MAX_WATCHED) watched.delete(watched.values().next().value!);
  stopWatching ??= onUsageTurn((agentId) => { if (watched.has(agentId)) captureHelperUsage(agentId); });
}

/** Record what a helper has used so far. `final`: it was just disposed. */
export function captureHelperUsage(helperId: string, options: { final?: boolean } = {}): void {
  if (options.final) watchLateTurns(helperId);
  captureHelperEval(async (store) => {
    const record = await store.read(helperId);
    if (!record) return;
    const startedAtMs = Date.now();
    let reading: HelperUsageReading;
    try {
      reading = await readHelperUsage(helperId, record.execution.createdAtMs, startedAtMs);
    } catch (err) {
      // Said on the record too, so older figures don't pass for the final ones.
      await store.recordUsage(helperId, { startedAtMs, finishedAtMs: Date.now() });
      throw err;
    }
    await store.recordUsage(helperId, reading);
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

/** Record that a disposal stopped the helper in the middle of a turn. */
export function captureHelperTurnCutOff(helperId: string): void {
  captureHelperEval((store) => store.turnCutOff(helperId));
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
  stopWatching?.();
  stopWatching = null;
  watched.clear();
}
