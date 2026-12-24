/** Every switch of an agent to managed, one after another (the tail of each agent's queue). */
const switching = new Map<string, Promise<unknown>>();

/**
 * Run a switch of this agent after any other switch of it has finished, so two
 * never make the same parts twice: the second finds the agent managed.
 */
export function withSwitchLock<T>(agentId: string, run: () => Promise<T>): Promise<T> {
  const previous = switching.get(agentId) ?? Promise.resolve();
  const next = previous.then(run, run);
  const tail: Promise<void> = next.then((): void => undefined, (): void => undefined);
  switching.set(agentId, tail);
  void tail.then(() => { if (switching.get(agentId) === tail) switching.delete(agentId); });
  return next;
}
