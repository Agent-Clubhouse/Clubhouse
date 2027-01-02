/**
 * What agent calls between computers run with: set at startup, emptied when
 * the service stops. Other files read these and never set them.
 */
import { randomUUID } from 'crypto';
import type { AnnexCallContext, AnnexDeliveryFailure, AnnexDeliveryReceipt, AuthenticatedAnnexOrigin } from '../../shared/annex-delivery';
import type { ConnectionDirection } from '../../shared/connection-grants';
import type { AgentCallRefusal, DirectCallReceiptQuery } from './annex-agent-call-body';
import { isNetworkComputer, outgoingEpoch, pairedPeerLifetimes } from './annex-agent-call-peers';
import type { WakeGrantReceiver } from './annex-agent-wake-grants';
import { type AnnexDeliveryStore, createAnnexDeliveryStore, deliveryHash, type DeliveryOutboxItem } from './annex-delivery-store';
import type { GroupCallReceiver } from './annex-group-agent-calls';
import type { HeldMessageRecipient } from './annex-held-recipient';
import type { AuthorizedProjectCatalog, DispatcherReadQuery, DispatcherReadRequest, ProjectCatalogQuery, ProjectCatalogReadContext } from './annex-remote-reads';
import type { McpToolResult } from './clubhouse-mcp/types';
import type { FederationPublicationGuard } from './dispatcher-federation-policy';
import { appLog } from './log-service';
import type { PeerReconnectScheduler } from './peer-reconnect-scheduler';
import { errorText } from '../../shared/error-text';

export interface AgentCallTransport {
  /** Whether this machine has a connection to `machine` it can send on now. */
  connected(machine: string): boolean;
  post(machine: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  /** Dedicated direction replica transport with room for a bounded page response. */
  postDirectionReplica?: AgentCallTransport['post'];
  /** Dedicated GET uses cancellable, non-retained read semantics, never mutation replay. */
  readActionsCatalog?(machine: string, query: ProjectCatalogQuery, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }>;
  readProjectCatalog?(machine: string, query: ProjectCatalogQuery, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }>;
  /** Dedicated GET for a controller's read-only Dispatcher tool on its paired computer, outside mutation replay. */
  readDispatcher?(machine: string, query: DispatcherReadQuery, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<{ status: number; body: unknown }>;
  /** Negotiated on the pinned peer before sending input; an old peer must not execute a retried durable call. */
  supportsDurableDelivery(machine: string): Promise<boolean>;
  /** When this computer last heard from `machine` (epoch ms, #3961), for an honest offline answer. Absent when unknown. */
  lastHeardAt?(machine: string): number | undefined;
  /** The current pinned connection's generation (#4131): a capability answer holds only for the connection that gave it. */
  connectionGeneration?(machine: string): number | undefined;
  /** A distinct pinned receiver contract; absence never falls back to an agent connection. */
  supportsGroupCalls?(machine: string): Promise<boolean>;
  supportsWakeGrants?(machine: string): Promise<boolean>;
  supportsHeldMessages?(machine: string): Promise<boolean>;
  checkHeldMessage?(machine: string, query: DirectCallReceiptQuery): Promise<{ status: number; body: unknown }>;
  /** Existing authenticated state-only receipt GET; never submits input or approval. */
  readDeliveryReceipt?(machine: string, query: DirectCallReceiptQuery): Promise<unknown>;
  /** The name this machine knows `machine` by. */
  machineName(machine: string): string | undefined;
  /** Called each time a connection to a machine opens. */
  onConnected(listener: (machine: string) => void): () => void;
}

/** Runs one of this machine's agent tools for a caller, as a local wire call would. */
export type AgentToolRunResult = McpToolResult & {
  /** retry_later is safe only when the handler knows no input was accepted. */
  annexDelivery?: { state: AnnexDeliveryReceipt['state']; reason?: string };
};
export type AgentToolRunner = (tool: string, targetId: string, callerId: string, args: Record<string, unknown>) => Promise<AgentToolRunResult>;

type DescribeAgent = (agentId: string) => Promise<{ name: string; projectName?: string } | undefined>;
const describeNothing: DescribeAgent = async () => undefined;

/** What the running service was started with; empty while it is stopped. */
export let service: Partial<StartAgentCallsOptions> = {};
export let transport: AgentCallTransport | null = null;
export let runTool: AgentToolRunner | null = null;
export const savedMemberPairings = pairedPeerLifetimes();
export const wakePairings = pairedPeerLifetimes();

export interface DispatcherAgentCallReceiver {
  isTarget(id: string): boolean;
  isAvailable(id: string): boolean;
  duplicate?(origin: { machineId: string; agentId: string }, args: Record<string, unknown>, tool: string): Promise<void>;
  receive(request: { origin: AuthenticatedAnnexOrigin; targetId: string; deliveryId: string; cause: AnnexCallContext; tool: string; args: Record<string, unknown> }): Promise<AgentToolRunResult>;
}
/** Counts starts and stops: what was captured under an earlier one is no longer current. */
export let lifecycle = 0;

/** Pairing and service incarnation that authenticated this publication. */
export function captureControllerPublication(machine: string): FederationPublicationGuard {
  const generation = lifecycle;
  const owner = service.federation;
  const epoch = Object.freeze(outgoingEpoch(machine));
  return { epoch, current: () => generation === lifecycle && owner === service.federation && isNetworkComputer(machine)
    && deliveryHash(epoch) === deliveryHash(outgoingEpoch(machine)) };
}

export const describe = (agentId: string) => (service.describeLocalAgent ?? describeNothing)(agentId).catch((): undefined => undefined);

export let deliveries = createAnnexDeliveryStore();
export type OutboxItem = DeliveryOutboxItem;
/** `notReady`: the receiver hasn't published what this needs yet (#3829); nothing was sent and it waits, until expiry. */
export type DeliveryAuthorization = { allowed: true } | { allowed: false; reason: string; notReady?: true };

export function logFlushError(err: unknown): void {
  appLog('core:annex', 'error', 'Durable agent delivery failed', { meta: { error: errorText(err) } });
}

/** This run of the app's in-memory input queue: input it accepted is lost once this changes. */
export let runtimeQueueSession = randomUUID();

export interface StartAgentCallsOptions {
  reconnect?: PeerReconnectScheduler;
  groupReceiver?: GroupCallReceiver;
  wakeReceiver?: WakeGrantReceiver;
  /** Separate read callback; receives only the authenticated RemoteCaller context. */
  actionsReader?: (assertAuthorized: () => void, context?: ProjectCatalogReadContext) => Promise<AuthorizedProjectCatalog>;
  /** The receiving Dispatcher's own read-only tool for an authenticated controller. Refusals carry no private data. */
  dispatcherReader?: (request: DispatcherReadRequest, assertAuthorized: () => void) => Promise<AuthorizedProjectCatalog | AgentCallRefusal>;
  /** Unledgered host catalog read under the foreign principal's recipient grants. */
  projectReader?: (machine: string, agentId: string, assertAuthorized: () => void, context?: ProjectCatalogReadContext) => Promise<AuthorizedProjectCatalog>;
  /** Read-only setup host, separate from runtime input and its persisted delivery receipts. */
  configReader?: {
    isDispatcher(machine: string, agentId: string): boolean;
    read(machine: string, agentId: string, targetId: string, tool?: 'read_agent_config' | 'list_settings' | 'read_settings', args?: Record<string, unknown>): Promise<McpToolResult>;
  };
  transport: AgentCallTransport;
  heldRecipient?: HeldMessageRecipient;
  runTool: AgentToolRunner;
  describeLocalAgent: DescribeAgent;
  /** Outgoing display name only; never used to establish a local connection endpoint. */
  nameOfLocalSender?: (agentId: string) => string | undefined;
  /** Every direction in the store (tests pass their own). */
  listDirections?: () => ConnectionDirection[];
  /** Recheck the sender's live grants and connection before every queued attempt. */
  authorizeQueuedCall?: (item: OutboxItem) => Promise<DeliveryAuthorization>;
  /** Idempotent by callId: queue a sender notice and record action history. */
  onDeliveryFailure?: (notice: AnnexDeliveryFailure) => Promise<boolean | void>;
  /** Tests may reopen the same persisted store to simulate another process. */
  deliveryStore?: AnnexDeliveryStore;
  /** Fixed controller capability; never selected by agent arguments or editable tool names. */
  remoteDispatcher?: DispatcherAgentCallReceiver;
  federation?: {
    local(): unknown; learn(machine: string, raw: unknown, guard: FederationPublicationGuard): Promise<void>;
  };
}

/** A start or a stop: everything captured before it is retired. Returns the new count. */
export function nextLifecycle(): number {
  return ++lifecycle;
}

/** What the service runs with from now on; nothing once it has stopped. */
export function runWith(options: Partial<StartAgentCallsOptions>): void {
  service = { ...options };
  transport = options.transport ?? null;
  runTool = options.runTool ?? null;
}

export function useDeliveryStore(store: AnnexDeliveryStore): void {
  deliveries = store;
}

/** Input an earlier session accepted into its volatile queue counts as lost from now on. */
export function renewRuntimeQueueSession(): void {
  runtimeQueueSession = randomUUID();
}
