import * as fsp from 'fs/promises';
import { replaceFile } from '../../util/atomic-file';
import { readStateFileSync, setAsideStateFileSync } from '../../util/state-file-backup';
/**
 * The Dispatcher's usage, split into conversations and background work
 * (#3040). Counted from the chat events of its two agents: each finished turn
 * adds what the shared run usage meter measured for it to today's totals. The
 * meter measures a turn once, so a repeated end adds nothing (#5471).
 *
 * A turn is background work when a background delivery was noted for that
 * agent just before it started: Clubhouse's hidden upkeep and check-ins, and
 * the Actions the Dispatcher set up for itself, note one when they message it
 * (actions/index.ts). Every other turn, the user's chat and the work it hands
 * over, is a conversation.
 *
 * Totals are kept per local day in `dispatcher-usage.json` beside the
 * Dispatcher's folders, for the last USAGE_KEEP_DAYS days, saved after each turn. Settings
 * reads them with getDispatcherUsageSplit; each turn is also a `clubhouse.dispatcher.turn`
 * event (#3052). A Dispatcher running in a
 * terminal publishes no chat events, so it counts nothing.
 */
import { TurnModel } from '../../telemetry/turn-model';
import * as path from 'path';
import { emptyUsageSplit, type DispatcherUsageKind, type DispatcherUsageSplit, type DispatcherUsageTotals } from '../../../shared/dispatcher-usage';
import type { UsageFigures } from '../../../shared/telemetry/helper-usage-contract';
import { subscribeRunUsage, type RunUsageEvent } from '../agent-runtime/run-usage-meter';
import { agentRegistry } from '../agent-registry';
import { isKnownControllerHelper } from '../app-event-sources';
import { getBaseDirPath } from '../base-dir';
import { appLog } from '../log-service';
import { isDispatcherHelpersPath } from './dispatcher-paths';
import { isDispatcherIdentityAgentId } from './dispatcher-service';
import { dayKey } from './dispatcher-memory-timeline';
import { recordDispatcherTurn } from '../../telemetry/dispatcher-telemetry';

/** Days of totals kept on disk. */
export const USAGE_KEEP_DAYS = 31;

/** A background delivery marks the agent's next turn, if it starts within this long. */
export const BACKGROUND_MARK_MS = 10 * 60 * 1000;

interface OpenTurn {
  kind: DispatcherUsageKind;
  /** What the meter measured, set when the turn ends. */
  tokens?: UsageFigures;
  costUsd?: number;
  costIsEstimate?: boolean;
}

interface Deps {
  isDispatcherAgent(agentId: string): boolean;
  isControllerHelper?(agentId: string): boolean;
  file(): string;
  now(): number;
}

let deps: Deps | null = null;
let days = new Map<string, DispatcherUsageSplit>();
let loaded = false;
const pendingBackground = new Map<string, number>();
const models = new Map<string, TurnModel>();
const openTurns = new Map<string, OpenTurn>();
/** Saves run one after another; a turn that ends while one is going is in the next. */
let saving: Promise<void> = Promise.resolve();
let saveQueued = false;
/** Bumped by the test reset, so a save queued before it does nothing. */
let generation = 0;
let stopListening: (() => void) | null = null;

function usageFile(): string {
  return deps?.file() ?? path.join(getBaseDirPath(), 'dispatcher-usage.json');
}

function now(): number {
  return deps?.now() ?? Date.now();
}

function parseUsage(text: string): { days?: Record<string, DispatcherUsageSplit> } {
  const file = JSON.parse(text) as { days?: Record<string, DispatcherUsageSplit> } | null;
  const isRecord = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!file || !isRecord(file) || (file.days !== undefined && !isRecord(file.days))) throw new Error('Not Dispatcher usage totals');
  return file;
}

function sumTotals(a: DispatcherUsageTotals, b: DispatcherUsageTotals): DispatcherUsageTotals {
  const sum = { ...a };
  for (const key of ['turns', 'turnsWithoutUsage', 'input', 'cachedInput', 'cacheWrite', 'output', 'reasoning', 'costUsd'] as const) sum[key] += b[key];
  if (b.costIsEstimate) sum.costIsEstimate = true;
  return sum;
}

/** Not marked loaded while the file can't be read or set aside, so nothing is saved over it. */
function load(): void {
  if (loaded) return;
  const file = usageFile();
  const read = readStateFileSync(file, { parse: parseUsage });
  if (read.state === 'io-failed') {
    appLog('core:dispatcher', 'warn', 'Could not read the Dispatcher usage totals', { meta: { error: errorText(read.error) } });
    return;
  }
  if (read.state === 'corrupt') {
    appLog('core:dispatcher', 'warn', 'The Dispatcher usage totals are damaged; setting them aside', { meta: { error: errorText(read.error) } });
    try {
      setAsideStateFileSync(file, { setAsidePath: (attempt) => `${file}.corrupt-${Date.now()}-${attempt}` });
    } catch (err) {
      // telemetry-exempt: logged; the damaged file stays where it is and is not saved over
      appLog('core:dispatcher', 'warn', 'Could not set aside the damaged Dispatcher usage totals', { meta: { error: errorText(err) } });
      return;
    }
  }
  loaded = true;
  // Turns counted while the file couldn't be read still have to be saved.
  if (days.size > 0) scheduleSave();
  if (read.state !== 'good') return;
  for (const [day, split] of Object.entries(read.value.days ?? {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !split) continue;
    const base = emptyUsageSplit(day);
    const saved = {
      day,
      conversations: { ...base.conversations, ...split.conversations },
      background: { ...base.background, ...split.background },
    };
    // Turns counted while the file couldn't be read add to what it holds.
    const counted = days.get(day);
    days.set(day, counted ? {
      day,
      conversations: sumTotals(saved.conversations, counted.conversations),
      background: sumTotals(saved.background, counted.background),
    } : saved);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function trim(): void {
  const keys = [...days.keys()].sort();
  for (const key of keys.slice(0, Math.max(0, keys.length - USAGE_KEEP_DAYS))) days.delete(key);
}

async function save(): Promise<void> {
  load();
  if (!loaded) return;
  trim();
  const body = { days: Object.fromEntries([...days.entries()].sort(([a], [b]) => a.localeCompare(b))) };
  const target = usageFile();
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await replaceFile(target, `${JSON.stringify(body, null, 2)}\n`, undefined);
  } catch (err) {
    // telemetry-exempt: logged; the totals stay in memory and are written with the next turn
    appLog('core:dispatcher', 'warn', 'Could not save the Dispatcher usage totals', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
}

function scheduleSave(): void {
  if (saveQueued) return;
  saveQueued = true;
  const queuedFor = generation;
  saving = saving.then(() => {
    // Reset since this was queued: the state it was to write is gone.
    if (queuedFor !== generation) return;
    saveQueued = false;
    return save();
  });
}

const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function add(totals: DispatcherUsageTotals, turn: OpenTurn): void {
  totals.turns++;
  const t = turn.tokens;
  let reported = false;
  for (const key of ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning'] as const) {
    const value = t?.[key];
    if (valid(value)) {
      totals[key] += Math.trunc(value);
      reported = true;
    }
  }
  if (valid(turn.costUsd)) {
    totals.costUsd += turn.costUsd;
    if (turn.costIsEstimate) totals.costIsEstimate = true;
    reported = true;
  }
  if (!reported) totals.turnsWithoutUsage++;
}

function isDispatcherAgent(agentId: string): boolean {
  return deps ? deps.isDispatcherAgent(agentId) : isDispatcherIdentityAgentId(agentId);
}

function isControllerHelper(agentId: string): boolean {
  if (deps?.isControllerHelper) return deps.isControllerHelper(agentId);
  if (deps) return false;
  return isDispatcherHelpersPath(agentRegistry.get(agentId)?.projectPath) || isKnownControllerHelper(agentId);
}

/**
 * Note that background work is about to reach one of the Dispatcher's agents,
 * so its next turn counts as background.
 */
export function noteDispatcherBackgroundWork(agentId: string): void {
  pendingBackground.set(agentId, now() + BACKGROUND_MARK_MS);
}

/** Forget a background mark whose delivery didn't happen, so it can't claim the next conversation. */
export function clearDispatcherBackgroundWork(agentId: string): void {
  pendingBackground.delete(agentId);
}

/** Count one chat event, with what the meter measured for it. */
function countRunUsage({ event, samples }: RunUsageEvent): void {
  const controllerHelper = isControllerHelper(event.agentId);
  if (!isDispatcherAgent(event.agentId) && !controllerHelper) return;
  if (event.type === 'session_started') models.set(event.sessionId, new TurnModel());
  const model = models.get(event.sessionId);
  model?.fold(event);
  if (event.type === 'session_ended') models.delete(event.sessionId);
  if (event.type !== 'turn_started' && event.type !== 'usage' && event.type !== 'turn_ended') return;
  const key = `${event.agentId}:${event.turnId ?? ''}`;
  if (event.type === 'turn_started') {
    if (controllerHelper) {
      openTurns.set(key, { kind: 'background' });
      return;
    }
    const until = pendingBackground.get(event.agentId);
    pendingBackground.delete(event.agentId);
    openTurns.set(key, { kind: until !== undefined && until >= now() ? 'background' : 'conversations' });
    return;
  }
  if (event.type === 'usage') {
    // The turn's own cost; a subagent's and the session's running totals are not the turn's.
    if (event.data.scope !== 'turn' || event.data.subagentId !== undefined) return;
    const turn = openTurns.get(key);
    if (!turn) return;
    if (event.data.costUsd !== undefined) {
      turn.costUsd = event.data.costUsd;
      turn.costIsEstimate = event.data.costIsEstimate === true;
    }
    return;
  }
  const turn = openTurns.get(key) ?? { kind: controllerHelper ? 'background' as const : 'conversations' as const };
  openTurns.delete(key);
  // A finished turn always has a sample, an empty one when it reported no usage. None: this end repeats one already counted.
  const [sample] = samples;
  if (!sample) return;
  turn.tokens = sample.figures;
  if (event.data.costUsd !== undefined) turn.costUsd = event.data.costUsd;
  load();
  const day = dayKey(new Date(now()));
  const split = days.get(day) ?? emptyUsageSplit(day);
  add(split[turn.kind], turn);
  days.set(day, split);
  scheduleSave();
  recordDispatcherTurn(turn.kind, turn, model?.attributes());
}

/**
 * Today's split (or the given local day's, `YYYY-MM-DD`): what conversations
 * and background work used. A day with nothing counted is all zeros.
 */
export function getDispatcherUsageSplit(day: string = dayKey(new Date(now()))): DispatcherUsageSplit {
  load();
  const split = days.get(day);
  return split ? structuredClone(split) : emptyUsageSplit(day);
}

/** Every day kept, oldest first. */
export function getDispatcherUsageDays(): DispatcherUsageSplit[] {
  load();
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day)).map((s) => structuredClone(s));
}

/** Start counting. Idempotent. */
export function startDispatcherUsage(): void {
  if (stopListening) return;
  load();
  stopListening = subscribeRunUsage(countRunUsage);
}

/** For tests: where to save, which agents are the Dispatcher's, and the clock. */
export function _setDispatcherUsageDepsForTesting(next: Deps | null): void {
  deps = next;
}

export async function _flushDispatcherUsageForTesting(): Promise<void> {
  await saving;
}

export function _resetDispatcherUsageForTesting(): void {
  stopListening?.();
  stopListening = null;
  generation++;
  saving = Promise.resolve();
  saveQueued = false;
  days = new Map();
  loaded = false;
  pendingBackground.clear();
  openTurns.clear();
  models.clear();
  deps = null;
}
