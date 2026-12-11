import type { MobileReceipt } from '../../shared/mobile-control';

export async function remoteCommand<T = unknown>(satelliteId: string, command: Record<string, unknown>): Promise<T> {
  const receipt = await window.clubhouse.annexClient.chatCommand(satelliteId, command) as MobileReceipt;
  return completedResult<T>(receipt);
}

/**
 * A command that can outlast the host's wait for it (MOBILE_COMMAND_WAIT_MS):
 * a 'pending' receipt means it is still running there, not that it failed.
 * Anything else is as remoteCommand.
 */
export async function remoteCommandOrPending<T = unknown>(satelliteId: string, command: Record<string, unknown>): Promise<{ pending: true } | { pending: false; value: T }> {
  const receipt = await window.clubhouse.annexClient.chatCommand(satelliteId, command) as MobileReceipt;
  if (receipt?.status === 'pending') return { pending: true };
  return { pending: false, value: completedResult<T>(receipt) };
}

export function completedResult<T = unknown>(receipt: MobileReceipt): T {
  if (receipt?.status !== 'completed') {
    throw new Error(receipt?.error?.message || receipt?.error?.code || 'The host did not confirm this action. Check its state before retrying.');
  }
  return receipt.result as T;
}

export async function remoteRead<T = unknown>(satelliteId: string, resource: 'agent-settings' | 'create-options' | 'dispatcher-settings' | 'helper-routing', id?: string, options?: { refresh?: boolean }): Promise<T> {
  return await (options === undefined
    ? window.clubhouse.annexClient.mobileRead(satelliteId, resource, id)
    : window.clubhouse.annexClient.mobileRead(satelliteId, resource, id, options)) as T;
}
