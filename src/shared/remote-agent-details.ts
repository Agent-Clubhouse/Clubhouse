import { isChatDetailsEvidence } from './chat/details-evidence';
import { isRemoteActionRow } from './agent-action-groups';
import { isAnyAgentsSettings } from './remote-agent-settings';
import { isRemoteConnectionPage, REMOTE_CONNECTION_PAGE_SOURCES } from './remote-details-query';
import { isRemoteHelperPage } from './remote-helper-page';
import { isRemoteInventoryPage, REMOTE_INVENTORY_SOURCES } from './remote-inventory-page';
import { isPositive } from './remote-page';
import { onlyKeys } from './records';
import { allDifferent, closedRecord, either, isBoolean, isString, listOf, nullable, oneOf, openRecord, optional, text, whole, type Checked } from './shapes';

/** Display evidence for one selected agent, never configuration objects or authority. */
export const REMOTE_DETAILS_MAX_BYTES = 256 * 1024;
export const REMOTE_DETAILS_MAX_ROWS = 100;
export const REMOTE_DETAILS_CARD_IDS = ['settings', 'dispatcher', 'orchestrate', 'connections', 'actions', 'skills-mcp', 'session', 'canvases', 'changes'] as const;
export type RemoteDetailsCardId = typeof REMOTE_DETAILS_CARD_IDS[number];
export const REMOTE_OUTGOING_WIRE_KINDS = ['agent', 'browser', 'terminal', 'group-project', 'plugin'] as const;
const wires = { source: oneOf('selected-outgoing-binding-records') };
const isWires = either(
  closedRecord({
    ...wires, state: oneOf('recorded'), rows: listOf(closedRecord({ name: nullable(text(240, 1)), kind: oneOf(...REMOTE_OUTGOING_WIRE_KINDS) }), 50),
    total: whole(0, 4096), omitted: whole(0),
  }),
  closedRecord({ ...wires, state: oneOf('unavailable'), reason: oneOf('unreadable', 'invalid', 'limit', 'changed') }),
);
/** Selected host-memory binding records; never a handshake, reachability or effective grant. */
export type RemoteOutgoingWires = Checked<typeof isWires>;
export const isRemoteOutgoingWires = (value: unknown): value is RemoteOutgoingWires =>
  isWires(value) && (value.state === 'unavailable' || value.omitted === value.total - value.rows.length);
const display = text(2048);
const isRow = openRecord({
  label: display, value: display,
  /** Safe selected-action display fields only, never definitions, steps or grants. */
  action: optional(isRemoteActionRow),
  /** A verified membership of this selected agent, for host-aware navigation only. */
  canvas: optional(openRecord({ scope: oneOf('app', 'project'), canvasId: text(2048, 1), viewId: text(2048, 1) })),
});
export type RemoteDetailsRow = Checked<typeof isRow>;
const isCard = openRecord({
  id: oneOf(...REMOTE_DETAILS_CARD_IDS), title: display, state: oneOf('ok', 'error', 'unsupported', 'not-applicable'), summary: display,
  rows: listOf(isRow, REMOTE_DETAILS_MAX_ROWS), notes: listOf(display, 20),
  /** Rows outside the bounded result are counted, never silently hidden. */
  omitted: whole(0),
  observedAt: isPositive,
  /** Explicitly omitted from a selected-source response, never a verified empty card. */
  requested: optional(oneOf(false)),
  /** Optional bounded selected-source page. Older hosts omit it. */
  connectionPage: optional(isRemoteConnectionPage),
});
export type RemoteDetailsCard = Checked<typeof isCard>;
const isDetails = openRecord({
  version: oneOf(1),
  inventoryPages: optional(oneOf(1)), inventorySources: optional(listOf(oneOf(...REMOTE_INVENTORY_SOURCES), 16)),
  inventoryPageOnly: optional(oneOf(true)), inventoryPage: optional(isRemoteInventoryPage),
  helperPages: optional(oneOf(1)), helperPageOnly: optional(oneOf(true)), helperPage: optional(isRemoteHelperPage),
  /** Additive selected-source continuation support, independent of older Details hosts. */
  connectionPages: optional(oneOf(1)),
  /** Explicit selected-source-only envelope support; absent on older paged hosts. */
  connectionPageEnvelope: optional(oneOf(1)),
  /** Other card bodies are not included, rather than empty/unsupported. */
  connectionPageOnly: optional(oneOf(true)),
  /** Additive supported origin list; absent on the first paged-host version. */
  connectionPageSources: optional(listOf(oneOf(...REMOTE_CONNECTION_PAGE_SOURCES), 16)),
  agentId: isString, readOnly: oneOf(true), readAt: isPositive, providerId: text(2048, 1),
  /** Current registered/reported CLI label, separately from next-start settings. */
  providerLabel: optional(text(2048, 1)),
  running: isBoolean, status: oneOf('running', 'sleeping', 'waking', 'creating', 'spawning', 'error'), spawnedAt: nullable(isPositive),
  sessionId: nullable(display), nativeSessionId: nullable(display), settings: nullable(isAnyAgentsSettings), cards: listOf(isCard),
  /** Optional on older hosts; one exact live runtime's passive provider facts. */
  providerEvidence: optional(isChatDetailsEvidence),
  providerEvidenceState: optional(oneOf('current', 'unavailable', 'unsupported')),
  /** Absent on older hosts, unsupported selected roles, or source-page-only responses. */
  outgoingWires: optional(isRemoteOutgoingWires),
});
export type RemoteAgentDetails = Checked<typeof isDetails>;

const INVENTORY_PAGE_FIELDS = ['version', 'agentId', 'readOnly', 'readAt', 'providerId', 'providerLabel', 'running', 'status', 'spawnedAt', 'sessionId', 'nativeSessionId', 'settings', 'cards', 'inventoryPages', 'inventorySources', 'inventoryPageOnly', 'inventoryPage'];

/** The one card an answer with a single page is about. */
function pagedCard({ connectionPageOnly, helperPageOnly, inventoryPage }: RemoteAgentDetails): RemoteDetailsCardId | undefined {
  if (connectionPageOnly) return 'connections';
  if (helperPageOnly) return 'orchestrate';
  if (!inventoryPage) return undefined;
  if (inventoryPage.source === 'selected-canvas-memberships' || inventoryPage.source === 'selected-canvas-board') return 'canvases';
  return inventoryPage.source === 'selected-action-relationships' ? 'actions' : 'skills-mcp';
}
function pagesFit(v: RemoteAgentDetails): boolean {
  const { inventoryPage: page, inventorySources, connectionPageSources } = v;
  if ((inventorySources || page) && !v.inventoryPages || v.helperPage && !v.helperPages || (v.connectionPageEnvelope || connectionPageSources) && !v.connectionPages) return false;
  if (inventorySources && !allDifferent(inventorySources, (source) => source) || connectionPageSources && !allDifferent(connectionPageSources, (source) => source)) return false;
  if (!!page !== !!v.inventoryPageOnly || v.helperPageOnly && !v.helperPage || v.connectionPageOnly && (!v.connectionPageEnvelope || v.helperPage)) return false;
  if ((v.inventoryPageOnly || v.helperPageOnly || v.connectionPageOnly) && (v.settings !== null || v.providerEvidence || v.outgoingWires)) return false;
  if (!page) return true;
  // The board source is never advertised: its page is bound to the advertised membership source instead.
  const advertised = page.source === 'selected-canvas-board' ? 'selected-canvas-memberships' : page.source;
  return onlyKeys(v, INVENTORY_PAGE_FIELDS) && !!inventorySources?.includes(advertised)
    && (page.source !== 'selected-canvas-memberships' && page.source !== 'selected-canvas-board' || page.agentId === v.agentId);
}
function cardsFit(v: RemoteAgentDetails): boolean {
  const { cards } = v, paged = pagedCard(v);
  return cards.length === REMOTE_DETAILS_CARD_IDS.length && allDifferent(cards, (card) => card.id)
    && (!v.connectionPageOnly || cards.some((card) => card.connectionPage))
    && cards.every((card) => {
      const left = paged !== undefined && card.id !== paged;
      return (card.requested === false) === left && (!left && !v.inventoryPage || !card.rows.length && !card.notes.length && (v.connectionPageOnly || card.omitted === 0))
        && (!card.connectionPage || card.id === 'connections' && !left)
        && card.rows.every((row) => (!row.action || card.id === 'actions') && (!row.canvas || card.id === 'canvases'));
    });
}
function evidenceFits({ providerEvidence: evidence, providerEvidenceState: state, ...v }: RemoteAgentDetails): boolean {
  if (!evidence) return state !== 'current';
  return (state === undefined || state === 'current') && v.running && evidence.agentId === v.agentId && evidence.providerId === v.providerId
    && evidence.sessionId === v.sessionId && evidence.nativeSessionId === v.nativeSessionId;
}
export function isRemoteAgentDetails(value: unknown, agentId: string): value is RemoteAgentDetails {
  return isDetails(value) && value.agentId === agentId && (value.settings === null || value.settings.agentId === agentId)
    && pagesFit(value) && cardsFit(value) && evidenceFits(value);
}
