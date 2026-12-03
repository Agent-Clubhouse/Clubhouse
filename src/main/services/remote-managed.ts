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
