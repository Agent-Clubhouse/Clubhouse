/** Main-only serialization. Tokens are scoped capabilities, never wire data. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import type { TelemetrySettings } from './settings';
import type { TelemetrySecrets } from './secret-store';

export class TelemetryMutationError extends Error {
  constructor() { super('Telemetry export configuration changed or its operation ended. Review and approve the current configuration.'); }
}
declare const tokenBrand: unique symbol;
export interface TelemetryMutationToken { readonly [tokenBrand]: true }
type Operation = 'snapshot' | 'dispatcher' | 'settings' | 'secrets' | 'opt-in' | 'runtime';
interface Holder { token: TelemetryMutationToken; operation: Operation; active: boolean }
let holder: Holder | undefined;
let queue: Promise<unknown> = Promise.resolve();
const versions = { settings: 0, secrets: 0, 'opt-in': 0 };
const fingerprintKey = randomBytes(32);

/** Keyed, process-private revision evidence, never a digest guessable from a credential. */
export function telemetryRevisionFingerprint(value: unknown): string {
  return createHmac('sha256', fingerprintKey).update(JSON.stringify([versions, value])).digest('hex');
}
export function telemetryTargetFingerprint(value: unknown): string {
  return createHmac('sha256', fingerprintKey).update(JSON.stringify(value)).digest('hex');
}
export function assertTelemetryMutation(token: TelemetryMutationToken): void {
  if (!holder?.active || holder.token !== token) throw new TelemetryMutationError();
}
export function noteTelemetryMutation(source: keyof typeof versions, token: TelemetryMutationToken): void {
  assertTelemetryMutation(token);
  versions[source]++;
}
/** Only an explicitly supplied live token can reenter. Ambient callbacks get no writer authority. */
export function withTelemetryMutation<T>(operation: Operation, work: (token: TelemetryMutationToken) => Promise<T>, token?: TelemetryMutationToken): Promise<T> {
  if (token) {
    assertTelemetryMutation(token);
    if (holder?.operation !== 'dispatcher' && holder?.operation !== 'runtime' && holder?.operation !== operation) return Promise.reject(new TelemetryMutationError());
    return work(token);
  }
  const run = queue.catch(() => {}).then(async () => {
    const own: Holder = { token: Object.freeze({}) as TelemetryMutationToken, operation, active: true };
    holder = own;
    try { return await work(own.token); }
    finally { own.active = false; if (holder === own) holder = undefined; }
  });
  queue = run;
  return run;
}

export interface BoundTelemetryOperation {
  readonly token: TelemetryMutationToken;
  readonly settings: TelemetrySettings;
  readonly secrets: TelemetrySecrets;
  readonly check: () => void;
  finished: boolean;
  accepted: boolean;
}
const boundOperation = new AsyncLocalStorage<BoundTelemetryOperation>();
/** Bootstrap may reuse the holder; ordinary settings/secret writers still require an explicit token. */
export function currentBoundTelemetryOperation(): BoundTelemetryOperation | undefined {
  const bound = boundOperation.getStore();
  if (bound) { if (bound.finished) throw new TelemetryMutationError(); assertTelemetryMutation(bound.token); bound.check(); }
  return bound;
}
export async function withBoundTelemetryOperation<T>(bound: BoundTelemetryOperation, work: () => Promise<T>): Promise<T> {
  assertTelemetryMutation(bound.token);
  if (bound.finished) throw new TelemetryMutationError();
  try { return await boundOperation.run(bound, work); }
  finally { bound.finished = true; }
}
/** Compare and logical commit are synchronous. Durable I/O remains a distinct awaited step. */
export function telemetryLogicalCommit(token: TelemetryMutationToken, check: () => void, commit: () => void): void {
  assertTelemetryMutation(token);
  check();
  assertTelemetryMutation(token);
  commit();
}
