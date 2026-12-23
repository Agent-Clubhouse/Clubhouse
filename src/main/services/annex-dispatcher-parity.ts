/**
 * Host side of remote Dispatcher parity routes (#4663):
 * - GET   /api/v1/dispatcher/connectable-agents
 * - GET   /api/v1/dispatcher/agent-cards/:agentId
 * - PATCH /api/v1/dispatcher/agent-cards/:agentId
 * - GET   /api/v1/dispatcher/teaching
 * - GET   /api/v1/dispatcher/setup/check-behavior
 * - POST  /api/v1/dispatcher/setup/status
 * - POST  /api/v1/dispatcher/setup/complete
 * - POST  /api/v1/dispatcher/setup/try-personality
 * - GET   /api/v1/dispatcher/lead
 * - POST  /api/v1/dispatcher/lead
 * - POST  /api/v1/dispatcher/lead/take-back
 * - POST  /api/v1/dispatcher/lead/follow-again
 * - POST  /api/v1/dispatcher/lead/outbox
 *
 * Delegates to the same host services as src/main/ipc/dispatcher-handlers.ts
 * with lazy dynamic imports, strict input validation, secret redaction, and
 * authorization re-checks before and after every await.
 */
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import { isDispatcherBehavior, type DispatcherBehavior, type DispatcherBehaviorAuto } from '../../shared/dispatcher-behavior';
import { peerLeadState } from '../../shared/dispatcher-lead';
import type { ConnectableAgent } from '../../shared/dispatcher-settings-page';
import {
  cleanSetupInput,
  cleanTryItOutRequest,
  type DispatcherSetupInput,
  type DispatcherSetupStatus,
  type TryItOutRequest,
  type TryItOutResult,
} from '../../shared/dispatcher-setup';
import type { DispatcherTeaching } from '../../shared/dispatcher-teaching';
import type { DispatcherState } from '../../shared/dispatcher-types';
import {
  DISPATCHER_PARITY_LIMITS,
  isSafeRemoteDispatcherId,
  isSafeRemoteDispatcherMachineId,
  type RemoteAgentCardResponse,
  type RemoteConnectableAgent,
  type RemoteConnectableAgentsResponse,
  type RemoteDispatcherCheckBehaviorResponse,
  type RemoteDispatcherLeadResponse,
  type RemoteDispatcherSetupState,
  type RemoteDispatcherSetupStateResponse,
  type RemoteDispatcherTeachingResponse,
  type RemoteDispatcherTryPersonalityResponse,
} from '../../shared/remote-dispatcher-parity';
import { REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import { answerWith, refuse, whileAuthorized } from './annex-parity-access';
import { bodyFields, invalidBody, invalidId } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export type DispatcherParityReply = ParityReply;

export interface AnnexDispatcherParityHostDeps {
  listConnectableAgents: () => Promise<ConnectableAgent[]>;
  readAgentCardView: (agentId: string) => Promise<AgentCardView | null>;
  saveAgentCardEdit: (agentId: string, fields: Partial<AgentCardFields>) => Promise<AgentCardView>;
  readDispatcherTeaching: () => Promise<DispatcherTeaching>;
  checkDispatcherBehavior: (provider: string, level: DispatcherBehavior) => Promise<DispatcherBehaviorAuto>;
  setDispatcherSetupStatus: (status: Exclude<DispatcherSetupStatus, 'pending'>) => Promise<DispatcherState>;
  completeDispatcherSetup: (input: DispatcherSetupInput, options?: { assertCurrent?: () => void }) => Promise<DispatcherState>;
  tryDispatcherPersonality: (req: TryItOutRequest) => Promise<TryItOutResult>;
}

function getDefaultDeps(): AnnexDispatcherParityHostDeps {
  return {
    listConnectableAgents: async () => (await import('./dispatcher/dispatcher-connected-agents')).listConnectableAgents(),
    readAgentCardView: async (agentId) => (await import('./dispatcher/dispatcher-agent-card-source')).readAgentCardView(agentId),
    saveAgentCardEdit: async (agentId, fields) => (await import('./dispatcher/dispatcher-agent-card-source')).saveAgentCardEdit(agentId, fields),
    readDispatcherTeaching: async () => (await import('./dispatcher/dispatcher-teaching')).readDispatcherTeaching(),
    checkDispatcherBehavior: async (provider, level) => (await import('./dispatcher/dispatcher-setup')).checkDispatcherBehavior(provider, level),
    setDispatcherSetupStatus: async (status) => (await import('./dispatcher/dispatcher-service')).setDispatcherSetupStatus(status),
    completeDispatcherSetup: async (input, options) => (
      options === undefined
        ? (await import('./dispatcher/dispatcher-service')).completeDispatcherSetup(input)
        : (await import('./dispatcher/dispatcher-service')).completeDispatcherSetup(input, options)
    ),
    tryDispatcherPersonality: async (req) => (await import('./dispatcher/dispatcher-setup')).tryDispatcherPersonality(req),
  };
}

const LEAD_RETIRED = 'Lead is no longer available. Each computer runs its own Dispatcher.';
const NOT_FOLLOWING = 'This computer isn\u2019t following another computer\u2019s Dispatcher.';

/** Access ended, but the change is made. */
const committedRevoked = (): ParityReply => (
  { status: 409, body: { error: 'dispatcher_parity_committed_connection_changed', committed: true } }
);
const onceMade = (made: boolean): ParityReply | undefined => (made ? committedRevoked() : undefined);

/** A refusal in the service's own words. A failure without any is thrown on. */
const refusedSaying = (error: string) => (err: unknown): ParityReply | undefined =>
  (err instanceof Error && err.message ? refuse(409, error, redactSecretValues(err.message)) : undefined);

async function cardRefused(err: unknown): Promise<ParityReply | undefined> {
  const { AGENT_CARDS_UNAVAILABLE } = await import('./dispatcher/dispatcher-agent-card-source');
  if (err instanceof Error && err.message === AGENT_CARDS_UNAVAILABLE) return refuse(409, 'agent_cards_unavailable');
  return refusedSaying('save_agent_card_refused')(err);
}

export function sanitizeConnectableAgentForRemote(agent: ConnectableAgent): RemoteConnectableAgent {
  return {
    projectId: agent.projectId,
    projectName: agent.projectName,
    agentId: agent.agentId,
    name: agent.name,
    ...(agent.color !== undefined && { color: agent.color }),
    ...(agent.emoji !== undefined && { emoji: agent.emoji }),
    connected: agent.connected,
    ...(agent.purpose !== undefined && { purpose: redactSecretValues(agent.purpose) }),
  };
}

export function sanitizeAgentCardViewForRemote(view: AgentCardView | null): AgentCardView | null {
  if (!view) return null;
  let card: Partial<AgentCardFields> | null = null;
  if (view.card) {
    card = {};
    if (view.card.purpose !== undefined) card.purpose = redactSecretValues(view.card.purpose);
    if (view.card.contactWhen !== undefined) card.contactWhen = redactSecretValues(view.card.contactWhen);
    if (view.card.owns !== undefined) card.owns = redactSecretValues(view.card.owns);
  }
  return {
    state: view.state,
    card,
    ...(view.waitingToAsk !== undefined && { waitingToAsk: view.waitingToAsk }),
  };
}

export function sanitizeDispatcherTeachingForRemote(teaching: DispatcherTeaching): DispatcherTeaching {
  return {
    agents: teaching.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      running: agent.running,
      ...(agent.purpose !== undefined && { purpose: redactSecretValues(agent.purpose) }),
    })),
  };
}

export function sanitizeDispatcherStateForRemote(state: DispatcherState): RemoteDispatcherSetupState {
  return {
    enabled: state.enabled,
    savedOn: state.savedOn,
    offReason: state.offReason,
    classic: state.classic,
    agentId: state.agentId,
    chatAgentId: state.chatAgentId,
    behavior: state.behavior,
    models: state.models,
    personality: {
      preset: state.personality.preset,
      text: redactSecretValues(state.personality.text),
    },
    setup: state.setup,
    ...(state.providerPending !== undefined && { providerPending: state.providerPending }),
    identity: state.config
      ? {
          name: state.config.name,
          color: state.config.color,
          emoji: state.config.emoji ?? null,
          hasImageIcon: !!state.config.icon,
        }
      : null,
  };
}

export function sanitizeTryItOutResultForRemote(result: TryItOutResult): TryItOutResult {
  if (result.ok === true) return { ok: true, text: redactSecretValues(result.text) };
  return { ok: false, error: redactSecretValues(result.error) };
}

/** Bounds a sanitized list by item count and UTF-8 JSON byte budget so responses never exceed the client limit. */
export function boundListForRemote<T>(
  items: T[],
  maxItems: number = DISPATCHER_PARITY_LIMITS.maxListItems,
  maxBytes: number = DISPATCHER_PARITY_LIMITS.maxListPayloadBytes,
): { items: T[]; truncated: boolean } {
  const out: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (out.length >= maxItems) return { items: out, truncated: true };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (out.length > 0 ? 1 : 0);
    if (bytes + itemBytes > maxBytes) return { items: out, truncated: true };
    out.push(item);
    bytes += itemBytes;
  }
  return { items: out, truncated: false };
}

function cardEditFrom(raw: unknown): Partial<AgentCardFields> {
  const fields = bodyFields(raw, ['purpose', 'contactWhen', 'owns']);
  const values = Object.values(fields);
  if (!values.every((value) => typeof value === 'string')) return invalidBody();
  if (values.some((value) => (value as string).includes(REDACTED))) return answerWith(refuse(400, 'card_contains_redacted_placeholder'));
  return cleanCardEdit(fields);
}

/** The one field a body has, or `invalid_body`. */
function onlyField(raw: unknown, name: string): unknown {
  const fields = bodyFields(raw, [name]);
  return name in fields ? fields[name] : invalidBody();
}

/** What `clean` makes of a body, with a provider this computer could have. Otherwise `error`, saying why. */
function cleanedFrom<T extends { provider: string }>(raw: unknown, allowed: readonly string[], clean: (fields: Record<string, unknown>) => T, error: string, otherwise: string): T {
  const fields = bodyFields(raw, allowed);
  let cleaned: T;
  try { cleaned = clean(fields); } catch (err) {
    // telemetry-exempt: input the caller can correct, answered with why.
    return answerWith(refuse(400, error, err instanceof Error ? err.message : otherwise));
  }
  return isSafeRemoteDispatcherId(cleaned.provider) ? cleaned : answerWith(refuse(400, error));
}

const agentIdFrom = (agentId: string): string => (isSafeRemoteDispatcherId(agentId) ? agentId : invalidId());

const ok = (body: unknown): ParityReply => ({ status: 200, body });

export function createAnnexDispatcherParityHost(deps: AnnexDispatcherParityHostDeps = getDefaultDeps()) {
  const activeTryPeers = new Set<string>();

  const listConnectableAgentsForRemote = (authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    const agents = (await step(() => deps.listConnectableAgents())).map(sanitizeConnectableAgentForRemote);
    const { items, truncated } = boundListForRemote(agents);
    return ok({ agents: items, ...(truncated && { truncated: true }) } satisfies RemoteConnectableAgentsResponse);
  });

  const readAgentCardForRemote = (agentIdRaw: string, authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    const agentId = agentIdFrom(agentIdRaw);
    const view = await step(() => deps.readAgentCardView(agentId));
    return ok({ agentId, view: sanitizeAgentCardViewForRemote(view) } satisfies RemoteAgentCardResponse);
  });

  const saveAgentCardForRemote = (agentIdRaw: string, rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    const agentId = agentIdFrom(agentIdRaw);
    const fields = cardEditFrom(rawBody);
    const view = await step(() => deps.saveAgentCardEdit(agentId, fields), cardRefused, onceMade);
    return ok({ agentId, view: sanitizeAgentCardViewForRemote(view) } satisfies RemoteAgentCardResponse);
  });

  const readTeachingForRemote = (authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    const { agents } = sanitizeDispatcherTeachingForRemote(await step(() => deps.readDispatcherTeaching()));
    const { items, truncated } = boundListForRemote(agents);
    return ok({ teaching: { agents: items }, ...(truncated && { truncated: true }) } satisfies RemoteDispatcherTeachingResponse);
  });

  const checkBehaviorForRemote = (provider: unknown, level: unknown, authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    if (!isSafeRemoteDispatcherId(provider) || !isDispatcherBehavior(level)) return refuse(400, 'invalid_query');
    const auto = await step(() => deps.checkDispatcherBehavior(provider, level));
    return ok({ provider, level, auto } satisfies RemoteDispatcherCheckBehaviorResponse);
  });

  const setupState = (state: DispatcherState): ParityReply => ok({ state: sanitizeDispatcherStateForRemote(state) } satisfies RemoteDispatcherSetupStateResponse);

  const setSetupStatusForRemote = (rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    const status = onlyField(rawBody, 'status');
    if (status !== 'later' && status !== 'done') return refuse(400, 'invalid_setup_status');
    return setupState(await step(() => deps.setDispatcherSetupStatus(status), undefined, onceMade));
  });

  const completeSetupForRemote = (rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async ({ step, check }) => {
    const input = cleanedFrom(rawBody, ['name', 'color', 'image', 'provider', 'behavior', 'personality'], cleanSetupInput, 'invalid_setup_input', 'Invalid setup input.');
    let writesStarted = false;
    const assertCurrent = () => { check(); writesStarted = true; };
    return setupState(await step(
      () => deps.completeDispatcherSetup(input, { assertCurrent }),
      refusedSaying('setup_complete_refused'),
      (succeeded) => onceMade(succeeded || writesStarted),
    ));
  });

  /**
   * Runs one sample personality prompt per controller peer at a time, answering
   * 429 `try_in_progress` while one is active (matching the local button being
   * disabled during a run). Once started, a run continues to completion on the
   * host even if the controller disconnects, and releases its per-peer slot when
   * finished; output is withheld with 403 if authorization dropped.
   */
  const tryPersonalityForRemote = (rawBody: unknown, peerKey: string, authorized: () => boolean) => whileAuthorized(authorized, async ({ step }) => {
    const request = cleanedFrom(rawBody, ['name', 'provider', 'behavior', 'personality'], cleanTryItOutRequest, 'invalid_try_request', 'Invalid try-personality request.');
    if (activeTryPeers.has(peerKey)) return refuse(429, 'try_in_progress');
    const result = await step(async () => {
      activeTryPeers.add(peerKey);
      try { return await deps.tryDispatcherPersonality(request); } finally { activeTryPeers.delete(peerKey); }
    });
    return ok({ result: sanitizeTryItOutResultForRemote(result) } satisfies RemoteDispatcherTryPersonalityResponse);
  });

  /*
   * Lead is retired (#5646). The routes stay for older controllers and phones:
   * each answers as an older build answered for a computer with no lead that
   * can't choose one. Nothing here reads or writes Lead state.
   */
  const lead = (): ParityReply => ok({ lead: peerLeadState() } satisfies RemoteDispatcherLeadResponse);
  const notFollowing = (): ParityReply => refuse(409, 'not_following_lead', NOT_FOLLOWING);

  const readLeadForRemote = (authorized: () => boolean) => whileAuthorized(authorized, async () => lead());

  const setLeadForRemote = (rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async () => {
    const machine = onlyField(rawBody, 'machine');
    if (machine !== null && !isSafeRemoteDispatcherMachineId(machine)) return refuse(400, 'invalid_machine');
    // No lead is already so; choosing one is refused, as for a computer that can't choose.
    return machine === null ? lead() : refuse(409, 'lead_choice_refused', LEAD_RETIRED);
  });

  const takeBackFromLeadForRemote = (rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async () => {
    bodyFields(rawBody, []);
    return notFollowing();
  });

  const followLeadAgainForRemote = (rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async () => {
    bodyFields(rawBody, []);
    return lead();
  });

  const queueForLeadForRemote = (rawBody: unknown, authorized: () => boolean) => whileAuthorized(authorized, async () => {
    const text = onlyField(rawBody, 'text');
    return typeof text === 'string' && text.length <= 64_000 ? notFollowing() : invalidBody();
  });

  return {
    listConnectableAgentsForRemote,
    readAgentCardForRemote,
    saveAgentCardForRemote,
    readTeachingForRemote,
    checkBehaviorForRemote,
    setSetupStatusForRemote,
    completeSetupForRemote,
    tryPersonalityForRemote,
    readLeadForRemote,
    setLeadForRemote,
    takeBackFromLeadForRemote,
    followLeadAgainForRemote,
    queueForLeadForRemote,
  };
}

export function createDefaultAnnexDispatcherParityHost() {
  return createAnnexDispatcherParityHost(getDefaultDeps());
}
