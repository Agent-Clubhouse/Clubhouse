import type { AnnexDeliveryEpoch } from '../../shared/annex-delivery';
import type { AgentAddress, ConnectionDirection } from '../../shared/connection-grants';

export const FEDERATION_SOURCE_ID = 'dispatcher-federation';
export const FEDERATION_TOOLS = new Set(['add_project', 'preview_close_project', 'close_project', 'get_status', 'check_connectivity', 'send_message', 'send_file', 'hand_off_request']);
/** Read-only tools a controller may run on another computer's Dispatcher (#4011). That Dispatcher runs them
 * itself, under its own grants and Ask, over a dedicated read route. Never on the agent-call ledger. */
export const FEDERATION_READ_TOOLS: ReadonlySet<string> = new Set(['list_agents', 'list_handoffs', 'list_pending_approvals', 'list_projects', 'inspect_helper', 'read_provider_usage']);
/** Management tools a controller may run on another computer's Dispatcher (#4011). That Dispatcher runs each as
 * itself, through its ordinary registry, under its own grants, Ask first and human review. Immediate, never queued. */
export const FEDERATION_MANAGEMENT_TOOLS: ReadonlySet<string> = new Set(['set_agent_context_window', 'create_managed_agent', 'set_agent_setup', 'restart_agent', 'delete_agent', 'update_agent', 'update_project', 'sleep_remote_agent', 'preview_remote_agent_provider', 'change_remote_agent_provider']);
/** Every tool the receiving Dispatcher runs as itself rather than for the remote caller. */
export const FEDERATION_DISPATCHER_RUN_TOOLS: ReadonlySet<string> = new Set(['add_project', 'preview_close_project', 'close_project', ...FEDERATION_MANAGEMENT_TOOLS]);
/** Callable over a controller connection: the original fixed set plus management. */
export function federationCallable(tool: string): boolean { return FEDERATION_TOOLS.has(tool) || FEDERATION_MANAGEMENT_TOOLS.has(tool); }
/** The two arguments a management tool takes for another computer. Never reach a local handler. */
export const REMOTE_MANAGEMENT_PROPERTIES = {
  machine: { type: 'string', description: 'Optional paired computer name or fingerprint from list_other_dispatchers. Its Dispatcher runs this call under its own permissions and approval.' },
  idempotency_key: { type: 'string', description: 'With machine: a stable key (up to 200 characters). Repeating it returns the first outcome, never a second effect. After an approval, call again with a new key.' },
} as const;
export const FEDERATION_DISABLED_TOOLS = ['read_output', 'clear_agent', 'compact_agent', 'wake_agent'];
export const FEDERATION_READ_ONLY = 'This controller connection follows Annex Network membership. Its tools cannot be changed.';

export type FederationLookup = (from: AgentAddress, to: AgentAddress) => ConnectionDirection | undefined;
export interface FederationStatus { state: 'paused' | 'unavailable'; reason: string }
export type FederationStatusLookup = (from: AgentAddress, to: AgentAddress) => FederationStatus | undefined;

/** Captured before authenticated I/O. Checked again at the metadata commit. */
export interface FederationPublicationGuard {
  epoch: AnnexDeliveryEpoch;
  current(): boolean;
}

/** Installed by the request service; kept below transport to avoid an import cycle. */
export interface FederationRequestRouter {
  offer(callerId: string, targetId: string, args: Record<string, unknown>): Promise<import('./clubhouse-mcp/types').McpToolResult>;
  before(callerId: string, machine: string, targetId: string, cause: import('../../shared/annex-delivery').AnnexCallContext | undefined, args: Record<string, unknown>, tool: string): Promise<void>;
  cause(callerId: string, args?: Record<string, unknown>): import('../../shared/annex-delivery').AnnexCallContext | undefined;
}

/** Agreement visibility does not grant the local controller Handoff participant rights. */
export type FederationHandoffObserver = (record: import('../../shared/handoffs').Handoff) => Promise<void>;

export interface FederationHooks {
  lookup: FederationLookup;
  messageLookup: FederationLookup;
  status: FederationStatusLookup;
  requestRouter: FederationRequestRouter;
  handoffObserver: FederationHandoffObserver;
}

interface HookSlot<T> {
  token: symbol;
  value: T;
}

let lookupSlot: HookSlot<FederationLookup> | undefined;
let messageLookupSlot: HookSlot<FederationLookup> | undefined;
let statusSlot: HookSlot<FederationStatusLookup> | undefined;
let requestRouterSlot: HookSlot<FederationRequestRouter> | undefined;
let handoffObserverSlot: HookSlot<FederationHandoffObserver> | undefined;

/**
 * Installs federation hooks and returns one stop() that clears every hook
 * installed by this call without clobbering hooks replaced by a newer call.
 * Calling any read function before startFederation (or after stop()) returns
 * its documented "off" answer (undefined / no-op).
 */
export function startFederation(hooks: Partial<FederationHooks>): () => void {
  const token = Symbol('federation');
  if (hooks.lookup !== undefined) lookupSlot = { token, value: hooks.lookup };
  if (hooks.messageLookup !== undefined) messageLookupSlot = { token, value: hooks.messageLookup };
  if (hooks.status !== undefined) statusSlot = { token, value: hooks.status };
  if (hooks.requestRouter !== undefined) requestRouterSlot = { token, value: hooks.requestRouter };
  if (hooks.handoffObserver !== undefined) handoffObserverSlot = { token, value: hooks.handoffObserver };
  return () => {
    if (lookupSlot?.token === token) lookupSlot = undefined;
    if (messageLookupSlot?.token === token) messageLookupSlot = undefined;
    if (statusSlot?.token === token) statusSlot = undefined;
    if (requestRouterSlot?.token === token) requestRouterSlot = undefined;
    if (handoffObserverSlot?.token === token) handoffObserverSlot = undefined;
  };
}

export function federationDirection(from: AgentAddress, to: AgentAddress): ConnectionDirection | undefined {
  return lookupSlot?.value(from, to);
}
/** News from a member's authorized agent uses that member's controller link. */
export function federationMessageDirection(from: AgentAddress, to: AgentAddress): ConnectionDirection | undefined {
  return messageLookupSlot?.value(from, to);
}
export function assertEditableConnection(from: AgentAddress, to: AgentAddress): void {
  if (federationDirection(from, to)) throw new Error(FEDERATION_READ_ONLY);
}
export function federationStatus(from: AgentAddress, to: AgentAddress): FederationStatus | undefined {
  return statusSlot?.value(from, to);
}
export function federationRequestRouter(): FederationRequestRouter | undefined {
  return requestRouterSlot?.value;
}
export async function publishFederationHandoff(record: import('../../shared/handoffs').Handoff): Promise<void> {
  await handoffObserverSlot?.value(record);
}
