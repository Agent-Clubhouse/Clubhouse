/** Correlate the host's existing shell acknowledgements; no new wire fields. */
type ShellOperation = 'pty:spawn-shell' | 'pty:reattach-shell' | 'pty:close';
type Send = (satelliteId: string, message: Record<string, unknown>) => { sent: boolean; error?: string };
const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
const timedOut = new Set<string>();
const keyFor = (satelliteId: string, op: string, sessionId: string) => JSON.stringify([satelliteId, op, sessionId]);

export function retireRemoteShellRequests(satelliteId: string): void {
  for (const [key, waiter] of pending) {
    if (JSON.parse(key)[0] === satelliteId) waiter.reject(new Error('The shell connection closed before the host confirmed the action.'));
  }
  for (const key of timedOut) if (JSON.parse(key)[0] === satelliteId) timedOut.delete(key);
}

export function receiveRemoteShellReply(satelliteId: string, type: string, payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const reply = payload as { sessionId?: unknown; op?: unknown; code?: unknown; message?: unknown };
  if (typeof reply.sessionId !== 'string') return;
  const op = type === 'error' ? reply.op : type.endsWith(':ack') ? type.slice(0, -4) : undefined;
  if (typeof op !== 'string') return;
  const waiter = pending.get(keyFor(satelliteId, op, reply.sessionId));
  if (!waiter) return;
  if (type === 'error') {
    const code = typeof reply.code === 'string' ? reply.code : 'shell_failed';
    waiter.reject(Object.assign(new Error(typeof reply.message === 'string' ? reply.message : code), { code }));
  } else waiter.resolve(payload);
}

export function requestRemoteShell(satelliteId: string, op: ShellOperation, payload: { sessionId: string; projectId?: string; agentId?: string }, send: Send): Promise<unknown> {
  const key = keyFor(satelliteId, op, payload.sessionId);
  if (timedOut.has(key)) return Promise.reject(new Error('The earlier shell action is unconfirmed. Reconnect this computer before retrying.'));
  if (pending.has(key)) return Promise.reject(new Error('A shell action is already waiting for this computer.'));
  return new Promise((resolve, reject) => {
    const finish = (error?: Error, value?: unknown) => {
      clearTimeout(timer);
      pending.delete(key);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => { timedOut.add(key); finish(new Error('The computer did not confirm the shell action. Reconnect this computer before retrying.')); }, 20_000);
    pending.set(key, { resolve: (value) => finish(undefined, value), reject: (error) => finish(error) });
    try {
      const sent = send(satelliteId, { type: op, payload });
      if (!sent.sent) finish(new Error(`Could not reach the shell's computer: ${sent.error || 'not connected'}`));
    } catch (error) { /* telemetry-exempt: a send failure rejects the pending shell action for the caller */ finish(error instanceof Error ? error : new Error(String(error))); }
  });
}
