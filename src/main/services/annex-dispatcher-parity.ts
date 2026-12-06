/**
 * Host side of remote Dispatcher parity routes (#4663):
 * - GET /api/v1/dispatcher/connectable-agents
 * - GET /api/v1/dispatcher/agent-cards/:agentId
 * - PATCH /api/v1/dispatcher/agent-cards/:agentId
 * - GET /api/v1/dispatcher/teaching
 * - GET /api/v1/dispatcher/setup/check-behavior
 * - POST /api/v1/dispatcher/setup/status
 * - POST /api/v1/dispatcher/setup/complete
 * - POST /api/v1/dispatcher/setup/try-personality
 *
 * Delegates to the same host services as src/main/ipc/dispatcher-handlers.ts
 * with lazy service wrappers, strict input validation, secret redaction, and
 * authorization re-checks before and after every await.
 */
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import { isDispatcherBehavior, type DispatcherBehavior, type DispatcherBehaviorAuto } from '../../shared/dispatcher-behavior';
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
  isSafeRemoteDispatcherId,
  type RemoteAgentCardResponse,
  type RemoteConnectableAgent,
  type RemoteConnectableAgentsResponse,
  type RemoteDispatcherCheckBehaviorResponse,
  type RemoteDispatcherSetupState,
  type RemoteDispatcherSetupStateResponse,
  type RemoteDispatcherTeachingResponse,
  type RemoteDispatcherTryPersonalityResponse,
} from '../../shared/remote-dispatcher-parity';
import { redactSecretValues } from '../telemetry/diag-redaction';
import {
  AGENT_CARDS_UNAVAILABLE,
  readAgentCardView,
  saveAgentCardEdit,
} from './dispatcher/dispatcher-agent-card-source';
import { listConnectableAgents } from './dispatcher/dispatcher-connected-agents';
import * as dispatcherService from './dispatcher/dispatcher-service';
import { checkDispatcherBehavior, tryDispatcherPersonality } from './dispatcher/dispatcher-setup';
import { readDispatcherTeaching } from './dispatcher/dispatcher-teaching';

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
  completeDispatcherSetup: (input: DispatcherSetupInput) => Promise<DispatcherState>;
  tryDispatcherPersonality: (req: TryItOutRequest) => Promise<TryItOutResult>;
}

function getDefaultDeps(): AnnexDispatcherParityHostDeps {
  return {
    listConnectableAgents: () => listConnectableAgents(),
    readAgentCardView: (agentId) => readAgentCardView(agentId),
    saveAgentCardEdit: (agentId, fields) => saveAgentCardEdit(agentId, fields),
    readDispatcherTeaching: () => readDispatcherTeaching(),
    checkDispatcherBehavior: (provider, level) => checkDispatcherBehavior(provider, level),
    setDispatcherSetupStatus: (status) => dispatcherService.setDispatcherSetupStatus(status),
    completeDispatcherSetup: (input) => dispatcherService.completeDispatcherSetup(input),
    tryDispatcherPersonality: (req) => tryDispatcherPersonality(req),
  };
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

const ALLOWED_SETUP_COMPLETE_KEYS = new Set(['name', 'color', 'image', 'provider', 'behavior', 'personality']);
const ALLOWED_TRY_KEYS = new Set(['name', 'provider', 'behavior', 'personality']);

function hasOnlyKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(raw).every((k) => allowed.has(k));
}

const ALLOWED_CARD_KEYS = new Set(['purpose', 'contactWhen', 'owns']);

function parseCardEditBody(raw: unknown): Partial<AgentCardFields> | null {
  if (!isPlainRecord(raw)) return null;
  for (const [key, val] of Object.entries(raw)) {
    if (!ALLOWED_CARD_KEYS.has(key) || typeof val !== 'string') return null;
  }
  return cleanCardEdit(raw);
}

export function createAnnexDispatcherParityHost(deps: AnnexDispatcherParityHostDeps = getDefaultDeps()) {
  async function listConnectableAgentsForRemote(authorized: () => boolean): Promise<DispatcherParityReply> {
    if (!authorized()) return revoked();
    const raw = await deps.listConnectableAgents();
    if (!authorized()) return revoked();
    const body: RemoteConnectableAgentsResponse = {
      agents: raw.map(sanitizeConnectableAgentForRemote),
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
    const fields = parseCardEditBody(rawBody);
    if (!fields) return refuse(400, 'invalid_body');
    if (!authorized()) return revoked();
    let saved: AgentCardView;
    try {
      saved = await deps.saveAgentCardEdit(agentId, fields);
    } catch (err) {
      if (!authorized()) return revoked();
      const message = err instanceof Error ? err.message : '';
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
    const body: RemoteDispatcherTeachingResponse = {
      teaching: sanitizeDispatcherTeachingForRemote(raw),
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
    let next: DispatcherState;
    try {
      next = await deps.completeDispatcherSetup(cleaned);
    } catch (err) {
      if (!authorized()) return revoked();
      const message = err instanceof Error ? err.message : '';
      if (message) return refuse(409, 'setup_complete_refused', { message: redactSecretValues(message) });
      throw err;
    }
    if (!authorized()) return committedRevoked();
    const body: RemoteDispatcherSetupStateResponse = { state: sanitizeDispatcherStateForRemote(next) };
    return { status: 200, body };
  }

  async function tryPersonalityForRemote(
    rawBody: unknown,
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
    const raw = await deps.tryDispatcherPersonality(cleaned);
    if (!authorized()) return revoked();
    const body: RemoteDispatcherTryPersonalityResponse = { result: sanitizeTryItOutResultForRemote(raw) };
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
  };
}

export function createDefaultAnnexDispatcherParityHost() {
  return createAnnexDispatcherParityHost(getDefaultDeps());
}
