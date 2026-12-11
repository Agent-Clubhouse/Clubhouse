/**
 * Whether agents may launch. Shutdown closes it first (#2053), so a wake,
 * resume or new agent can't start a runtime while the others are being
 * stopped, or after config was restored.
 */
let closedFor: string | null = null;
let admissionGeneration = Symbol();
let workClosed = false;
const workWaiters = new Set<() => void>();
const activeWork = new Map<string, number>();

export class LaunchesClosedError extends Error {
  constructor(reason: string) {
    super(`Clubhouse is ${reason}; not starting new agents`);
    this.name = 'LaunchesClosedError';
  }
}

export function closeLaunches(reason: string): void {
  admissionGeneration = Symbol();
  closedFor = reason;
}

/** Reopen after a shutdown that didn't end the app (a failed update apply, the dev restart). */
export function reopenLaunches(): void {
  closedFor = null;
  workClosed = false;
  for (const resolve of workWaiters) resolve();
  workWaiters.clear();
}

export function launchesOpen(): boolean {
  return closedFor === null;
}

/** Observation only: a close permanently invalidates this capture, even after reopening.
 * Does not cancel work or grant settings, runtime or agent authority. */
export function captureLaunchAdmission(): () => boolean {
  const generation = admissionGeneration;
  const wasOpen = launchesOpen();
  return () => wasOpen && generation === admissionGeneration && launchesOpen();
}

export function assertLaunchesOpen(): void {
  if (closedFor !== null) throw new LaunchesClosedError(closedFor);
}

/** Remote updates freeze new messages as well as launches until shutdown ends or aborts. */
export function closeAgentWork(): void {
  workClosed = true;
}

export function agentWorkOpen(): boolean {
  return !workClosed;
}

/** Thrown while a restart is preparing, so callers can tell it apart from a failure. */
export class AgentWorkClosedError extends Error {
  readonly code = 'host_restarting';
  constructor() {
    super('Clubhouse is restarting; not accepting new agent work.');
    this.name = 'AgentWorkClosedError';
  }
}

export function assertAgentWorkOpen(): void {
  if (workClosed) throw new AgentWorkClosedError();
}

export function whenAgentWorkOpen(): Promise<void> {
  return workClosed ? new Promise((resolve) => { workWaiters.add(resolve); }) : Promise.resolve();
}

export function hasAgentWorkInFlight(agentId: string): boolean {
  return activeWork.has(agentId);
}

export async function runAgentWork<T>(agentId: string, run: () => Promise<T>): Promise<T> {
  assertAgentWorkOpen();
  activeWork.set(agentId, (activeWork.get(agentId) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const remaining = activeWork.get(agentId)! - 1;
    if (remaining) activeWork.set(agentId, remaining);
    else activeWork.delete(agentId);
  }
}
