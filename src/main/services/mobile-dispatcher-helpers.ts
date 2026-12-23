/**
 * Dispatcher helper approval rows for the phone's agent state read (#5685).
 *
 * A Dispatcher helper isn't a project agent, so the phone has no row to show
 * its pending approvals on. Each running helper gets a row the phone shows as
 * the Dispatcher asking (never the helper's name or id) and, when it is waiting,
 * its oldest queued request as a permission_request event the phone answers
 * through permission-response.
 */
import type { PendingPermissionInfo } from '../../shared/permission-types';
import type { DurableAgentConfig } from '../../shared/types';
import * as fsp from 'fs/promises';
import * as agentConfig from './agent-config';
import { CHAT_CONTRACT_VERSION } from '../../shared/chat/events';
import { agentRegistry } from './agent-registry';
import { boundToolInput } from './annex-chat-bounds';
import { archivedHelperIds } from './disposed-helper-archive';
import { getDispatcherAgentId } from './dispatcher/dispatcher-service';
import { getDispatcherHelpersPath, getDispatcherPath } from './dispatcher/dispatcher-paths';
import { listHelpersEverywhere } from './helper-index';
import { appLog } from './log-service';

/** What the row says when the Dispatcher's own name can't be read. */
export const DISPATCHER_FALLBACK_NAME = 'Dispatcher';
export const LABEL_NAME_MAX = 40;
export const LABEL_DESCRIPTION_MAX = 80;

export const TITLE_MAX = 200;

/** NFKC, format characters (zero-width ones included) dropped, control characters and line separators as spaces, spaces collapsed. */
function normalized(value: string): string {
  return value.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** At most `max` code points, so a clip never splits a surrogate pair. */
function clipped(value: string, max: number): string {
  const points = Array.from(value);
  return points.length > max ? `${points.slice(0, max - 1).join('').trimEnd()}…` : value;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEPARATORS = '[\\s_\\-.]*';
const WORD_START = '(?<![\\p{L}\\p{N}])';
const WORD_END = '(?![\\p{L}\\p{N}])';

/**
 * Normalized `text` with the helper's id and name taken out, case-insensitively:
 * the whole id; the name as a word, its parts joined by any spacing, '_', '-' or
 * '.' (or none, as in "RileyScout"); a multi-part name of four or more letters
 * also inside a longer word, as slugs in paths and branches run on; and each part
 * of three or more letters as a word. Empty brackets and dangling punctuation
 * left behind go too.
 */
function withoutHelper(text: string, helper: { id: string; name?: string }): string {
  let out = normalized(text);
  const patterns: string[] = [];
  const id = normalized(helper.id);
  if (id.length >= 2) patterns.push(escapeRegExp(id));
  const parts = normalized(helper.name ?? '').split(/[\s_\-.]+/).filter(Boolean);
  const joined = parts.map(escapeRegExp).join(SEPARATORS);
  if (parts.length > 1 && parts.join('').length >= 4) patterns.push(joined);
  else if (parts.join('').length >= 2) patterns.push(`${WORD_START}${joined}${WORD_END}`);
  for (const part of parts) if (part.length >= 3) patterns.push(`${WORD_START}${escapeRegExp(part)}${WORD_END}`);
  for (const pattern of patterns) out = out.replace(new RegExp(pattern, 'giu'), ' ');
  let previous: string;
  do {
    previous = out;
    out = out.replace(/\(\s*\)|\[\s*\]|\{\s*\}|"\s*"|'\s*'|`\s*`/g, ' ').replace(/\s+([,;:!?])/g, '$1').replace(/([,;:])(?=[,;:])/g, '');
  } while (out !== previous);
  return out.replace(/\s+/g, ' ').replace(/^[\s,;:!?–—]+|[\s,;:–—]+$/gu, '').trim();
}

/**
 * The row's label: the Dispatcher asking, in its own displayed name, with the
 * request's own title (its message, else its tool) as the description. Never the
 * helper's task text, name or id.
 */
export function dispatcherHelperLabel(dispatcherName: string | null | undefined, request: PendingPermissionInfo | undefined, helper: { id: string; name?: string }): string {
  const name = clipped(normalized(dispatcherName ?? ''), LABEL_NAME_MAX) || DISPATCHER_FALLBACK_NAME;
  if (!request) return `${name} is working`;
  const description = clipped(withoutHelper(request.message || request.toolName, helper), LABEL_DESCRIPTION_MAX);
  return description ? `${name} needs approval: ${description}` : `${name} needs approval`;
}

/** The event title: the request's own, normalized, without the helper's id or name, and bounded. */
export function dispatcherHelperTitle(request: PendingPermissionInfo, helper: { id: string; name?: string }): string {
  return clipped(withoutHelper(request.message || request.toolName, helper) || normalized(request.toolName) || 'Tool', TITLE_MAX);
}

// Every helper id and session id seen since start, so one removed from the store stays known.
const knownIds = new Set<string>();
const knownSessionIds = new Set<string>();

function noteHelper(config: Pick<DurableAgentConfig, 'id' | 'lastSessionId' | 'sessionHistory'>): void {
  knownIds.add(config.id);
  if (config.lastSessionId) knownSessionIds.add(config.lastSessionId);
  for (const session of config.sessionHistory ?? []) if (session.sessionId) knownSessionIds.add(session.sessionId);
}

/**
 * Dispatcher helper ids and session ids from trusted main-side ownership: the
 * controller-helper store and its archive (the only places a helper record can
 * live), the helpers listed in agent state, and every helper seen since start. Never from
 * request input. Throws when the store is there but can't be read completely, so
 * callers refuse; a missing store folder means no helper was ever created.
 */
export async function dispatcherHelperIdentity(liveSessionId?: (agentId: string) => string | null | undefined): Promise<{ ids: ReadonlySet<string>; sessionIds: ReadonlySet<string> }> {
  const store = getDispatcherHelpersPath();
  // Only a complete read: rows dropped from the primary, or a fallback to an older backup, could leave a helper out.
  const { agents, complete } = await agentConfig.peekDurableConfigsComplete(store);
  if (!complete && !await storeMissing(store)) throw new Error('The Dispatcher helper store is unreadable or incomplete.');
  for (const config of agents) noteHelper(config);
  const archived = await archivedHelperIds(store);
  for (const id of archived.ids) knownIds.add(id);
  for (const id of archived.sessionIds) knownSessionIds.add(id);
  for (const id of knownIds) {
    const live = liveSessionId?.(id);
    if (live) knownSessionIds.add(live);
  }
  return { ids: new Set(knownIds), sessionIds: new Set(knownSessionIds) };
}

async function storeMissing(store: string): Promise<boolean> {
  try {
    await fsp.stat(store);
    return false;
  } catch (err) {
    // telemetry-exempt: only a missing folder reads as empty; any other failure stays unreadable.
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

/** Whether `id` is a helper seen since start (store, agent-state listing or a live session). Synchronous; never reads. */
export function isKnownHelperId(id: string): boolean {
  return knownIds.has(id);
}

/** Test reset for the remembered helper set. */
export function _resetDispatcherHelperIdentityForTest(): void {
  knownIds.clear();
  knownSessionIds.clear();
}

/** The Dispatcher's running helpers (id and name, for scrubbing), oldest first. An unreadable index lists none, so the rest of the read still answers. */
export async function runningDispatcherHelpers(): Promise<Array<{ id: string; name?: string }>> {
  const controllerId = getDispatcherAgentId();
  if (!controllerId) return [];
  let entries: Awaited<ReturnType<typeof listHelpersEverywhere>>;
  try {
    entries = await listHelpersEverywhere(getDispatcherPath(), controllerId);
  } catch (err) {
    // telemetry-exempt: the phone re-reads agent state on its next event or reconnect.
    appLog('core:annex', 'warn', 'Dispatcher helper rows unavailable', { meta: { errno: (err as NodeJS.ErrnoException)?.code ?? 'unknown' } });
    return [];
  }
  const helpers = entries.filter((entry) => entry.controllerHelper === true || entry.config.controllerHelper === true);
  for (const entry of helpers) noteHelper(entry.config);
  return helpers
    .filter((entry) => !entry.config.disposedAt && !!agentRegistry.get(entry.config.id))
    .map((entry) => ({ id: entry.config.id, ...(entry.config.name && { name: entry.config.name }) }));
}

/** The oldest queued request as the phone's ordinary permission_request event. */
export function oldestPermissionRequest(agentId: string, pending: readonly PendingPermissionInfo[]): PendingPermissionInfo | undefined {
  return pending.filter((p) => p.agentId === agentId)
    .reduce<PendingPermissionInfo | undefined>((first, p) => (!first || p.createdAt < first.createdAt ? p : first), undefined);
}

/** The oldest queued request as the phone's ordinary permission_request event; its title never names the helper. */
export function oldestPermissionEvent(agentId: string, sessionId: string | null, pending: readonly PendingPermissionInfo[], helperName?: string) {
  const oldest = oldestPermissionRequest(agentId, pending);
  if (!oldest) return undefined;
  const { toolInput, toolInputTruncated } = boundToolInput(oldest.toolInput);
  const title = dispatcherHelperTitle(oldest, { id: agentId, name: helperName });
  return {
    v: CHAT_CONTRACT_VERSION, type: 'permission_request' as const, agentId, sessionId, seq: 0, ts: oldest.createdAt,
    data: {
      requestId: oldest.requestId,
      title,
      toolName: oldest.toolName,
      rawInput: { ...toolInput, ...(toolInputTruncated && { toolInputTruncated }) },
      options: [
        { optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' },
        { optionId: 'deny', kind: 'reject_once' as const, label: 'Deny' },
      ],
      ...(oldest.reason && { reason: oldest.reason }),
    },
  };
}
