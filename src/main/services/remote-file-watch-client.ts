import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { REMOTE_FILE_WATCH_LIMITS as LIMIT, REMOTE_FILE_WATCH_HEADER, isRemoteWatchTicket, parseRemoteWatchIntent,
  type RemoteFileWatchTicket, type RemoteFileWatchUpdate, type RemoteFileWatchBatch } from '../../shared/remote-file-watch';
type WatchFailure = 'watch_not_supported' | 'watch_gone' | 'watch_unavailable' | 'watch_invalid_response';
export class RemoteWatchClientError extends Error { constructor(readonly code: WatchFailure) { super(code); } }
/** A legacy absent route differs from a retired private ticket. No remote error text escapes. */
export function readWatchResponse(method: 'GET' | 'POST' | 'DELETE', status: number, bytes: Uint8Array): unknown {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new RemoteWatchClientError('watch_invalid_response'); }
  if (status === 200) return value;
  const error = value && typeof value === 'object' && !Array.isArray(value) ? (value as { error?: unknown }).error : undefined;
  if (status === 404) {
    if (error === 'watch_gone' || method !== 'POST' && (error === 'watch_unavailable' || error === 'not_found')) throw new RemoteWatchClientError('watch_gone');
    if (method === 'POST' && error === 'not_found') throw new RemoteWatchClientError('watch_not_supported');
  }
  throw new RemoteWatchClientError('watch_unavailable');
}
const watchFailure = (error: unknown): WatchFailure => error instanceof RemoteWatchClientError ? error.code : 'watch_unavailable';
export interface WatchClientPort {
  capture(host: string): { token: string; via: 'direct' | 'reverse'; current(): boolean; onRetired(listener: () => void): () => void };
  request(host: string, method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, headers: Record<string, string>, signal: AbortSignal, via: 'direct' | 'reverse'): Promise<unknown>;
}
interface Entry { host: string; window: number; windowKey: string; local: string; controller: AbortController; scope: ReturnType<WatchClientPort['capture']>;
  ticket?: RemoteFileWatchTicket; cleanupSent?: boolean; off?: () => void; send(update: RemoteFileWatchUpdate): void; current(): boolean }
/** One private read loop per original physical window/watch/stream. No event replay or renderer capability. */
export class RemoteFileWatchClient {
  private readonly entries = new Map<string, Entry>();
  private readonly windows = new Map<number, string>();
  private readonly pendingStarts = new Set<Entry>();
  private readonly reversePolls = new Map<string, { active: number; waiting: Array<{ signal: AbortSignal; grant(): void; abort(): void }> }>();
  /** FIFO admission leaves reverse control slots free for unrelated reads and disposal. */
  private acquirePoll(e: Entry): Promise<() => void> {
    const host = e.host.toLowerCase(), signal = e.controller.signal;
    let budget = this.reversePolls.get(host);
    if (!budget) { budget = { active: 0, waiting: [] }; this.reversePolls.set(host, budget); }
    const queue = budget;
    return new Promise((resolve, reject) => {
      const waiter = { signal, grant: () => {
        signal.removeEventListener('abort', waiter.abort); queue.active++;
        let released = false;
        resolve(() => {
          if (released) return; released = true; queue.active--;
          const next = queue.waiting.shift();
          if (next) next.grant();
          else if (!queue.active) this.reversePolls.delete(host);
        });
      }, abort: () => {
        const index = queue.waiting.indexOf(waiter); if (index >= 0) queue.waiting.splice(index, 1);
        signal.removeEventListener('abort', waiter.abort);
        if (!queue.active && !queue.waiting.length) this.reversePolls.delete(host);
        reject(new Error('watch_cancelled'));
      } };
      if (signal.aborted) { waiter.abort(); return; }
      if (queue.active < LIMIT.reversePolls && !queue.waiting.length) waiter.grant();
      else { queue.waiting.push(waiter); signal.addEventListener('abort', waiter.abort, { once: true }); }
    });
  }
  constructor(private readonly port: WatchClientPort) {}
  private key(window: number, local: string) { return JSON.stringify([window, local]); }
  private live(e: Entry) { return this.entries.get(this.key(e.window, e.local)) === e && !e.controller.signal.aborted && e.scope.current() && e.current(); }
  private credential(e: Entry) { return { [REMOTE_FILE_WATCH_HEADER]: JSON.stringify({ ...e.ticket, window: e.windowKey }) }; }
  private cleanup(e: Entry) {
    if (e.ticket && !e.cleanupSent && e.scope.current()) { e.cleanupSent = true; void this.port.request(e.host, 'DELETE', `/api/v1/file-watches/${e.ticket.watch}`, undefined, this.credential(e), AbortSignal.timeout(5000), e.scope.via).catch(() => {}); }
  }
  private retire(e: Entry, error?: string) {
    if (this.entries.get(this.key(e.window, e.local)) !== e) return;
    this.entries.delete(this.key(e.window, e.local)); e.controller.abort(); e.off?.();
    if (error && e.current()) { try { e.send({ watch: e.local, state: 'closed', events: [], error }); } catch { /* telemetry-exempt: the window may already have retired. */ } }
    this.cleanup(e);
  }
  async start(window: number, host: string, local: string, raw: unknown, send: Entry['send'], current: Entry['current']): Promise<void> {
    const intent = parseRemoteWatchIntent(raw);
    if (!local || local.length > 128 || local.includes('\0') || !host || !current()) throw new Error('watch_invalid');
    const key = this.key(window, local), charged = new Set([...this.entries.values(), ...this.pendingStarts]);
    if (this.entries.has(key) || charged.size >= LIMIT.host || [...charged].filter(e => e.window === window).length >= LIMIT.perWindow) throw new Error('watch_busy');
    const scope = this.port.capture(host);
    if (!['direct', 'reverse'].includes(scope.via)) throw new Error('watch_unavailable');
    let windowKey = this.windows.get(window); if (!windowKey) { windowKey = randomUUID(); this.windows.set(window, windowKey); }
    const e: Entry = { host, local, window, windowKey, controller: new AbortController(), scope, send, current };
    this.entries.set(key, e); this.pendingStarts.add(e);
    const admission = new AbortController(); let offAdmission: (() => void) | undefined;
    try {
      offAdmission = scope.onRetired(() => admission.abort());
      e.off = scope.onRetired(() => this.retire(e, 'watch_transport_retired'));
      if (!this.live(e)) throw new Error('watch_unavailable');
      const result = await this.port.request(host, 'POST', `/api/v1/projects/${encodeURIComponent(intent.target.projectId)}/files/watches`, { ...intent, connection: scope.token, window: windowKey }, {}, AbortSignal.any([admission.signal, AbortSignal.timeout(30_000)]), scope.via);
      if (!isRemoteWatchTicket(result)) throw new Error('watch_invalid_response'); e.ticket = { version: 1, watch: result.watch, generation: result.generation, token: result.token };
      if (!this.live(e)) { this.retire(e); this.cleanup(e); return; }
      void this.poll(e);
    } catch (error) { const code = watchFailure(error); this.retire(e, code); throw new RemoteWatchClientError(code); }
    finally { this.pendingStarts.delete(e); offAdmission?.(); }
  }
  private async poll(e: Entry) {
    let after = 0;
    try {
      while (this.live(e)) {
        const release = e.scope.via === 'reverse' ? await this.acquirePoll(e) : () => {};
        let raw: unknown;
        try {
          if (!this.live(e)) { this.retire(e); return; }
          raw = await this.port.request(e.host, 'GET', `/api/v1/file-watches/${e.ticket!.watch}/events?after=${after}`, undefined, this.credential(e), e.controller.signal, e.scope.via);
        } finally { release(); }
        if (!this.live(e)) { this.retire(e); return; }
        const b = raw as RemoteFileWatchBatch;
        if (!b || b.version !== 1 || b.watch !== e.ticket!.watch || b.generation !== e.ticket!.generation || !Number.isSafeInteger(b.sequence) || b.sequence < after
          || !['active', 'reset', 'closed'].includes(b.state) || !Array.isArray(b.events) || b.events.length > LIMIT.events || Buffer.byteLength(JSON.stringify(raw)) > LIMIT.responseBytes
          || b.events.some(v => !v || !['created','modified','deleted'].includes(v.type) || typeof v.path !== 'string' || !v.path || Buffer.byteLength(v.path) > LIMIT.pathBytes || /^(?:[\\/]|[a-z]:)/i.test(v.path) || v.path.split(/[\\/]/).includes('..') || v.path.includes('\0'))) throw new Error('watch_invalid_response');
        if (b.state === 'active' && b.events.length === 0 && b.sequence === after) await wait(LIMIT.debounceMs, undefined, { signal: e.controller.signal });
        if (!this.live(e)) { this.retire(e); return; }
        const update: RemoteFileWatchUpdate = { watch: e.local, state: b.state, events: b.events.map(v => ({ type: v.type, path: v.path })), ...(b.state !== 'active' && { error: b.state === 'reset' ? 'watch_overflow' : 'watch_closed' }) };
        if (update.events.length || b.state !== 'active') e.send(update); after = b.sequence;
        if (b.state !== 'active') { this.retire(e); return; }
      }
      this.retire(e);
    } catch (error) { /* telemetry-exempt: the watch is retired and its bounded failure is sent to the window */ this.retire(e, watchFailure(error)); }
  }
  stop(window: number, local: string) { const e = this.entries.get(this.key(window, local)); if (e) this.retire(e); }
  retireWindow(window: number) { this.windows.delete(window); for (const e of this.entries.values()) if (e.window === window) this.retire(e); }
}
