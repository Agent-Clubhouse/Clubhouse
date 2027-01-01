/** Wait for the existing reorder acknowledgement. Generic host errors cannot be correlated. */
type Send = (host: string, message: Record<string, unknown>) => { sent: boolean; error?: string };
const pending = new Map<string, { projectId: string; resolve(): void; reject(error: Error): void }>();
const uncertain = new Set<string>();
export function retireRemoteReorders(host: string): void {
  pending.get(host)?.reject(new Error('Connection closed before the host confirmed agent order.'));
  uncertain.delete(host);
}
export function receiveRemoteReorder(host: string, type: string, payload: unknown): void {
  const request = pending.get(host);
  if (type === 'agent:reorder:ack' && request && (payload as { projectId?: string })?.projectId === request.projectId) request.resolve();
}
export function requestRemoteReorder(host: string, projectId: string, orderedIds: string[], send: Send): Promise<void> {
  if (pending.has(host) || uncertain.has(host)) return Promise.reject(new Error('An earlier reorder is unconfirmed. Check the host order and reconnect before retrying.'));
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => { clearTimeout(timer); pending.delete(host); if (error) reject(error); else resolve(); };
    const timer = setTimeout(() => { uncertain.add(host); finish(new Error('The host did not confirm agent order. Check its order and reconnect before retrying.')); }, 20_000);
    pending.set(host, { projectId, resolve: () => finish(), reject: finish });
    try {
      const result = send(host, { type: 'agent:reorder', payload: { projectId, orderedIds } });
      if (!result.sent) finish(new Error(result.error || 'Could not send agent order. Reconnect and try again.'));
    } catch (error) { /* telemetry-exempt: a send failure rejects the pending reorder for the caller */ finish(error instanceof Error ? error : new Error(String(error))); }
  });
}
