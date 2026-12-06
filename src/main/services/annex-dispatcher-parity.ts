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
import { LEAD_OUTBOX_HELD_SHOWN, type DispatcherLeadState, type LeadOutboxState } from '../../shared/dispatcher-lead';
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
  type RemoteDispatcherQueueLeadResponse,
  type RemoteDispatcherSetupState,
  type RemoteDispatcherSetupStateResponse,
  type RemoteDispatcherTeachingResponse,
  type RemoteDispatcherTryPersonalityResponse,
} from '../../shared/remote-dispatcher-parity';
import { REDACTED, redactSecretValues } from '../telemetry/diag-redaction';

export interface DispatcherParityReply {
  status: number;
  body: unknown;
}

export interface AnnexDispatcherParityHostDeps {
  listConnectableAgents: () => Promise<ConnectableAgent[]>;
  readAgentCardView: (agentId: string) => Promise<AgentCardView | null>;
  saveAgentCardEdit: (agentId: string, fields: Partial<AgentCardFields>) => Promise<AgentCardView>;
  readDispatcherTeaching: () => Promise<DispatcherTeaching>;
  checkDispatcherBehavior: (provider: string, level: DispatcherBehavior) => Promise<DispatcherBehaviorAuto>;
  setDispatcherSetupStatus: (status: Exclude<DispatcherSetupStatus, 'pending'>) => Promise<DispatcherState>;
  completeDispatcherSetup: (input: DispatcherSetupInput, options?: { assertCurrent?: () => void }) => Promise<DispatcherState>;
  tryDispatcherPersonality: (req: TryItOutRequest) => Promise<TryItOutResult>;
  getLeadState: () => DispatcherLeadState | Promise<DispatcherLeadState>;
  leadOutboxState: (machine: string | null) => LeadOutboxState | Promise<LeadOutboxState>;
  localNewsState: () => { count: number; needsUser: boolean } | Promise<{ count: number; needsUser: boolean }>;
  chooseLead: (machine: string | null) => Promise<unknown>;
  takeBackFromLead: () => Promise<void>;
  followLeadAgain: () => Promise<void>;
  queueForLead: (machine: string, text: string) => Promise<{ id: string }>;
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
    getLeadState: async () => (await import('./dispatcher-federation-lead')).getLeadState(),
    leadOutboxState: async (machine) => (await import('./dispatcher-lead-outbox')).leadOutboxState(machine),
    localNewsState: async () => (await import('./dispatcher-follower-news')).localNewsState(),
    chooseLead: async (machine) => (await import('./dispatcher-federation-lead')).chooseLead(machine),
    takeBackFromLead: async () => (await import('./dispatcher-federation-lead')).takeBackFromLead(),
    followLeadAgain: async () => (await import('./dispatcher-federation-lead')).followLeadAgain(),
    queueForLead: async (machine, text) => (await import('./dispatcher-lead-outbox')).queueForLead(machine, text),
  };
}

class SetupAuthorizationRevokedError extends Error {
  constructor() {
    super('authorization_revoked');
  }
}

const refuse = (status: number, error: string, extra?: Record<string, unknown>): DispatcherParityReply => ({
  status,
  body: { error, ...extra },
});
const revoked = (): DispatcherParityReply => refuse(403, 'authorization_revoked');
const committedRevoked = (): DispatcherParityReply => (
  refuse(409, 'dispatcher_parity_committed_connection_changed', { committed: true })
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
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

export function sanitizeLeadStateForRemote(state: DispatcherLeadState): { lead: DispatcherLeadState; truncated: boolean } {
  let truncated = false;
  let boundedHeld = state.outbox.held;
  if (boundedHeld !== undefined) {
    const redacted = boundedHeld.map((item) => ({
      id: item.id,
      machine: item.machine,
      text: redactSecretValues(item.text),
      queuedAt: item.queuedAt,
    }));
    const bounded = boundListForRemote(redacted, LEAD_OUTBOX_HELD_SHOWN, DISPATCHER_PARITY_LIMITS.maxLeadHeldBytes);
    boundedHeld = bounded.items;
    truncated = bounded.truncated;
  }
  const outbox: LeadOutboxState = {
    waiting: state.outbox.waiting,
    oldestAt: state.outbox.oldestAt,
    expired: state.outbox.expired,
    failed: state.outbox.failed === null ? null : redactSecretValues(state.outbox.failed),
    ...(boundedHeld !== undefined && { held: boundedHeld }),
  };
  return { lead: { ...state, outbox }, truncated };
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

const ALLOWED_SETUP_COMPLETE_KEYS = new Set(['name', 'color', 'image', 'provider', 'behavior', 'personality']);
const ALLOWED_TRY_KEYS = new Set(['name', 'provider', 'behavior', 'personality']);

function hasOnlyKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(raw).every((k) => allowed.has(k));
}

const ALLOWED_CARD_KEYS = new Set(['purpose', 'contactWhen', 'owns']);

function parseCardEditBody(raw: unknown): { fields: Partial<AgentCardFields>; containsRedacted: boolean } | null {
  if (!isPlainRecord(raw)) return null;
  let containsRedacted = false;
  for (const [key, val] of Object.entries(raw)) {
    if (!ALLOWED_CARD_KEYS.has(key) || typeof val !== 'string') return null;
    if (val.includes(REDACTED)) containsRedacted = true;
  }
  return { fields: cleanCardEdit(raw), containsRedacted };
}

export function createAnnexDispatcherParityHost(deps: AnnexDispatcherParityHostDeps = getDefaultDeps()) {
  const activeTryPeers = new Set<string>();

  async function listConnectableAgentsForRemote(authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    const raw = await deps.listConnectableAgents();
    if (!authorized()) return revoked();
    const sanitized = raw.map(sanitizeConnectableAgentForRemote);
    const { items, truncated } = boundListForRemote(sanitized);
    const body: RemoteConnectableAgentsResponse = {
      agents: items,
      ...(truncated && { truncated: true }),
    };
    return { status: 200, body };
  }

  async function readAgentCardForRemote(agentId: string, authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isSafeRemoteDispatcherId(agentId)) return refuse(400, 'invalid_id');
    const raw = await deps.readAgentCardView(agentId);
    if (!authorized()) return revoked();
    const body: RemoteAgentCardResponse = {
      agentId,
      view: sanitizeAgentCardViewForRemote(raw),
    };
    return { status: 200, body };
  }

  async function saveAgentCardForRemote(
    agentId: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isSafeRemoteDispatcherId(agentId)) return refuse(400, 'invalid_id');
    const parsed = parseCardEditBody(rawBody);
    if (!parsed) return refuse(400, 'invalid_body');
    if (parsed.containsRedacted) {
      return refuse(400, 'card_contains_redacted_placeholder');
    }
    const { fields } = parsed;
    if (!authorized()) return revoked();
    let saved: AgentCardView;
    try {
      saved = await deps.saveAgentCardEdit(agentId, fields);
    } catch (err) {
      if (!authorized()) return revoked();
      const message = err instanceof Error ? err.message : '';
      const { AGENT_CARDS_UNAVAILABLE } = await import('./dispatcher/dispatcher-agent-card-source');
      if (message === AGENT_CARDS_UNAVAILABLE) return refuse(409, 'agent_cards_unavailable');
      if (message) return refuse(409, 'save_agent_card_refused', { message: redactSecretValues(message) });
      throw err;
    }
    if (!authorized()) return committedRevoked();
    const body: RemoteAgentCardResponse = {
      agentId,
      view: sanitizeAgentCardViewForRemote(saved),
    };
    return { status: 200, body };
  }

  async function readTeachingForRemote(authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    const raw = await deps.readDispatcherTeaching();
    if (!authorized()) return revoked();
    const sanitized = sanitizeDispatcherTeachingForRemote(raw);
    const { items, truncated } = boundListForRemote(sanitized.agents);
    const body: RemoteDispatcherTeachingResponse = {
      teaching: { agents: items },
      ...(truncated && { truncated: true }),
    };
    return { status: 200, body };
  }

  async function checkBehaviorForRemote(
    provider: unknown,
    level: unknown,
    authorized: () => boolean,
  ): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isSafeRemoteDispatcherId(provider) || !isDispatcherBehavior(level)) return refuse(400, 'invalid_query');
    const auto = await deps.checkDispatcherBehavior(provider, level);
    if (!authorized()) return revoked();
    const body: RemoteDispatcherCheckBehaviorResponse = { provider, level, auto };
    return { status: 200, body };
  }

  async function setSetupStatusForRemote(
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || Object.keys(rawBody).length !== 1 || !('status' in rawBody)) {
      return refuse(400, 'invalid_body');
    }
    const status = rawBody.status;
    if (status !== 'later' && status !== 'done') return refuse(400, 'invalid_setup_status');
    if (!authorized()) return revoked();
    const next = await deps.setDispatcherSetupStatus(status);
    if (!authorized()) return committedRevoked();
    const body: RemoteDispatcherSetupStateResponse = { state: sanitizeDispatcherStateForRemote(next) };
    return { status: 200, body };
  }

  async function completeSetupForRemote(
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyKeys(rawBody, ALLOWED_SETUP_COMPLETE_KEYS)) {
      return refuse(400, 'invalid_body');
    }
    let cleaned: DispatcherSetupInput;
    try {
      cleaned = cleanSetupInput(rawBody);
    } catch (err) {
      return refuse(400, 'invalid_setup_input', {
        message: err instanceof Error ? err.message : 'Invalid setup input.',
      });
    }
    if (!isSafeRemoteDispatcherId(cleaned.provider)) return refuse(400, 'invalid_setup_input');
    if (!authorized()) return revoked();
    let writesStarted = false;
    const assertCurrent = () => {
      if (!authorized()) throw new SetupAuthorizationRevokedError();
      writesStarted = true;
    };
    let next: DispatcherState;
    try {
      next = await deps.completeDispatcherSetup(cleaned, { assertCurrent });
    } catch (err) {
      if (err instanceof SetupAuthorizationRevokedError) return revoked();
      if (!authorized()) return writesStarted ? committedRevoked() : revoked();
      const message = err instanceof Error ? err.message : '';
      if (message) return refuse(409, 'setup_complete_refused', { message: redactSecretValues(message) });
      throw err;
    }
    if (!authorized()) return committedRevoked();
    const body: RemoteDispatcherSetupStateResponse = { state: sanitizeDispatcherStateForRemote(next) };
    return { status: 200, body };
  }

  /**
   * Runs one sample personality prompt per controller peer at a time, answering
   * 429 `try_in_progress` while one is active (matching the local button being
   * disabled during a run). Once started, a run continues to completion on the
   * host even if the controller disconnects, and releases its per-peer slot when
   * finished; output is withheld with 403 if authorization dropped.
   */
  async function tryPersonalityForRemote(
    rawBody: unknown,
    peerKey: string,
    authorized: () => boolean,
  ): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyKeys(rawBody, ALLOWED_TRY_KEYS)) {
      return refuse(400, 'invalid_body');
    }
    let cleaned: TryItOutRequest;
    try {
      cleaned = cleanTryItOutRequest(rawBody);
    } catch (err) {
      return refuse(400, 'invalid_try_request', {
        message: err instanceof Error ? err.message : 'Invalid try-personality request.',
      });
    }
    if (!isSafeRemoteDispatcherId(cleaned.provider)) return refuse(400, 'invalid_try_request');
    if (!authorized()) return revoked();
    if (activeTryPeers.has(peerKey)) return refuse(429, 'try_in_progress');
    activeTryPeers.add(peerKey);
    let raw: TryItOutResult;
    try {
      raw = await deps.tryDispatcherPersonality(cleaned);
    } finally {
      activeTryPeers.delete(peerKey);
    }
    if (!authorized()) return revoked();
    const body: RemoteDispatcherTryPersonalityResponse = { result: sanitizeTryItOutResultForRemote(raw) };
    return { status: 200, body };
  }

  async function readLeadView(): Promise<RemoteDispatcherLeadResponse> {
    const state = await deps.getLeadState();
    const outbox = await deps.leadOutboxState(state.lead?.machine ?? null);
    const localNews = await deps.localNewsState();
    const { lead, truncated } = sanitizeLeadStateForRemote({ ...state, outbox, localNews });
    return { lead, ...(truncated && { truncated: true }) };
  }

  async function readLeadForRemote(authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    const body = await readLeadView();
    if (!authorized()) return revoked();
    return { status: 200, body };
  }

  async function setLeadForRemote(rawBody: unknown, authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || Object.keys(rawBody).length !== 1 || !('machine' in rawBody)) {
      return refuse(400, 'invalid_body');
    }
    const rawMachine = rawBody.machine;
    let machine: string | null;
    if (rawMachine === null) {
      machine = null;
    } else if (isSafeRemoteDispatcherMachineId(rawMachine)) {
      machine = rawMachine;
    } else {
      return refuse(400, 'invalid_machine');
    }
    if (!authorized()) return revoked();
    try {
      await deps.chooseLead(machine);
    } catch (err) {
      if (!authorized()) return revoked();
      const message = err instanceof Error ? err.message : '';
      if (message) return refuse(409, 'lead_choice_refused', { message: redactSecretValues(message) });
      throw err;
    }
    if (!authorized()) return committedRevoked();
    const body = await readLeadView();
    if (!authorized()) return committedRevoked();
    return { status: 200, body };
  }

  async function takeBackFromLeadForRemote(rawBody: unknown, authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0) return refuse(400, 'invalid_body');
    if (!authorized()) return revoked();
    try {
      await deps.takeBackFromLead();
    } catch (err) {
      if (!authorized()) return revoked();
      const message = err instanceof Error ? err.message : '';
      if (message) return refuse(409, 'not_following_lead', { message: redactSecretValues(message) });
      throw err;
    }
    if (!authorized()) return committedRevoked();
    const body = await readLeadView();
    if (!authorized()) return committedRevoked();
    return { status: 200, body };
  }

  async function followLeadAgainForRemote(rawBody: unknown, authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0) return refuse(400, 'invalid_body');
    if (!authorized()) return revoked();
    await deps.followLeadAgain();
    if (!authorized()) return committedRevoked();
    const body = await readLeadView();
    if (!authorized()) return committedRevoked();
    return { status: 200, body };
  }

  async function queueForLeadForRemote(rawBody: unknown, authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || Object.keys(rawBody).length !== 1 || typeof rawBody.text !== 'string') {
      return refuse(400, 'invalid_body');
    }
    const text = rawBody.text;
    if (text.length > 64_000) return refuse(400, 'invalid_body');
    const state = await deps.getLeadState();
    if (!authorized()) return revoked();
    const lead = state.lead;
    if (!lead || !state.following) {
      return refuse(409, 'not_following_lead', { message: 'This computer isn\u2019t following another computer\u2019s Dispatcher.' });
    }
    if (!authorized()) return revoked();
    let queued: { id: string };
    try {
      queued = await deps.queueForLead(lead.machine, text);
    } catch (err) {
      if (!authorized()) return revoked();
      const message = err instanceof Error ? err.message : '';
      if (message) return refuse(409, 'lead_outbox_refused', { message: redactSecretValues(message) });
      throw err;
    }
    if (!authorized()) return committedRevoked();
    const body: RemoteDispatcherQueueLeadResponse = { id: queued.id };
    return { status: 200, body };
  }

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
