import type { GrantChangeMode } from './agent-grant-changes';
import { GRANT_ACTION_LABELS, type GrantAction, type GrantTarget } from './agent-grants';

/** Host-derived provenance for an exact foreign call; not part of a remote pending reply. */
export interface RemoteGrantCallerContext {
  readonly address: string;
  readonly toolName: string;
  readonly argsDigest: string;
}

/**
 * A request for the user's approval of a Clubhouse permission (#2970, part of
 * #2921). Two kinds:
 *
 * - `call`: an agent made a call one of its permissions is set to Ask first
 *   for. Allow lets that one call through: the agent is told, and calls again
 *   with the same arguments. It doesn't change the agent's permissions.
 * - `grant`: an agent asked for a permission for itself (`request_grant`).
 *   Allow adds it to the agent's permissions, where the user can see and
 *   remove it.
 *
 * Requests live in memory, expire after 24 hours, and are gone when the app quits.
 */
export interface GrantRequest {
  requestId: string;
  kind: 'call' | 'grant';
  agentId: string;
  agentName: string;
  projectPath: string;
  /** The permissions it needs. A call can need more than one. */
  actions: GrantAction[];
  /** Where, in the user's terms ("your helpers", "the app"). */
  where: string;
  /** `grant`: the target the permission would be on. */
  target?: GrantTarget;
  /** `call`: the tool it called. */
  toolName?: string;
  /** Main-owned metadata, omitted by device/event projections and never accepted from wire claims. */
  readonly callerContext?: RemoteGrantCallerContext;
  /** Main-owned: the call came from an agent on another computer. `agentId` is then the local recipient, and `agentName` the caller's address. Omitted by device projections. */
  readonly remoteCaller?: { readonly machine: string };
  /** `call`: the call's arguments, in full: Allow covers exactly these. The plain-words line, then the arguments. */
  details?: string;
  /** `call`: the plain-words line a tool gives for the call (#3068), also at the top of `details`. */
  detail?: string;
  /** `call`: the arguments alone, as JSON, also in `details`. */
  argumentsText?: string;
  /** The agent's reason, in its words. */
  reason?: string;
  /** Update requests need an explicit restart choice, never a generic Allow. */
  update?: import('./app-update').AppUpdateApproval;
  /** Main-generated exact review, never supplied by a model as approval. */
  importReview?: import('./project-import').ImportPlan;
  agentReview?: import('./project-import').ImportedAgentReview;
  /** Exact batch review generated on the originating computer. */
  deleteReview?: import('./delete-agents').DeleteAgentsReview;
  /** A person on another computer asks to create a group project here (#3547): the exact create, made on this computer. */
  remoteCreateReview?: RemoteCreateReview;
  /** A paired person's project operation, owned by the app; no agent made this call. */
  remoteProjectManagement?: true;
  /** Held Browser call, with its complete expression and exact page context. */
  browserEvaluateReview?: BrowserEvaluateReview;
  /** Main-owned: another computer offers this computer one file (#5167). Accept saves it; Decline refuses it. */
  fileOfferReview?: FileOfferReview;
  /** Main-owned: exact permission change review for `request_grant` (#5889). */
  grantChangeReview?: GrantChangeReview;
  createdAt: string;
  expiresAt: string;
}

export type GrantChangeDirection = 'raise' | 'lower' | 'pin';

export const GRANT_MODE_LABELS: Readonly<Record<GrantChangeMode, string>> = {
  off: 'Off',
  ask: 'Ask first',
  allow: 'Allow',
};

/** Exact review of a self-permission change request (#5889), built by main. */
export interface GrantChangeReview {
  action: GrantAction;
  actionLabel: string;
  target: GrantTarget;
  targetLabel: string;
  beforeMode: GrantChangeMode;
  afterMode: GrantChangeMode;
  direction: GrantChangeDirection;
  /** Set when lowering to Off while a wider row still asks first. */
  widerAskLabel?: string;
  /** True when remote or federated turn provenance was active, requiring human approval. */
  triggeredByRemote?: true;
}

/** Desktop network members may see that a host-only request waits, but none of its contents. */
export interface DesktopPendingGrantRequest {
  hostLabel: string;
  requestId: string;
  kind: GrantRequest['kind'];
  createdAt: string;
}

/** The tool name a remote create's approval is recorded under (#3547). Not an MCP tool: no agent can call it. */
export const REMOTE_CREATE_TOOL = 'remote_create_group_project';

export interface BrowserEvaluateReview {
  agentId: string;
  widgetId: string;
  webContentsId: number;
  url: string;
  /** CDP's unique context identity cannot be reused after navigation/process swap. */
  uniqueContextId: string;
  expression: string;
}

/** The tool name an incoming file offer is recorded under (#5167). Not an MCP tool: no agent can call it. */
export const FILE_OFFER_TOOL = 'file_offer.receive';

/** An incoming file offer waiting in Needs you (#5167). Built by this computer from its own verified offer record. */
export interface FileOfferReview {
  /** The offer's id in File offers. */
  offerId: string;
  /** The sending computer's fingerprint and its name here. */
  machine: string;
  machineName: string;
  /** Who sent it on that computer, and what it was. */
  sender: { actor: 'human' | 'agent' | 'dispatcher'; name: string };
  /** The sender's metadata; this computer verifies the bytes before saving. */
  file: { name: string; size: number; reportedType: string };
  /** When the offer itself expires (ISO), which can be before the request would. */
  offerExpiresAt: string;
}

/** How an answered file offer ended (#5167). */
export interface FileOfferOutcome {
  offerId: string;
  /** The Needs you request that was answered; absent when the answer came from File offers. */
  requestId?: string;
  state: 'received' | 'declined' | 'failed';
  /** Where the answer came from: this computer, or a device that controls it. */
  answeredOn: 'this_computer' | 'device';
  machine: string;
  machineName: string;
  fileName: string;
  /** `received`: the name it was saved under, which can differ when a file of that name already existed. */
  savedAs?: string;
  /** `received` from a device: saved in the receiving computer's Downloads folder. */
  folder?: 'downloads' | 'chosen';
  /** `failed`: a bounded reason code, never a path or native error. */
  reason?: import('./handoff-artifacts').ArtifactFailureCode;
  /** ISO time it ended. */
  at: string;
}

/** Bytes in the words Needs you uses. */
export function formatFileOfferSize(size: number): string {
  if (size < 1024) return `${size} ${size === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

export const BROWSER_EVALUATE_APPROVAL_TTL_MS = 60_000;
export const BROWSER_EVALUATE_WARNING = 'This code runs in the page context and can access cookies, localStorage, and make network requests. Only allow if you trust this agent and the complete expression.';

/** What Allow would create, resolved by this computer, never by the asking one. */
export interface RemoteCreateReview {
  /** The asking computer's fingerprint and its name here. */
  machine: string;
  machineName: string;
  name: string;
  /** "The whole app", or this computer's project the group covers. */
  scopeLabel: string;
  /** How starting members are chosen, in words. */
  membershipLabel: string;
  /** Addresses kept out, relative to this computer. */
  excluded: string[];
}

export const GRANT_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PENDING_GRANT_REQUESTS_PER_AGENT = 3;
/** Remote create approvals (#3547) waiting on this computer at once, counted apart from the agent's own. */
export const MAX_PENDING_REMOTE_CREATES = 6;
/** Longest reason kept, in characters. */
export const GRANT_REQUEST_REASON_MAX = 500;
/**
 * Longest arguments a call request shows, in characters. Allow covers the
 * whole call, so the user sees all of it; a longer call isn't asked about.
 */
export const GRANT_REQUEST_DETAILS_MAX = 20_000;

export type GrantRequestAnswer = { ok: true } | { ok: false; error: string; reason?: 'request_not_found' };

/** The labels of the permissions a request needs. */
export function grantRequestActionLabels(request: Pick<GrantRequest, 'actions'>): string[] {
  return request.actions.map((a) => GRANT_ACTION_LABELS[a] ?? a);
}

/** The request's line in Needs you, on the desktop and on a phone (#3205). */
export function describeGrantRequest(request: Pick<GrantRequest, 'kind' | 'actions' | 'toolName' | 'where' | 'update' | 'deleteReview' | 'remoteCreateReview' | 'remoteProjectManagement' | 'browserEvaluateReview' | 'grantChangeReview'> & { fileOfferReview?: FileOfferReview }): string {
  if (request.fileOfferReview) {
    const { machineName, sender, file } = request.fileOfferReview;
    const who = sender.actor === 'human' ? machineName : `${sender.actor === 'dispatcher' ? 'The Dispatcher' : `Agent ${sender.name}`} on ${machineName}`;
    return `${who} offers the file "${file.name}" (${formatFileOfferSize(file.size)}).`;
  }
  if (request.browserEvaluateReview) return `Wants to evaluate JavaScript in browser widget "${request.browserEvaluateReview.widgetId}".`;
  if (request.update) return `Update Clubhouse to ${request.update.version}`;
  if (request.remoteCreateReview) return `${request.remoteCreateReview.machineName} asks to create the group project "${request.remoteCreateReview.name}" on this computer.`;
  if (request.remoteProjectManagement) return 'Review project changes requested from a paired device.';
  if (request.deleteReview) {
    const count = request.deleteReview.items.filter((item) => item.status === 'ready').length;
    return `Review deleting ${count} ${count === 1 ? 'agent' : 'agents'} together.`;
  }
  if (request.grantChangeReview) {
    const r = request.grantChangeReview;
    return `Asks to change ${r.actionLabel} on ${r.targetLabel}: ${GRANT_MODE_LABELS[r.beforeMode]} → ${GRANT_MODE_LABELS[r.afterMode]}.`;
  }
  const needs = grantRequestActionLabels(request).join(', ');
  return request.kind === 'call'
    ? `Wants to run ${request.toolName ?? 'a tool'}, which needs: ${needs} on ${request.where}.`
    : `Asks for ${needs} on ${request.where}.`;
}

/** What Allow does, shown under the request. */
export function grantRequestAllowEffect(request: Pick<GrantRequest, 'kind' | 'update' | 'remoteCreateReview' | 'remoteProjectManagement' | 'browserEvaluateReview' | 'grantChangeReview'> & { fileOfferReview?: FileOfferReview }): string {
  if (request.fileOfferReview) return 'Accept receives the file, checks it, and saves it on this computer: in a folder you choose here, or in Downloads when you accept from another device. Decline refuses it.';
  if (request.browserEvaluateReview) return 'Allow runs this waiting expression once on the reviewed page. This request expires after one minute; permissions stay as they are.';
  if (request.remoteCreateReview) return 'Allow creates this group project once, hosted on this computer. Decline creates nothing.';
  if (request.remoteProjectManagement) return 'Allow permits these reviewed project changes once when the requesting device retries. Permissions stay as they are.';
  if (request.update) return 'Restart now interrupts the listed working agents, then stops any that do not become idle. Stopped agents will not resume. Restart when idle waits up to 30 minutes and never interrupts agents. Agent sessions resume, not interrupted turns.';
  if (request.grantChangeReview) {
    const r = request.grantChangeReview;
    const remoteNote = r.triggeredByRemote ? ' Requested during a remote or federated turn.' : '';
    const widerNote = r.widerAskLabel ? ` ${r.widerAskLabel} still asks first for this action.` : '';
    return `Allow changes this permission from ${GRANT_MODE_LABELS[r.beforeMode]} to ${GRANT_MODE_LABELS[r.afterMode]}, where you can review or undo it later.${remoteNote}${widerNote}`;
  }
  return request.kind === 'call'
    ? 'Allow runs this one call when it tries again. Its permissions stay as they are.'
    : 'Allow adds this to its Clubhouse permissions, where you can remove it later.';
}
