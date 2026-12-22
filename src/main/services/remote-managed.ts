import type { ManagedResult } from '../../shared/managed-agents-types';

/** Route only explicit remote ids; never treat a remote project path as local. */
export async function remoteManaged<T>(agentId: string, operation: 'status' | 'working' | 'restart' | 'restart-status', options?: { fresh?: boolean; whenTurnEnds?: boolean }): Promise<ManagedResult<T> | null> {
  if (!agentId.startsWith('remote||')) return null;
  const match = /^remote\|\|([^|]+)\|\|([^|]+)$/.exec(agentId);
  if (!match) throw new Error('Invalid remote agent address');
  if (operation === 'restart') {
    const { sendChatCommand } = await import('./annex-client');
    const receipt = await sendChatCommand(match[1], { type: 'agent.restart', agentId: match[2], ...options }) as import('../../shared/mobile-control').MobileReceipt;
    if (receipt.status !== 'completed') throw new Error(receipt.error?.message || receipt.error?.code || 'The host did not confirm the restart. Check the agent before retrying.');
    return { ok: true, value: receipt.result as T };
  }
  const { postToMachine } = await import('./annex-client');
  const response = await postToMachine(match[1], `/api/v1/agents/${encodeURIComponent(match[2])}/managed`, { operation, ...options });
  const body = response.body as ManagedResult<T>;
  if (response.status !== 200 || !body || typeof body.ok !== 'boolean') throw new Error('The host did not confirm the managed operation. Check the agent before retrying.');
  return body;
}

const UNCONFIRMED = 'The host did not confirm the managed operation. Check the agent before retrying.';

/** The paired computer and agent an id names; null for an agent on this computer. */
export function parseRemoteManagedAddress(agentId: string): { hostId: string; agentId: string } | null {
  if (!agentId.startsWith('remote||')) return null;
  const match = /^remote\|\|([^|]+)\|\|([^|]+)$/.exec(agentId);
  if (!match) throw new Error('Invalid remote agent address');
  return { hostId: match[1], agentId: match[2] };
}

async function remoteStatusAlone<T>(hostId: string, agentId: string): Promise<ManagedResult<T>> {
  try {
    const answer = await remoteManaged<T>(`remote||${hostId}||${agentId}`, 'status');
    if (!answer) throw new Error(UNCONFIRMED);
    return answer;
  } catch (error) {
    // telemetry-exempt: returned as this agent's own answer, so it doesn't fail the others.
    return { ok: false, code: 'failed', message: error instanceof Error ? error.message : UNCONFIRMED };
  }
}

function batchResults<T>(body: unknown, count: number): Array<ManagedResult<T>> | null {
  const { ok, results } = (body ?? {}) as { ok?: unknown; results?: unknown };
  if (ok !== true || !Array.isArray(results) || results.length !== count) return null;
  return results.every((entry: { ok?: unknown } | null) => typeof entry?.ok === 'boolean') ? results as Array<ManagedResult<T>> : null;
}

/** Managed status for one paired computer's agents, in order, in one request (#5545). Throws when the computer answers for none of them. */
export async function remoteManagedStatusBatch<T>(hostId: string, agentIds: string[]): Promise<Array<ManagedResult<T>>> {
  if (agentIds.length === 0) return [];
  // The single-agent route, which every version serves: an older computer isn't asked twice for one row.
  if (agentIds.length === 1) return [await remoteStatusAlone<T>(hostId, agentIds[0])];
  const { postToMachine } = await import('./annex-client');
  const response = await postToMachine(hostId, '/api/v1/agents/managed-status-batch', { agentIds });
  // A computer from before the batch route.
  if ([404, 405, 501].includes(response.status)) return Promise.all(agentIds.map((id) => remoteStatusAlone<T>(hostId, id)));
  const results = response.status === 200 ? batchResults<T>(response.body, agentIds.length) : null;
  if (results) return results;
  const refusal = response.body as { ok?: unknown; message?: unknown } | null;
  throw new Error(refusal?.ok === false && typeof refusal.message === 'string' ? refusal.message : UNCONFIRMED);
}
