import type { ManagedRestartStatus } from '../../../shared/managed-agents-types';

type Observation = { running: boolean; runtime: unknown; sessionId: string | undefined };
export interface RestartStatusReader {
  observe: () => Observation;
  activation: () => Promise<unknown>;
  status: () => Promise<unknown>;
  receipt: () => Promise<unknown>;
}
const record = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const boolean = (v: unknown): boolean | null => typeof v === 'boolean' ? v : null;
const time = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined;
const summary = (v: unknown): ManagedRestartStatus['provider']['skills'] => v === 'confirmed' || v === 'not_in_report' || v === 'none_assigned' ? v : 'not_confirmed';

/** Project only enums/booleans/normalized timestamps. Never copy names, paths, errors, parts or configuration. */
export function projectRestartStatus(agentId: string, activation: unknown, status: unknown, receipt: unknown, receiptAvailable: boolean): ManagedRestartStatus {
  const a = record(activation), s = record(status), r = record(receipt);
  const bound = a.agentId === agentId;
  const running = bound ? record(a.running) : {};
  const materialized = bound ? record(a.materialized) : {};
  const provider = bound && running.matchesDesired === true ? record(a.providerConfirmedLoaded) : {};
  const changes = Array.isArray(s.changes) ? s.changes : [];
  const matched = running.matchesDesired === true;
  const requestedAt = time(r.requestedAt), finishedAt = time(r.finishedAt);
  const outcome = r.outcome;
  const validReceipt = receiptAvailable && r.agentId === agentId && typeof r.fresh === 'boolean' && requestedAt && (outcome === 'requested' || outcome === 'completed' || outcome === 'failed');
  return {
    version: 1, observation: bound && s.managed === true ? 'current' : 'unavailable',
    managed: boolean(s.managed), running: boolean(running.status === 'running' ? true : running.status === 'stopped' ? false : undefined),
    saved: bound ? a.desired ? true : a.configured ? false : null : null,
    materialized: materialized.status === 'failed' ? 'failed' : materialized.status === 'recorded' ? materialized.matchesDesired === true ? 'matches' : materialized.matchesDesired === false ? 'different' : 'not_confirmed' : 'not_confirmed',
    runningMatchesDesired: boolean(running.matchesDesired),
    provider: { skills: summary(provider.skills), mcpTools: summary(provider.mcpTools), instructions: 'not_confirmed' },
    waiting: {
      access: changes.includes('Access changed') ? true : matched ? false : null,
      // Older launch fingerprints do not include Context. Absence is not evidence it was applied.
      context: changes.includes('Context changed') ? true : null,
      model: changes.includes('The model changed') ? true : matched ? false : null,
      other: s.waiting === true ? true : matched ? false : null,
    },
    receiptAvailable: receiptAvailable && (receipt === null || !!validReceipt),
    receipt: validReceipt ? { outcome, requestedAt, fresh: r.fresh as boolean, ...(finishedAt && { finishedAt }) } : null,
  };
}

/** On-demand observation only; no prompt, provider probe, start, stop, permission change or retry. */
export async function readRestartStatus(projectPath: string, agentId: string, supplied?: RestartStatusReader): Promise<ManagedRestartStatus> {
  const deps = supplied ?? await (async (): Promise<RestartStatusReader> => {
    const [managed, system, runtimes, state] = await Promise.all([import('./index'), import('../agent-system'), import('../agent-runtime'), import('./state-store')]);
    return {
      observe: () => { const runtime = runtimes.getAgentRuntime(agentId); return { running: system.isAgentRunning(agentId), runtime, sessionId: runtime?.getSessionId?.() }; },
      activation: () => managed.activationFor(projectPath, agentId),
      status: () => managed.statusFor(projectPath, agentId),
      receipt: () => state.readRestartReceiptForDisplay(agentId),
    };
  })();
  const before = deps.observe();
  const [activation, status, receipt] = await Promise.allSettled([Promise.resolve().then(deps.activation), Promise.resolve().then(deps.status), Promise.resolve().then(deps.receipt)]);
  const result = projectRestartStatus(agentId, activation.status === 'fulfilled' ? activation.value : null, status.status === 'fulfilled' ? status.value : null, receipt.status === 'fulfilled' ? receipt.value : null, receipt.status === 'fulfilled');
  const after = deps.observe();
  if (before.runtime !== after.runtime || before.sessionId !== after.sessionId || before.running !== after.running || result.running !== null && result.running !== after.running) {
    return { ...result, observation: 'changed', running: null, runningMatchesDesired: null, provider: { skills: 'not_confirmed', mcpTools: 'not_confirmed', instructions: 'not_confirmed' } };
  }
  // A failed activation/provider lookup still leaves an observed host run state and its receipt inspectable.
  return { ...result, running: result.running ?? after.running };
}
