import { ANNEX_OPERATIONS, annexOperationPathPattern, type AnnexOperationDefinition } from './annex-operations-contract';
import type { HostAvailability, HostAvailabilityChange, HostAvailabilityResult, HostAvailabilityTarget } from './host-availability';

export function operationFamily(family: string): readonly AnnexOperationDefinition[] {
  const operations = ANNEX_OPERATIONS.filter(operation => operation.family === family);
  if (!operations.length) throw new Error(`Unknown operation family: ${family}`);
  return operations;
}

export function operationDefinition(id: string): AnnexOperationDefinition {
  const operation = ANNEX_OPERATIONS.find(candidate => candidate.id === id);
  if (!operation) throw new Error(`Unknown operation: ${id}`);
  return operation;
}

/** A route's method, anchored pattern and operation argument come from one declaration. */
export function deriveOperationRouteRows<Context>(
  family: string,
  handler: (context: Context, operation: AnnexOperationDefinition) => Promise<void>,
): Array<{ method: string; pattern: RegExp; handler: (context: Context) => Promise<void> }> {
  return operationFamily(family).map(operation => ({
    method: operation.method, pattern: annexOperationPathPattern(operation.path),
    handler: context => handler(context, operation),
  }));
}

export type HostOperationAction = 'view' | 'review' | 'submit' | 'status';

/** The routes of a reviewed host operation: each view, the review of a change to it, then the one submit and its receipt. */
export function hostOperationRoutes(kind: string, views: string[]): Array<{ method: string; pattern: RegExp; action: HostOperationAction }> {
  return [
    ...views.flatMap(view => [
      { method: 'GET', pattern: annexOperationPathPattern(view), action: 'view' as const },
      { method: 'POST', pattern: annexOperationPathPattern(`${view}/reviews`), action: 'review' as const },
    ]),
    { method: 'POST', pattern: annexOperationPathPattern(`/api/v1/${kind}/operations`), action: 'submit' },
    { method: 'GET', pattern: annexOperationPathPattern(`/api/v1/${kind}/operations/{operation}`), action: 'status' },
  ];
}

/** requireController retains the direct pinned-controller/reverse active-desktop decision,
 * including its exact refusal bytes. phoneUses is consumption metadata, never authority. */
export function operationControllerRefused(
  operation: AnnexOperationDefinition, requireController: () => boolean, resume: () => void,
): boolean {
  if (operation.auth.direct !== 'paired-pinned-controller' || operation.auth.reverse !== 'active-desktop-network-member') {
    throw new Error(`Unsupported operation authority: ${operation.id}`);
  }
  if (!requireController()) return false;
  resume();
  return true;
}

/** The caller owns the original connection/pairing lifetime. Preserve short-circuit order:
 * a dead lifetime must not reauthorize a replacement connection. Call at each await boundary. */
export function deriveOperationCurrent(
  operation: AnnexOperationDefinition, live: () => boolean, reauthorize: () => boolean, revoked: () => Error,
): () => void {
  return () => {
    if (!live() || (operation.auth.revalidate && !reauthorize())) throw revoked();
  };
}

export function operationRequestMaxBytes(operation: AnnexOperationDefinition): number | undefined {
  return operation.sizeLimits.find(limit => limit.scope === 'request-body')?.bytes;
}

/** Legacy handlers project domain errors identically for both family members. */
export function operationRefusalStatus(operation: AnnexOperationDefinition, code: string): number {
  return operationFamily(operation.family).flatMap(member => member.refusals).find(refusal => refusal.code === code)?.status ?? 500;
}

export function deriveOperationRequest(operation: AnnexOperationDefinition, body?: unknown): {
  method: AnnexOperationDefinition['method']; path: string; body?: string; headers?: Record<string, string>;
} {
  return { method: operation.method, path: operation.path,
    ...(operation.request && body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  };
}

/** Preserve the client's deliberately bounded projection, including old-host 404 support. */
export function operationClientRefusal(operation: AnnexOperationDefinition, status: number): Error | undefined {
  if (status === operation.response.status) return undefined;
  const binding = operation.binding;
  if (!binding) throw new Error(`Missing client binding: ${operation.id}`);
  return new Error(binding.clientRefusals[String(status)] ?? binding.clientFallbackError);
}

/** All operations sharing a channel must agree; retain its literal IPC type. */
export function operationIpcChannel<Family extends string>(family: Family): `annex-client:${Family}` {
  const operations = operationFamily(family), channel = operations[0].binding?.ipcChannel;
  if (channel !== `annex-client:${family}` || operations.some(operation => operation.binding?.ipcChannel !== channel)) {
    throw new Error(`Inconsistent operation channel: ${family}`);
  }
  // Equality above validates the literal return type; the value itself is catalog data.
  return channel as `annex-client:${Family}`;
}

export function bindOperationIpc<Handler>(
  family: string, register: (channel: string, handler: NoInfer<Handler>) => void, handler: Handler, expectedChannel: string,
): void {
  const channel = operationIpcChannel(family);
  if (channel !== expectedChannel) throw new Error(`Operation IPC drift: ${family}`);
  register(channel, handler);
}

export interface HostAvailabilityPreload {
  hostAvailability(target: HostAvailabilityTarget): Promise<HostAvailability>;
  changeHostAvailability(target: HostAvailabilityTarget, change: HostAvailabilityChange): Promise<HostAvailabilityResult>;
}

/** Forward exactly the supplied arguments: a read sends target only, never an extra undefined. */
export function deriveOperationPreload<Methods extends object>(
  family: string, invoke: (channel: string, ...args: unknown[]) => Promise<unknown>, expectedChannel: string,
): Methods {
  const channel = operationIpcChannel(family);
  if (channel !== expectedChannel) throw new Error(`Operation preload drift: ${family}`);
  const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const operation of operationFamily(family)) {
    const name = operation.binding?.preloadMethod;
    if (!name || methods[name]) throw new Error(`Missing or duplicate preload binding: ${operation.id}`);
    methods[name] = (...args) => invoke(channel, ...args);
  }
  return methods as Methods;
}
