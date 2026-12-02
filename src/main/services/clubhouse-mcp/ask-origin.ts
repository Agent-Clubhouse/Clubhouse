/**
 * Who a federation receiver is running a call for (#4011, #4138), so Needs you can say a request came
 * from another computer. Labelling only: it never changes a request's key, approval or answer.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface AskOrigin { name: string; machineName: string }
const origins = new AsyncLocalStorage<AskOrigin>();

export function runForRemoteOrigin<T>(origin: AskOrigin, run: () => Promise<T>): Promise<T> { return origins.run(origin, run); }
export function remoteAskOrigin(): AskOrigin | undefined { return origins.getStore(); }
