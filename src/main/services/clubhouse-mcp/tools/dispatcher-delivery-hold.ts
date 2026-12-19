/** In-memory delivery gate while a person needs to finish Restart. */
const temporary = new Map<string, Set<{ waiting: Promise<void>; release: () => void }>>();
const held = new Map<string, { waiting: Promise<void>; release: () => void }>();
const stopped = new Map<string, number>();
export function dispatcherStopGeneration(agentId: string): number { return stopped.get(agentId) ?? 0; }
export function noteDispatcherProcessStopped(agentId: string): void { stopped.set(agentId, dispatcherStopGeneration(agentId) + 1); }
const listeners = new Set<(agentId: string) => void>();
export function onDispatcherAdmissionChange(listener: (agentId: string) => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function notifyDispatcherAdmissionChange(agentId: string): void { for (const listener of listeners) listener(agentId); }
export function holdDispatcherUntilRestart(agentId: string): void {
  if (held.has(agentId)) return;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  held.set(agentId, { waiting, release });
  notifyDispatcherAdmissionChange(agentId);
}
export function dispatcherAdmissionsHeld(agentId: string): boolean { return held.has(agentId) || temporary.has(agentId); }
export function dispatcherNeedsRestart(agentId: string): boolean { return held.has(agentId); }
export async function waitForDispatcherRestart(agentId: string): Promise<void> {
  while (!held.has(agentId) && temporary.has(agentId)) {
    let stop = () => {};
    try { await new Promise<void>(resolve => {
      stop = onDispatcherAdmissionChange(id => { if (id === agentId) resolve(); });
      void Promise.all([...(temporary.get(agentId) ?? [])].map(gate => gate.waiting)).then(() => resolve());
    }); } finally { stop(); }
  }
}
export function releaseDispatcherAfterRestart(agentId: string): void {
  const gate = held.get(agentId);
  held.delete(agentId);
  gate?.release();
  notifyDispatcherAdmissionChange(agentId);
}
/** Stop new admissions synchronously while a failed-turn recovery checks the live session. */
export function freezeDispatcherAdmissions(agentId: string): () => void {
  let resolve!: () => void;
  const gate = { waiting: new Promise<void>(done => { resolve = done; }), release: () => resolve() };
  const gates = temporary.get(agentId) ?? new Set();
  gates.add(gate); temporary.set(agentId, gates);
  return () => { gates.delete(gate); if (!gates.size) temporary.delete(agentId); gate.release(); };
}
export function _resetDispatcherDeliveryHoldForTesting(): void {
  stopped.clear();
  for (const gates of temporary.values()) for (const gate of gates) gate.release();
  temporary.clear();
  for (const id of [...held.keys()]) releaseDispatcherAfterRestart(id);
}
