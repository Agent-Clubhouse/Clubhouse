import { WebSocket } from 'ws';
import { logFailure } from './log-failure';
import { socketLiveness } from './timing';

/** Why automatic tries stopped. After a mismatch, a newly announced address still gets one. `clock` waits for the person to retry. */
export type LinkHalt = 'pairing' | 'mismatch' | 'clock';

/**
 * What this computer holds for its connection to one paired computer: the socket, its
 * heartbeat, the wait before the next try, and why tries stopped (#4405). They change only
 * here, so a socket is never let go with its heartbeat still running, or replaced unclosed.
 */
export class SatelliteLink {
  private held: WebSocket | null = null;
  private heartbeat: ReturnType<typeof socketLiveness> | null = null;
  /** Telemetry: when the ping waiting for its pong was sent. */
  private pingSentAt: number | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt: symbol | undefined;
  private halted: LinkHalt | null = null;

  constructor(private readonly fingerprint: string) {}

  get socket(): WebSocket | null { return this.held; }
  get halt(): LinkHalt | null { return this.halted; }
  /** Shown as needing pairing again. */
  get needsPairing(): boolean { return this.halted === 'pairing' || this.halted === 'mismatch'; }
  get retryWaiting(): boolean { return this.retryTimer !== null; }

  /** Starts a try. Work that ends after the socket is gone asks `isCurrent` with what this returns. */
  begin(): symbol {
    this.cancelRetry();
    this.attempt = Symbol('satellite connection');
    return this.attempt;
  }

  isCurrent(attempt: symbol): boolean { return this.attempt === attempt; }

  attach(ws: WebSocket): void {
    this.release('terminate');
    this.held = ws;
  }

  /** Lets the socket go, with its heartbeat. `gone`: it closed or failed by itself, or its caller closes it. */
  release(how: 'close' | 'terminate' | 'gone'): void {
    this.stopHeartbeat();
    const ws = this.held;
    // First, so what the socket reports while it closes is no longer about this connection.
    this.held = null;
    if (!ws || how === 'gone') return;
    try { ws[how](); } catch (err) {
      // telemetry-exempt: logged at debug; the socket is being let go anyway.
      logFailure('core:annex-client', 'Failed to close a satellite WebSocket', err, { fingerprint: this.fingerprint, how }, 'debug');
    }
  }

  /** Ends everything: the socket, the wait for the next try, and any work left from this one. */
  stop(how: 'close' | 'terminate'): void {
    this.attempt = undefined;
    this.cancelRetry();
    this.release(how);
  }

  /** Stops automatic tries. The caller then ends what is open with `stop`. */
  haltFor(why: LinkHalt): void {
    this.attempt = undefined;
    this.halted = why;
  }

  allowTries(): void { this.halted = null; }

  retryAfter(delayMs: number, run: () => void): void {
    this.cancelRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      run();
    }, delayMs);
  }

  cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Pings the socket held now. `onDead` hears that a ping couldn't be sent or wasn't answered; the caller releases it. */
  startHeartbeat(intervalMs: number, pongTimeoutMs: number, onDead: (why: 'ping-failed' | 'no-pong') => void): void {
    this.stopHeartbeat();
    const ws = this.held;
    if (!ws) return;
    this.heartbeat = socketLiveness({
      intervalMs,
      pongTimeoutMs,
      unref: false,
      ping: () => {
        // A cleared timer may already be queued when resume replaces its socket.
        if (this.held !== ws) return;
        if (ws.readyState !== WebSocket.OPEN) {
          this.stopHeartbeat();
          return;
        }
        try {
          this.pingSentAt = Date.now();
          ws.ping();
        } catch { // telemetry-exempt: classified disconnect status reports the failed heartbeat
          onDead('ping-failed');
        }
      },
      onDead: () => {
        if (this.held === ws) onDead('no-pong');
      },
    });
    this.heartbeat.start();
  }

  /** The socket answered. Returns the round trip in milliseconds, unless no ping was waiting. */
  pong(): number | undefined {
    const sentAt = this.pingSentAt;
    this.pingSentAt = undefined;
    this.heartbeat?.markAlive();
    return sentAt === undefined ? undefined : Date.now() - sentAt;
  }

  private stopHeartbeat(): void {
    this.pingSentAt = undefined;
    this.heartbeat?.stop();
    this.heartbeat = null;
  }
}
