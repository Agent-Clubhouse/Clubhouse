/**
 * Host side of remote Dispatcher parity routes (#4663):
 * - GET /api/v1/dispatcher/connectable-agents
 * - GET /api/v1/dispatcher/agent-cards/:agentId
 * - PATCH /api/v1/dispatcher/agent-cards/:agentId
 * - GET /api/v1/dispatcher/teaching
 *
 * Delegates to the same host services as src/main/ipc/dispatcher-handlers.ts
 * with lazy service wrappers, strict input validation, secret redaction, and
 * authorization re-checks before and after every await.
 */
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import type { ConnectableAgent } from '../../shared/dispatcher-settings-page';
import type { DispatcherTeaching } from '../../shared/dispatcher-teaching';
import {
  isSafeRemoteDispatcherId,
  type RemoteAgentCardResponse,
  type RemoteConnectableAgent,
  type RemoteConnectableAgentsResponse,
  type RemoteDispatcherTeachingResponse,
} from '../../shared/remote-dispatcher-parity';
import { redactSecretValues } from '../telemetry/diag-redaction';
import {
  AGENT_CARDS_UNAVAILABLE,
  readAgentCardView,
  saveAgentCardEdit,
} from './dispatcher/dispatcher-agent-card-source';
import { listConnectableAgents } from './dispatcher/dispatcher-connected-agents';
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
}

function getDefaultDeps(): AnnexDispatcherParityHostDeps {
  return {
    listConnectableAgents: () => listConnectableAgents(),
    readAgentCardView: (agentId) => readAgentCardView(agentId),
    saveAgentCardEdit: (agentId, fields) => saveAgentCardEdit(agentId, fields),
    readDispatcherTeaching: () => readDispatcherTeaching(),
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

  return {
    listConnectableAgentsForRemote,
    readAgentCardForRemote,
    saveAgentCardForRemote,
    readTeachingForRemote,
  };
}

export function createDefaultAnnexDispatcherParityHost() {
  return createAnnexDispatcherParityHost(getDefaultDeps());
}
