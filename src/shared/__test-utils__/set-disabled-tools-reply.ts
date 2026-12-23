/**
 * How desktops from before #6337 read what `POST /api/v1/connections/disabled-tools`
 * answers. No window here makes that request any more, but this app still
 * answers it, so the tests read its answers the way those desktops do.
 */
import { shownReason } from '../group-project-network';
import { isRecord } from '../records';
import {
  isValidToolNameList, SET_TOOLS_ENABLE_UNAVAILABLE, SET_TOOLS_REFUSED, SET_TOOLS_UNCONFIRMED, SET_TOOLS_UNKNOWN_MESSAGE,
} from '../remote-connections-parity';

/** What `POST /api/v1/connections/disabled-tools` answers. Only a member of a group project copy gets more than `ok`. */
export interface RemoteSetDisabledToolsReply {
  ok: true;
  /** What is off for the member now. */
  disabledTools?: string[];
  /** Accepted, not done: the group project's computer hasn't answered. A tool asked on stays off until it does. */
  waitingForHost?: true;
  /** A change to this member was sent with no answer to go by, so its outcome is unknown. */
  unconfirmed?: true;
  /** As the change list has it: this request's change while it waits, else the unknown or latest waiting one. */
  operationId?: string;
}

/** Codes that say the request was turned away before anything was done. */
const SET_TOOLS_NOTHING_DONE: ReadonlySet<string> = new Set([
  SET_TOOLS_ENABLE_UNAVAILABLE, 'authorization_revoked', 'plugin_binding_forbidden',
  'invalid_body', 'invalid_agent_id', 'invalid_target_id', 'invalid_disabled_tools', 'invalid_options',
]);

/**
 * A switch change that didn't answer `ok`. `unchanged`: nothing was done.
 * `refused`: not saved, though tools it turned off may be kept off. `unknown`:
 * it may or may not have been applied; don't send it again on that account.
 */
export class SetDisabledToolsError extends Error {
  constructor(
    message: string,
    readonly outcome: 'unchanged' | 'refused' | 'unknown',
    readonly details: { code?: string; disabledTools?: string[]; keptOff?: string[]; operationId?: string } = {},
  ) {
    super(message);
    this.name = 'SetDisabledToolsError';
  }
}

/** Read that route's answer by its code and body; the HTTP status alone decides nothing. */
export function readSetDisabledToolsReply(status: number, text: string): RemoteSetDisabledToolsReply {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) body = parsed;
  } catch {
    // telemetry-exempt: no usable body, so the outcome is unknown, thrown below
  }
  const tools = (value: unknown): value is string[] => isValidToolNameList(value);
  const operationId = typeof body.operationId === 'string' && body.operationId.length <= 200 ? body.operationId : undefined;
  if (status === 200 && body.ok === true && (body.disabledTools === undefined || tools(body.disabledTools))) {
    return {
      ok: true,
      ...(tools(body.disabledTools) && { disabledTools: body.disabledTools }),
      ...(body.waitingForHost === true && { waitingForHost: true }),
      ...(body.unconfirmed === true && { unconfirmed: true }),
      ...(operationId && { operationId }),
    };
  }
  const code = typeof body.error === 'string' && body.error.length <= 100 ? body.error : undefined;
  // 401 and 403 turn the caller away before anything is done.
  const turnedAway = status === 401 || status === 403;
  const outcome = code === SET_TOOLS_REFUSED ? 'refused' : turnedAway || (code && SET_TOOLS_NOTHING_DONE.has(code)) ? 'unchanged' : 'unknown';
  // Only a code this route is known to answer has text worth showing; anything else gets this app's.
  const known = code === SET_TOOLS_REFUSED || code === SET_TOOLS_UNCONFIRMED || code === SET_TOOLS_ENABLE_UNAVAILABLE;
  const message = known && typeof body.message === 'string' && body.message ? shownReason(body.message)
    : turnedAway ? `The other computer didn’t allow this change (HTTP ${status}).`
      : outcome === 'unknown' ? SET_TOOLS_UNKNOWN_MESSAGE : 'The other computer refused updating connection tools.';
  throw new SetDisabledToolsError(message, outcome, {
    ...(code && { code }),
    ...(tools(body.disabledTools) && { disabledTools: body.disabledTools }),
    ...(tools(body.keptOff) && { keptOff: body.keptOff }),
    ...(operationId && { operationId }),
  });
}
