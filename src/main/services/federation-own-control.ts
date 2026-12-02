/**
 * Dispatcher controls across computers (#4011): the one place the recipient Dispatcher-control deny (D232)
 * admits a remote caller. The federation receiver opens a token around exactly one call of this computer's
 * own Dispatcher's bound wire tool: sleep_agent, preview_provider or change_provider. The token is single
 * use, names that exact tool, is bound to that Dispatcher, target, calling controller and its pairing, and
 * is closed when the call returns. A token for one tool never admits another. Nothing else can open one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type OwnControlTool = 'sleep_agent' | 'preview_provider' | 'change_provider';

export interface OwnControlAdmission {
  tool: OwnControlTool;
  dispatcherId: string;
  targetId: string;
  machine: string;
  callerAgentId: string;
  /** Main-owned: the binding, grants, target, Dispatcher, controller and pairing captured at admission are all still current. */
  current(): boolean;
}

interface OwnControlToken extends OwnControlAdmission { used: boolean; closed: boolean }

const tokens = new AsyncLocalStorage<OwnControlToken>();

/** Runs `call` with a one-use token. Closed in finally: a detached continuation finds it closed. */
export async function runOwnDispatcherControl<T>(admission: OwnControlAdmission, call: () => Promise<T>): Promise<T> {
  const token: OwnControlToken = { ...admission, used: false, closed: false };
  try { return await tokens.run(token, call); }
  finally { token.closed = true; }
}

/**
 * Takes the token for exactly this tool, Dispatcher and target, once. A second, nested, parallel or late
 * capture, or a capture for any other tool, gets nothing. The returned admission stays bound to the closed flag.
 */
export function takeOwnDispatcherControl(dispatcherId: string, targetId: string, tool: OwnControlTool): (OwnControlAdmission & { open(): boolean }) | undefined {
  const token = tokens.getStore();
  if (!token || token.closed || token.used || token.tool !== tool || token.dispatcherId !== dispatcherId || token.targetId !== targetId) return undefined;
  token.used = true;
  return { ...token, open: () => !token.closed && token.current() };
}
