/**
 * Who used which tokens: one local log line per finished chat turn, for every
 * agent (normal agents, orchestrators, helpers, quick agents and the
 * Dispatcher), with its provider, model, effort, session, role and parent.
 *
 * Lines go through appLog (`core:usage`), so the logging settings decide
 * whether they are written, at what level, and how long they are kept; the
 * diag tier is local-only and never exported. Nothing here touches telemetry
 * consent or export. Turn lines are also kept in the durable usage store
 * (usage-attribution-store.ts), under the same settings but its own retention.
 * Both copies carry one `recordId` and one time (`at` in the log), so a reader
 * of both counts the turn once, and on the same day.
 *
 * Figures come from the shared run usage meter (run-usage-meter.ts), which counts
 * by RunUsageTracker's rules (telemetry/helper-usage-accounting.ts):
 * - A turn line carries that turn's own figures, never a running total, so
 *   summing turn lines can't count a resumed session's earlier use or a
 *   cumulative figure twice. A repeated turn id is logged once.
 * - A figure the provider did not report is absent; `completeness` says so.
 * - `source` says who did the arithmetic (provider turn, summed calls, or our
 *   difference of Codex running totals); `scope` keeps main vs inclusive.
 * - When a session ends, its running totals are logged as `final` lines with
 *   a `baseline` (`lifetime` for a resumed session). They are a cross-check,
 *   not more use: never add them to the turn lines.
 *
 * Role, parent and project id come from the last read of the agent's config
 * and the project list; a line never carries a path. An agent
 * that read doesn't know yet is `unknown`, with no parent, and is looked up
 * again on its next line. An agent running in a
 * terminal publishes no chat events, so it logs nothing here.
 *
 * No message text, tool input or output, prompt or credential is read.
 */
import { randomUUID } from 'crypto';
import type { TokenUsage } from '../../../shared/chat';
import type { ChatDriverId } from '../../../shared/chat/capabilities';
import type { UsageSample } from '../../telemetry/helper-usage-accounting';
import { USAGE_FIGURE_KEYS, usageCompleteness, type UsageDedup, type UsageFigures, type UsageSource } from '../../../shared/telemetry/helper-usage-contract';
import type { HeadlessRunUsage } from '../headless-usage';
import { appLog } from '../log-service';
import { knownAgent } from '../app-event-sources';
import * as projectStore from '../project-store';
import { recordUsageTurn } from '../usage-attribution-store';
import { isDispatcherIdentityAgentId } from '../dispatcher/dispatcher-service';
import { subscribeRunUsage, type RunUsageEvent } from './run-usage-meter';

export const USAGE_LOG_NS = 'core:usage';

/** Lines written per hour, across every agent. Past it, lines are counted and the count logged when the hour turns. */
export const USAGE_LOG_MAX_LINES_PER_HOUR = 2000;

export type UsageRole = 'dispatcher' | 'helper' | 'orchestrator' | 'quick' | 'agent' | 'unknown';

export interface UsageAgentInfo {
  role: UsageRole;
  parentAgentId?: string;
  /** The Clubhouse project id: never its path, which holds the user's name. */
  projectId?: string;
}

interface Deps {
  agentInfo(agentId: string): UsageAgentInfo;
  log(msg: string, meta: Record<string, unknown>): void;
  now(): number;
}

interface SessionState {
  agentId: string;
  sessionId: string;
  driver: ChatDriverId;
  provider: string;
  resumed: boolean;
  nativeSessionId?: string;
  model?: string;
  effort?: string;
  info: UsageAgentInfo;
}

let deps: Deps | null = null;
const sessions = new Map<string, SessionState>();
let hourStart = 0;
let linesThisHour = 0;
let dropped = 0;
let stopListening: (() => void) | null = null;
/** Project ids by path key, so a line names the project without its path. */
let projectIds = new Map<string, string>();

async function refreshProjectIds(): Promise<void> {
  try {
    const projects = await projectStore.list();
    projectIds = new Map(projects.map((p) => [projectStore.projectPathKey(p.path), p.id]));
  } catch {
    // telemetry-exempt: lines go without a project id until the next read
  }
}

function now(): number {
  return deps?.now() ?? Date.now();
}

function write(msg: string, meta: Record<string, unknown>): void {
  const t = now();
  if (t - hourStart >= 60 * 60_000) {
    if (dropped > 0) emit('Usage lines dropped over the hourly limit', { dropped, limit: USAGE_LOG_MAX_LINES_PER_HOUR });
    hourStart = t;
    linesThisHour = 0;
    dropped = 0;
  }
  if (linesThisHour >= USAGE_LOG_MAX_LINES_PER_HOUR) {
    dropped++;
    return;
  }
  linesThisHour++;
  emit(msg, meta);
}

/** A finished turn or run. The store has no hourly limit: a line dropped from the log is still counted. */
function writeTurn(turn: Record<string, unknown>): void {
  const at = now();
  const meta = { recordId: randomUUID(), at: new Date(at).toISOString(), ...turn };
  recordUsageTurn(meta, at);
  write('Usage turn', meta);
}

function emit(msg: string, meta: Record<string, unknown>): void {
  if (deps) deps.log(msg, meta);
  else appLog(USAGE_LOG_NS, 'info', msg, { meta });
}

function agentInfo(agentId: string): UsageAgentInfo {
  if (deps) return deps.agentInfo(agentId);
  if (isDispatcherIdentityAgentId(agentId)) return { role: 'dispatcher' };
  const known = knownAgent(agentId);
  if (!known) return { role: 'unknown' };
  const role: UsageRole = known.quick ? 'quick' : known.parentAgentId ? 'helper' : known.orchestrates ? 'orchestrator' : 'agent';
  // Typed as required, but read from saved config: a missing or odd value just leaves the project out.
  // Project-targeted controller helpers attribute to their target project id, never their store path (#4749).
  const projectPath = known.targetProjectPath ?? known.projectPath;
  const projectId = typeof projectPath === 'string' && projectPath ? projectIds.get(projectStore.projectPathKey(projectPath)) : undefined;
  return { role, ...(known.parentAgentId && { parentAgentId: known.parentAgentId }), ...(projectId && { projectId }) };
}

function who(s: SessionState): Record<string, unknown> {
  // The agent registry fills in after startup, and a new helper's config is read a moment after it starts.
  if (s.info.role === 'unknown') s.info = agentInfo(s.agentId);
  return {
    agentId: s.agentId,
    role: s.info.role,
    ...(s.info.parentAgentId && { parentAgentId: s.info.parentAgentId }),
    ...(s.info.projectId && { projectId: s.info.projectId }),
    sessionId: s.sessionId,
    ...(s.nativeSessionId && { nativeSessionId: s.nativeSessionId }),
    resumed: s.resumed,
    driver: s.driver,
    provider: s.provider,
    model: s.model ?? 'unknown',
    effort: s.effort ?? 'unknown',
  };
}

/** Figures flat and numeric: a nested `tokens` object would read as a secret to diag redaction. */
function sampleMeta(sample: UsageSample): Record<string, unknown> {
  return {
    kind: sample.kind,
    source: sample.source,
    dedup: sample.dedup,
    scope: sample.scope,
    completeness: sample.completeness,
    ...sample.figures,
    ...(sample.turnIndex !== undefined && { turnIndex: sample.turnIndex }),
    ...(sample.durationMs !== undefined && { durationMs: sample.durationMs }),
    ...(sample.baseline && { baseline: sample.baseline }),
    ...(sample.reset && { reset: true }),
    ...(sample.subagentExcluded && { subagentExcluded: true }),
  };
}

/** Log what the meter published for one chat event. */
function logRunUsage({ event, samples }: RunUsageEvent): void {
  const key = `${event.agentId}\u0000${event.sessionId}`;
  if (event.type === 'session_started') {
    const d = event.data;
    const s: SessionState = {
      agentId: event.agentId,
      sessionId: event.sessionId,
      driver: d.driver,
      provider: d.provider,
      resumed: d.resumed === true,
      ...(d.nativeSessionId && { nativeSessionId: d.nativeSessionId }),
      ...(d.model && { model: d.model }),
      info: agentInfo(event.agentId),
    };
    sessions.set(key, s);
    write('Usage session started', who(s));
    return;
  }
  const s = sessions.get(key);
  if (!s) return;
  switch (event.type) {
    case 'session_info':
      if (event.data.nativeSessionId) s.nativeSessionId = event.data.nativeSessionId;
      if (event.data.model) s.model = event.data.model;
      return;
    case 'model_changed':
      // A change with no effort leaves it unknown: the model may have none, or (a Codex server
      // reroute, model/rerouted) the provider didn't say. Never carry the earlier one over.
      s.model = event.data.modelId;
      s.effort = event.data.effort;
      return;
    case 'turn_ended': {
      const [sample] = samples;
      if (sample) writeTurn({ ...who(s), ...(event.turnId && { turnId: event.turnId }), stopReason: event.data.stopReason, ...sampleMeta(sample) });
      return;
    }
    case 'session_ended': {
      sessions.delete(key);
      if (event.data.reason === 'fallback') return;
      for (const sample of samples) write('Usage session total', { ...who(s), ...sampleMeta(sample) });
      return;
    }
    default:
      return;
  }
}

/** What one run used, however it was read: headless stream events or a terminal session's own file. */
export interface RunUsage {
  tokens: TokenUsage;
  source: UsageSource;
  dedup: UsageDedup;
}

interface RunLine {
  agentId: string;
  sessionId: string;
  nativeSessionId?: string;
  driver: 'headless' | 'terminal';
  provider?: string;
  model?: string;
  effort?: string;
  /** Model and effort are what the run was started with, not a provider report. */
  requested: boolean;
  outcome: string;
  durationMs?: number;
  usage: RunUsage | undefined;
  /** Why a run has no figures, when the reader knows (e.g. `not_supported`). */
  coverage?: string;
  /** The reader stopped before the start of the run: figures cover only its latest part. */
  partial?: boolean;
}

function writeRunLine(run: RunLine): void {
  try {
    const info = agentInfo(run.agentId);
    const figures: UsageFigures = {};
    for (const k of USAGE_FIGURE_KEYS) if (run.usage?.tokens[k] !== undefined) figures[k] = run.usage.tokens[k];
    writeTurn({
      agentId: run.agentId,
      role: info.role,
      ...(info.parentAgentId && { parentAgentId: info.parentAgentId }),
      ...(info.projectId && { projectId: info.projectId }),
      sessionId: run.sessionId,
      ...(run.nativeSessionId && { nativeSessionId: run.nativeSessionId }),
      turnId: 'run',
      resumed: false,
      driver: run.driver,
      provider: run.provider ?? 'unknown',
      model: run.model ?? 'unknown',
      effort: run.effort ?? 'unknown',
      ...(run.requested && { requested: true }),
      kind: 'run',
      source: run.usage?.source ?? 'unknown',
      dedup: run.usage?.dedup ?? 'none',
      scope: 'unscoped',
      completeness: run.partial && usageCompleteness(figures) === 'complete' ? 'partial' : usageCompleteness(figures),
      ...figures,
      ...(run.durationMs !== undefined && { durationMs: run.durationMs }),
      ...(run.coverage && { coverage: run.coverage }),
      ...(run.partial && { partial: true }),
      stopReason: run.outcome,
    });
  } catch {
    // telemetry-exempt: a usage line never affects the run it describes
  }
}

/**
 * One line for a finished headless run (`codex exec`, `claude -p`): not a chat
 * session, so it has no turns of its own. Logged as a `Usage turn` of kind
 * `run`, so the rollup adds it like any turn. Provider, model and effort are
 * what the run was started with (`requested: true`), not a provider report.
 */
export function logHeadlessRunUsage(run: {
  agentId: string;
  startedAt: number;
  provider?: string;
  model?: string;
  effort?: string;
  outcome: string;
  durationMs?: number;
  usage: HeadlessRunUsage | undefined;
}): void {
  writeRunLine({ ...run, sessionId: `headless:${run.startedAt}`, driver: 'headless', requested: true });
}

/**
 * One line for a finished terminal (TUI) run, read from the CLI's own session
 * file (terminal-usage.ts). Model and effort are the file's own when it names
 * them. `coverage` says why a run has no figures (`not_supported` for a CLI
 * whose files aren't read, `no_session` when the run's session wasn't found).
 */
export function logTerminalRunUsage(run: {
  agentId: string;
  startedAt: number;
  provider: string;
  nativeSessionId?: string;
  model?: string;
  effort?: string;
  outcome: string;
  durationMs?: number;
  usage: RunUsage | undefined;
  coverage?: string;
  partial?: boolean;
}): void {
  writeRunLine({ ...run, sessionId: `terminal:${run.startedAt}`, driver: 'terminal', requested: false });
}

/** Start logging. Idempotent. */
export function startUsageAttributionLog(): void {
  if (stopListening) return;
  void refreshProjectIds();
  const stopProjects = projectStore.onProjectsChanged(() => void refreshProjectIds());
  const stopUsage = subscribeRunUsage(logRunUsage);
  stopListening = () => {
    stopUsage();
    stopProjects();
  };
}

/** For tests: the agent lookup, where lines go, and the clock. */
export function _setUsageAttributionDepsForTesting(next: Deps | null): void {
  deps = next;
}

export function _resetUsageAttributionForTesting(): void {
  stopListening?.();
  stopListening = null;
  sessions.clear();
  projectIds = new Map();
  hourStart = 0;
  linesThisHour = 0;
  dropped = 0;
  deps = null;
}
