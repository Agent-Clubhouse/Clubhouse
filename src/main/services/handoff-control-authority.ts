import { AsyncLocalStorage } from 'async_hooks';

// A by-hand command retains its original paired controller across queued work.
// Agent and receiver-worker calls have no extra authority and keep their policy.
const authority = new AsyncLocalStorage<{ current: () => void; active: boolean }>();
export async function withHandoffControlAuthority<T>(current: () => void, work: () => Promise<T>): Promise<T> {
  const scope = { current, active: true };
  try { return await authority.run(scope, work); }
  finally { scope.active = false; } // Accepted background transfer owns its own authority.
}
export function assertHandoffControlAuthority(): void {
  const scope = authority.getStore();
  if (scope?.active) scope.current();
}
