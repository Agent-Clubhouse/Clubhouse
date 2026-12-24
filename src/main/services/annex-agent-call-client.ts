/**
 * What agents ask of agents on another computer: call receipts, the catalogs they may read,
 * which delivery contracts a computer takes, artifacts, and a person's answer to a permission
 * request. All of it goes over the pinned connection.
 */
import type { PermissionResolveOutcome } from '../../shared/permission-types';
import type { DirectCallReceiptQuery, DispatcherReadQuery, ProjectCatalogQuery } from './annex-agent-calls';
import type { AnnexSend } from './annex-parity-call';

export interface AgentCallHosts {
  send: AnnexSend;
  sendJson(machine: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, options?: { signal?: AbortSignal; maxResponseBytes?: number }): Promise<{ status: number; body: unknown }>;
  /** Names the pinned connection a request to `machine` would use now, by the same route order as `send`. */
  connectionOf(machine: string): string;
}

/** What one computer's delivery capability answer says it takes. */
interface AgentDeliverySupport { durable: boolean; groupCalls: boolean; wakeGrants: boolean; heldMessages: boolean }

export function agentCalls({ send, sendJson, connectionOf }: AgentCallHosts) {
  async function requestDirectCallReceipt(machine: string, query: DirectCallReceiptQuery): Promise<unknown> {
    const response = await sendJson(machine, 'GET', `/api/v1/network/agent-call-receipt?${new URLSearchParams(receiptParams(query))}`, undefined, { maxResponseBytes: 4096 });
    if (response.status === 503 && (response.body as { error?: string } | null)?.error === 'delivery_store_unavailable') {
      const { DirectCallReceiptStoreError } = await import('./annex-agent-calls');
      throw new DirectCallReceiptStoreError('delivery_store_unavailable');
    }
    return response.status === 200 ? response.body : undefined;
  }

  /** A pinned, cancellable GET between agents: reverse control never retains its body by ID, and it never uses the human catalog. */
  async function networkRead(machine: string, name: string, params: Record<string, string>, options: { signal?: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }> {
    const response = await send(machine, { method: 'GET', path: `/api/v1/network/${name}?${new URLSearchParams(params)}`, timeoutMs: 10_000,
      signal: options.signal, maxResponseBytes: Math.min(options.maxResponseBytes, 512 * 1024) });
    return { status: response.status, body: JSON.parse(response.body.toString('utf8')) };
  }

  const catalogRead = (name: string) => (machine: string, { callerId, epoch, followUp }: ProjectCatalogQuery, options: { signal: AbortSignal; maxResponseBytes: number }) => (
    networkRead(machine, name, { callerId, sender: epoch.sender, receiver: epoch.receiver, ...(followUp && { operationId: followUp.operationId, requestId: followUp.requestId }) }, options)
  );
  const requestAgentProjectCatalog = catalogRead('agent-project-catalog');
  const requestAgentActionsCatalog = catalogRead('agent-actions-catalog');

  /** A controller's read on the other computer's Dispatcher (#4011). */
  const requestDispatcherRead = (machine: string, { callerId, targetId, tool, args, epoch }: DispatcherReadQuery, options: { signal: AbortSignal; maxResponseBytes: number }) => (
    networkRead(machine, 'dispatcher-read', { callerId, targetId, tool, args: JSON.stringify(args), sender: epoch.sender, receiver: epoch.receiver }, options)
  );

  const receiptParams = ({ callId, callerId, targetId, epoch, payloadHash }: DirectCallReceiptQuery) => (
    { callId, callerId, targetId, sender: epoch.sender, receiver: epoch.receiver, payloadHash }
  );

  /** Rechecks only a retained source admission; no approval or execution is requested. */
  const requestHeldMessageCheck = (machine: string, query: DirectCallReceiptQuery) => (
    networkRead(machine, 'held-message-check', receiptParams(query), { maxResponseBytes: 4096 })
  );

  /** One answer, or the request for it, per computer; good only on the connection it was asked on (#5526). */
  const deliverySupport = new Map<string, { connection: string; answer: Promise<AgentDeliverySupport> }>();

  /** Forgets what one computer, or without a name every computer, answered. */
  function forgetDeliverySupport(machine?: string): void {
    if (machine === undefined) deliverySupport.clear();
    else deliverySupport.delete(machine.toLowerCase());
  }

  async function askDeliverySupport(machine: string): Promise<AgentDeliverySupport> {
    const response = await postToMachine(machine, '/api/v1/network/agent-delivery-capabilities', {}, { maxResponseBytes: 4096 });
    if (response.status !== 404 && response.status !== 200) throw new Error(`Durable delivery negotiation failed (${response.status}).`);
    const body = response.status === 200 ? response.body as Record<string, unknown> | null : null;
    const durable = !!body && body.deliveryVersion === 1 && body.receiptBoundary === 'runtime-accepted';
    return {
      durable, groupCalls: durable && body.groupCallVersion === 1,
      wakeGrants: durable && body.wakeGrantVersion === 1, heldMessages: durable && body.heldMessageVersion === 1,
    };
  }

  /**
   * Asks a computer once per connection which delivery contracts it takes; callers
   * at the same time share the request. Only a 200 or a 404 is kept. Any other
   * answer or failure throws and the next caller asks again: a computer whose
   * delivery store can't be read yet answers 503, which is why this stays a request
   * and not a control feature. Once it has answered 200 its store is loaded and its
   * receivers are registered for as long as it runs, so the answer holds until the
   * connection ends.
   */
  function negotiateAgentDelivery(machine: string): Promise<AgentDeliverySupport> {
    const key = machine.toLowerCase(), connection = connectionOf(machine);
    const known = deliverySupport.get(key);
    if (known?.connection === connection) return known.answer;
    const answer = askDeliverySupport(machine);
    const entry = { connection, answer };
    deliverySupport.set(key, entry);
    // telemetry-exempt: every caller gets this rejection from `answer`; this only stops it being kept.
    void answer.catch(() => { if (deliverySupport.get(key) === entry) deliverySupport.delete(key); });
    return answer;
  }

  const supports = (feature: keyof AgentDeliverySupport) => async (machine: string): Promise<boolean> => (await negotiateAgentDelivery(machine))[feature];

  /** The atomic claim/receipt protocol, version 1. */
  const supportsDurableDelivery = supports('durable');

  /** Negotiate the distinct group-intent contract on this pinned selected machine. */
  const supportsGroupAgentCalls = supports('groupCalls');

  /** Ordinary wakes require the recipient's grant/Ask contract, not just input receipts. */
  const supportsAgentWakeGrants = supports('wakeGrants');

  const supportsHeldAgentMessages = supports('heldMessages');

  function postToMachine(machine: string, urlPath: string, body: Record<string, unknown>, options?: { signal?: AbortSignal; maxResponseBytes?: number }): Promise<{ status: number; body: unknown }> {
    return sendJson(machine, 'POST', urlPath, body, options);
  }

  /** Fixed artifact routes only; the client owns direct/reverse connection cancellation.
   * The caller also supplies the viewing document/link generation fence. Writes are never retried. */
  async function agentArtifactsProxy(machine: string, agentId: string, artifactId: string, current: () => void) {
    const { AgentArtifactAnnexProxy } = await import('./agent-artifact/annex');
    current();
    const prefix = `/api/v1/agents/${encodeURIComponent(agentId)}/agent-artifacts/${encodeURIComponent(artifactId)}/`;
    const proxy = new AgentArtifactAnnexProxy(agentId, artifactId, (route, body) => {
      current();
      if (!route.startsWith(prefix) || !['capabilities', 'manifest', 'chunk', 'data', 'subscribe'].includes(route.slice(prefix.length))) throw new Error('agent-artifact:route');
      return postToMachine(machine, route, body, { maxResponseBytes: 512 * 1024 });
    }, current);
    await proxy.negotiate(); return proxy;
  }

  /** A person's terminal approval, over the host's existing pinned permission endpoint. */
  async function respondPermission(satelliteId: string, agentId: string, requestId: string, decision: 'allow' | 'deny', reviewedDigest?: string): Promise<PermissionResolveOutcome> {
    const res = await postToMachine(satelliteId, `/api/v1/agents/${encodeURIComponent(agentId)}/permission-response`, { requestId, decision, ...(reviewedDigest && { reviewedDigest }) });
    const body = res.body && typeof res.body === 'object' ? res.body : {};
    if (res.status === 200 && 'ok' in body && body.ok === true) return { status: 'resolved' };
    const error = 'error' in body ? body.error : undefined;
    if (error === 'request_not_found') return { status: 'rejected', reason: 'not_found' };
    if (error === 'agent_mismatch') return { status: 'rejected', reason: 'agent_mismatch' };
    throw new Error(error === 'incomplete_representation'
      ? 'This request is only a preview. Review and answer the complete request on its host computer.'
      : `That computer refused the decision${typeof error === 'string' ? ` (${error})` : ''}.`);
  }

  return {
    forgetDeliverySupport,
    requestDirectCallReceipt, requestAgentProjectCatalog, requestAgentActionsCatalog, requestDispatcherRead, requestHeldMessageCheck,
    supportsDurableDelivery, supportsGroupAgentCalls, supportsAgentWakeGrants, supportsHeldAgentMessages, postToMachine, agentArtifactsProxy,
    respondPermission,
  };
}
