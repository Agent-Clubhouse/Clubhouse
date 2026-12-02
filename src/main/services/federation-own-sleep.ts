/**
 * Cross-computer sleep (#4011): the one place the recipient Dispatcher-control deny (D232) admits a
 * remote caller. The federation receiver opens a token around exactly one call of this computer's own
 * Dispatcher's bound sleep_agent wire tool. The token is single use, bound to that Dispatcher, target,
 * calling controller and its pairing, and closed when the call returns. Nothing else can open one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface OwnSleepAdmission {
  dispatcherId: string;
  targetId: string;
  machine: string;
  callerAgentId: string;
  /** Main-owned: the binding, Dispatcher, controller and pairing captured at admission are all still current. */
  current(): boolean;
}

interface OwnSleepToken extends OwnSleepAdmission { used: boolean; closed: boolean }

const tokens = new AsyncLocalStorage<OwnSleepToken>();

/** Runs `call` with a one-use token. Closed in finally: a detached continuation finds it closed. */
export async function runOwnDispatcherSleep<T>(admission: OwnSleepAdmission, call: () => Promise<T>): Promise<T> {
  const token: OwnSleepToken = { ...admission, used: false, closed: false };
  try { return await tokens.run(token, call); }
  finally { token.closed = true; }
}

/**
 * Takes the token for exactly this Dispatcher and target, once. A second, nested, parallel or late
 * capture gets nothing. The returned admission stays bound to the closed flag.
 */
export function takeOwnDispatcherSleep(dispatcherId: string, targetId: string): (OwnSleepAdmission & { open(): boolean }) | undefined {
  const token = tokens.getStore();
  if (!token || token.closed || token.used || token.dispatcherId !== dispatcherId || token.targetId !== targetId) return undefined;
  token.used = true;
  return { ...token, open: () => !token.closed && token.current() };
}
