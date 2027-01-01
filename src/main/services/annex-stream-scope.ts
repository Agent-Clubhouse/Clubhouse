import { randomUUID } from 'node:crypto';
export class AnnexStreamScopeError extends Error { constructor() { super('annex_stream_scope_retired'); } }
interface ScopeSocket { once(event: 'close', listener: () => void): unknown; off(event: 'close', listener: () => void): unknown }
export interface CapturedAnnexStream<S> { socket: S; current(): void; onRetired(listener: () => void): () => void }
/** One opaque host capability per actual authenticated event socket; never a global event or replay record. */
export class AnnexStreamScopes<S extends ScopeSocket> {
  private readonly scopes = new Map<string, { socket: S; owner: string; check(): void; close(): void; listeners: Set<() => void> }>();
  private readonly sockets = new Map<S, string>();
  issue(socket: S, owner: string, check: () => void): string {
    check(); const previous = this.sockets.get(socket); if (previous) this.retire(previous);
    const token = randomUUID(), close = () => this.retire(token);
    this.scopes.set(token, { socket, owner, check, close, listeners: new Set() }); this.sockets.set(socket, token);
    socket.once('close', close); return token;
  }
  private retire(token: string) {
    const record = this.scopes.get(token); if (!record) return;
    this.scopes.delete(token); this.sockets.delete(record.socket); record.socket.off('close', record.close);
    for (const listener of record.listeners) { try { listener(); } catch { /* telemetry-exempt: one cleanup cannot retain other scopes or listeners. */ } }
    record.listeners.clear();
  }
  tokenFor(socket: S): string | undefined {
    const token = this.sockets.get(socket), record = token && this.scopes.get(token);
    if (!record || !token) return undefined;
    try { record.check(); return token; } catch { /* telemetry-exempt: a scope whose check fails is retired and has no token. */ this.retire(token); return undefined; }
  }
  capture(token: unknown, owner: string): CapturedAnnexStream<S> {
    const record = typeof token === 'string' ? this.scopes.get(token) : undefined;
    if (!record || record.owner !== owner) throw new AnnexStreamScopeError();
    const current = () => {
      if (typeof token !== 'string' || this.scopes.get(token) !== record) throw new AnnexStreamScopeError();
      try { record.check(); } catch { this.retire(token); throw new AnnexStreamScopeError(); }
    };
    current();
    return { socket: record.socket, current, onRetired: listener => { current(); record.listeners.add(listener); return () => { record.listeners.delete(listener); }; } };
  }
  revalidate() {
    for (const [token, record] of this.scopes) { try { record.check(); } catch { /* telemetry-exempt: a scope whose check fails is retired. */ this.retire(token); } }
  }
  clear() { for (const token of this.scopes.keys()) this.retire(token); }
}
