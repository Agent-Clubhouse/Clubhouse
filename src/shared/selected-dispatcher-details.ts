import { isRecord, onlyKeys } from './records';
import { isRemoteAgentDetails, REMOTE_DETAILS_MAX_BYTES, type RemoteAgentDetails } from './remote-agent-details';
import { isRemoteDetailsQuery, type RemoteConnectionDetailsQuery } from './remote-details-query';
import { REMOTE_ACTION_PAGE_SOURCE, isRemoteActionRelationshipPage } from './remote-action-page';
import { isRemoteInventoryQuery } from './remote-inventory-page';

/** Explicit same-host role binding from the desktop-only role Details GET. */
export interface SelectedDispatcherDetails {
  version: 1;
  role: 'dispatcher';
  agentId: string;
  details: RemoteAgentDetails;
}

/** The role wrapper around its own agent's details, when `accepts` takes them, within the details size limit. */
function isRoleResponse(value: unknown, accepts: (details: RemoteAgentDetails) => boolean): value is SelectedDispatcherDetails {
  if (!isRecord(value) || !onlyKeys(value, ['version', 'role', 'agentId', 'details'])
    || value.version !== 1 || value.role !== 'dispatcher' || typeof value.agentId !== 'string' || !value.agentId || value.agentId.length > 2048
    || !isRemoteAgentDetails(value.details, value.agentId) || !accepts(value.details)) return false;
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength <= REMOTE_DETAILS_MAX_BYTES; }
  catch { return false; /* telemetry-exempt: malformed remote envelopes are unavailable, never partially admitted. */ }
}

/** Only a whole matching role response, never an inventory/source page or private receipt. */
export function isSelectedDispatcherDetails(value: unknown): value is SelectedDispatcherDetails {
  return isRoleResponse(value, (details) => details.connectionPageOnly !== true && details.helperPageOnly !== true
    && !('inventoryPageOnly' in details && details.inventoryPageOnly === true));
}

/** A Connections source page of the host-selected role. No other card, page kind or caller identity. */
export type SelectedDispatcherConnectionsQuery = RemoteConnectionDetailsQuery & { card: 'connections' };
export function isSelectedDispatcherConnectionsQuery(value: unknown): value is SelectedDispatcherConnectionsQuery {
  return isRemoteDetailsQuery(value) && value.card === 'connections';
}

/** The role wrapper around exactly the requested Connections page, bound to its role agent. */
export function isSelectedDispatcherConnectionPage(value: unknown, query: SelectedDispatcherConnectionsQuery): value is SelectedDispatcherDetails {
  return isRecord(value) && isSelectedDispatcherConnectionsQuery(query) && isRoleResponse(value, (details) => {
    if (details.connectionPageOnly !== true || details.helperPageOnly === true
      || ('inventoryPageOnly' in details && details.inventoryPageOnly === true)) return false;
    const page = details.cards.find((card) => card.id === 'connections')?.connectionPage;
    return !!page && page.source === query.source && page.offset === (query.offset ?? 0) && page.projectOffset === (query.projectOffset ?? 0);
  });
}

/** A relationship page of the host-selected role's Actions, under the shared inventory query rules. */
export interface SelectedDispatcherActionsQuery { card: 'actions'; source: typeof REMOTE_ACTION_PAGE_SOURCE; offset?: number; selection?: string }
export function isSelectedDispatcherActionsQuery(value: unknown): value is SelectedDispatcherActionsQuery {
  return isRemoteInventoryQuery(value) && value.card === 'actions' && value.source === REMOTE_ACTION_PAGE_SOURCE;
}
/** Every role page query: a Connections source page or an Actions relationship page. */
export type SelectedDispatcherPageQuery = SelectedDispatcherConnectionsQuery | SelectedDispatcherActionsQuery;
export function isSelectedDispatcherPageQuery(value: unknown): value is SelectedDispatcherPageQuery {
  return isSelectedDispatcherConnectionsQuery(value) || isSelectedDispatcherActionsQuery(value);
}

/** The role wrapper around exactly the requested Actions page, bound to its role agent. */
export function isSelectedDispatcherActionsPage(value: unknown, query: SelectedDispatcherActionsQuery): value is SelectedDispatcherDetails {
  return isRecord(value) && isSelectedDispatcherActionsQuery(query) && isRoleResponse(value, (details) => {
    if (details.connectionPageOnly === true || details.helperPageOnly === true
      || !('inventoryPageOnly' in details) || details.inventoryPageOnly !== true || details.inventoryPages !== 1) return false;
    const page = details.inventoryPage;
    return isRemoteActionRelationshipPage(page) && page.source === query.source && page.offset === (query.offset ?? 0)
      && !(page.state === 'recorded' && query.selection !== undefined && page.selection !== query.selection);
  });
}

/** Dispatches a role page response to the validator for its query kind. */
export function isSelectedDispatcherPage(value: unknown, query: SelectedDispatcherPageQuery): value is SelectedDispatcherDetails {
  return query.card === 'actions' ? isSelectedDispatcherActionsPage(value, query) : isSelectedDispatcherConnectionPage(value, query);
}
