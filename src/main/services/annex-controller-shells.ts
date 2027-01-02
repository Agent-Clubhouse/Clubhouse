/**
 * The shells controllers have open here (#2476): who owns each, the ones waiting for a device whose
 * connection dropped (#3843), and output held back while its owner is in the background. A shell is
 * private to the device that spawned it. Who may act at all is the server's to say, through `deps`.
 */

import { WebSocket } from 'ws';
import { unseenPtySuffix } from '../../shared/pty-seq';
import { isSupportedRemotePtySize } from '../../shared/terminal-geometry';
import { tel } from '../telemetry/facade';
import { appLog } from './log-service';
import * as ptyManager from './pty-manager';
import { errorText } from '../../shared/error-text';

export const TERMINAL_UNAVAILABLE = 'terminal_unavailable';
export const MAX_SHELLS_PER_CONNECTION = 8;
export const MAX_SHELL_SESSION_ID_LENGTH = 128;
/** How long a detached shell waits for its device. Advertised as `shellReattach.graceSeconds`. */
export const SHELL_REATTACH_GRACE_MS = 5 * 60_000;
const SHELL_TOMBSTONE_MS = 60 * 60_000;
/** Per device, so one device's churn never turns another's expiry into not found; the total is bounded too. */
export const MAX_SHELL_TOMBSTONES_PER_DEVICE = 256;
const MAX_SHELL_TOMBSTONES = 4096;
const PARKED_OUTPUT_BYTES = 256 * 1024;
const PARKED_OUTPUT_CHUNKS = 256;

/**
 * The paired device a control socket speaks for: its certificate fingerprint and pin.
 * `via` is how it reached this machine: its own /ws, or a reverse subscription over a
 * connection this machine opened (#3613). It picks the authorization a detached shell is
 * fenced by; ownership is the device itself, whichever route it comes back on.
 */
export interface ShellDevice { fingerprint: string; pin: string | undefined; via?: 'direct' | 'reverse'; incarnation?: string }

/**
 * The same device, pairing and certificate alike: a session id alone never is (#3843).
 * Both sides must name a certificate: two unknown pins are not a match.
 */
export function sameDevice(a: ShellDevice | null, b: ShellDevice | null): boolean {
  return !!a && !!b && !!a.fingerprint && !!a.pin && !!b.pin && a.fingerprint === b.fingerprint && a.pin === b.pin
    && (a.incarnation ?? '') === (b.incarnation ?? '');
}

/**
 * A controller's shell whose connection dropped (#3843): kept running, private,
 * with its output going only to the PTY's own bounded buffer, for
 * SHELL_REATTACH_GRACE_MS. Only `pty:reattach-shell` from the same paired device
 * takes it back.
 */
interface DetachedShell { device: ShellDevice; deadline: number; timer: ReturnType<typeof setTimeout> }
/** Why a device's detached shell ended, so its reattach is told rather than answered not found. Bounded and short-lived. */
interface ShellTombstone { device: ShellDevice; code: 'session_expired' | 'session_exited'; exitCode?: number; at: number }
const tombstoneKey = (fingerprint: string, sessionId: string) => `${fingerprint}\n${sessionId}`;

/**
 * What an owned shell id was taken with, made anew by every spawn and reattach (#3613): a spawn still
 * starting acts only while its own claim stands, so a disconnect, a close, or anyone claiming the id
 * again voids it. `reattaching` while a `pty:reattach-shell` still waits for its snapshot.
 */
interface ShellClaim { reattaching: boolean }
interface OutputChunk { data: string; outputSeq?: number }
interface ParkedOutput { chunks: OutputChunk[]; bytes: number; needsSnapshot: boolean; restoring: boolean }
type Snapshot = Awaited<ReturnType<typeof ptyManager.getSerializedBufferSnapshot>>;

export interface ControllerShellsDeps {
  /** The paired device a socket speaks for, or null when it has none. */
  deviceOf(ws: WebSocket): ShellDevice | null;
  /** Whether a device is still allowed here, as it came. */
  deviceAllowed(device: ShellDevice): boolean;
  /** Whether a socket may still act, asked again after every await. */
  controlAllowed(ws: WebSocket): boolean;
  stillPaired(ws: WebSocket): boolean;
  /** Whether a socket's app is in the background, so its output is held back. */
  isParked(ws: WebSocket): boolean;
  /** Whether Annex is running. */
  running(): boolean;
  /** A terminal's screen, fitted to a frame of this type; null when there is no faithful one to send. */
  readScreen(id: string, frameType: string): Promise<Snapshot | null>;
  send(ws: WebSocket, frame: string): unknown;
}

export class ControllerShells {
  /** By session id. Their output goes to that controller only. */
  readonly owners = new Map<string, WebSocket>();
  readonly detached = new Map<string, DetachedShell>();
  readonly tombstones = new Map<string, ShellTombstone>();
  private readonly claims = new Map<string, ShellClaim>();
  // One backlog per exact claim, with at most MAX_SHELLS_PER_CONNECTION retained per socket. Closing,
  // detaching or moving a shell retires its claim.
  private readonly parkedOutput = new WeakMap<ShellClaim, ParkedOutput>();

  constructor(private readonly deps: ControllerShellsDeps) {}

  private send(ws: WebSocket, type: string, payload: Record<string, unknown>): void {
    this.deps.send(ws, JSON.stringify({ type, payload }));
  }

  /** Whether `id` is a controller's shell, attached or waiting for its device. */
  has(id: string): boolean {
    return this.owners.has(id) || this.detached.has(id);
  }

  /**
   * A shell another controller spawned: private to it, like its output. A
   * detached shell (#3843) is nobody's until its device reattaches.
   */
  isAnothers(ws: WebSocket, id: string): boolean {
    if (this.detached.has(id)) return true;
    const owner = this.owners.get(id);
    return owner !== undefined && owner !== ws;
  }

  /** The device a controller's shell belongs to. */
  deviceFor(id: string): ShellDevice | null {
    const detached = this.detached.get(id);
    if (detached) return detached.device;
    const owner = this.owners.get(id);
    return owner ? this.deps.deviceOf(owner) : null;
  }

  /** The claim `id` is held under now, to compare after an await. */
  claimOf(id: string): object | undefined {
    return this.claims.get(id);
  }

  /** Makes `ws` the owner under a new claim. A shell with an owner is never also waiting for a device. */
  claim(id: string, ws: WebSocket, reattaching = false): ShellClaim {
    this.undetach(id);
    const claim = { reattaching };
    this.owners.set(id, ws);
    this.claims.set(id, claim);
    return claim;
  }

  isHeldUnder(id: string, ws: WebSocket, claim: object): boolean {
    return this.owners.get(id) === ws && this.claims.get(id) === claim;
  }

  /** The shell is no controller's any more. */
  release(id: string): void {
    this.owners.delete(id);
    this.claims.delete(id);
  }

  private endOwned(id: string): void {
    this.release(id);
    ptyManager.killShell(id);
  }

  private endDetached(id: string): void {
    if (this.undetach(id)) ptyManager.killShell(id);
  }

  /**
   * A controller's shell under `id` ended: a detached one leaves its device a tombstone, an attached one tells
   * its owner it exited. Either way no controller holds it any more. False when no controller held it.
   */
  exited(id: string, exitCode: number): boolean {
    const detached = this.undetach(id);
    if (detached) {
      this.addTombstone(id, { device: detached.device, code: 'session_exited', exitCode, at: Date.now() });
      return true;
    }
    const owner = this.owners.get(id);
    if (!owner) return false;
    this.release(id);
    this.send(owner, 'pty:exit', { agentId: id, exitCode });
    return true;
  }

  addTombstone(id: string, tombstone: ShellTombstone): void {
    const { fingerprint } = tombstone.device;
    const key = tombstoneKey(fingerprint, id);
    this.tombstones.delete(key);
    this.tombstones.set(key, tombstone);
    // Oldest first: past their hour, then this device's beyond its share, then any beyond the total.
    let own = 0;
    for (const t of this.tombstones.values()) if (t.device.fingerprint === fingerprint) own++;
    for (const [k, t] of this.tombstones) {
      const expired = tombstone.at - t.at >= SHELL_TOMBSTONE_MS;
      const overOwn = t.device.fingerprint === fingerprint && own > MAX_SHELL_TOMBSTONES_PER_DEVICE;
      if (!expired && !overOwn && this.tombstones.size <= MAX_SHELL_TOMBSTONES) continue;
      this.tombstones.delete(k);
      if (t.device.fingerprint === fingerprint) own--;
    }
  }

  private tombstoneFor(device: ShellDevice, id: string): ShellTombstone | undefined {
    const key = tombstoneKey(device.fingerprint, id);
    const tombstone = this.tombstones.get(key);
    if (!tombstone) return undefined;
    if (Date.now() - tombstone.at >= SHELL_TOMBSTONE_MS) {
      this.tombstones.delete(key);
      return undefined;
    }
    return sameDevice(tombstone.device, device) ? tombstone : undefined;
  }

  /** Holds a shell for `device` until `deadline`; at most MAX_SHELLS_PER_CONNECTION per device, the oldest ending first. */
  private detach(id: string, device: ShellDevice, deadline = Date.now() + SHELL_REATTACH_GRACE_MS): void {
    const expire = (expired: string, of: ShellDevice) => {
      this.endDetached(expired);
      this.addTombstone(expired, { device: of, code: 'session_expired', at: Date.now() });
    };
    const own = [...this.detached].filter(([, d]) => d.device.fingerprint === device.fingerprint);
    for (const [oldest, evicted] of own.slice(0, Math.max(0, own.length - MAX_SHELLS_PER_CONNECTION + 1))) expire(oldest, evicted.device);
    const timer = setTimeout(() => {
      if (this.detached.get(id)?.timer === timer) expire(id, device);
    }, Math.max(0, deadline - Date.now()));
    timer.unref?.();
    this.detached.set(id, { device, deadline, timer });
  }

  /** Before `ws` starts a shell under `id`: its device's detached one ends, and why an earlier one ended is forgotten. */
  forgetDetached(ws: WebSocket, id: string): void {
    const device = this.deps.deviceOf(ws);
    if (!device) return;
    if (sameDevice(this.detached.get(id)?.device ?? null, device)) this.endDetached(id);
    this.tombstones.delete(tombstoneKey(device.fingerprint, id));
  }

  /** Takes a shell out of detachment, leaving it running. */
  undetach(id: string): DetachedShell | undefined {
    const detached = this.detached.get(id);
    if (!detached) return undefined;
    clearTimeout(detached.timer);
    this.detached.delete(id);
    return detached;
  }

  /**
   * Every shell of a device whose pairing ended or was cut from the desktop, attached or detached: none waits
   * for it (#3843). With `incarnation`: only the shells admitted under that saved pairing, sparing a newer one's.
   */
  endForDevice(fingerprint: string, incarnation?: string): void {
    const under = (device: ShellDevice | null) => device?.fingerprint === fingerprint && (incarnation === undefined || (device.incarnation ?? '') === incarnation);
    for (const [id, { device }] of [...this.detached]) if (under(device)) this.endDetached(id);
    for (const [id, owner] of [...this.owners]) if (under(this.deps.deviceOf(owner))) this.endOwned(id);
    for (const [key, { device }] of [...this.tombstones]) if (under(device)) this.tombstones.delete(key);
  }

  /**
   * Detached shells whose device is no longer allowed here (a #3613 fence or role
   * change with no revoke or close to end them), ended on the heartbeat rather
   * than left to their grace (#3843). Such a device can't send a frame to reattach.
   */
  endUnauthorized(): void {
    for (const [id, { device }] of [...this.detached]) if (!this.deps.deviceAllowed(device)) this.endDetached(id);
  }

  /** Annex is stopping: every shell ends, and none waits detached (#3843). */
  endAll(): void {
    for (const id of [...this.detached.keys()]) this.endDetached(id);
    this.tombstones.clear();
    for (const id of [...this.owners.keys()]) this.endOwned(id);
  }

  /** Whether `ws` has all the shells it may, counting its device's detached ones: they come back to it on reattach. */
  isFull(ws: WebSocket, except?: string): boolean {
    let count = 0;
    for (const [id, owner] of this.owners) if (owner === ws && id !== except) count++;
    const device = this.deps.deviceOf(ws);
    if (device) for (const [id, d] of this.detached) if (id !== except && d.device.fingerprint === device.fingerprint) count++;
    return count >= MAX_SHELLS_PER_CONNECTION;
  }

  /**
   * On disconnect, a paired controller's shells detach for SHELL_REATTACH_GRACE_MS
   * (#3843), whether it spoke over its own /ws or a reverse subscription (#3613).
   * They end now when the socket was closed for a removed pairing (`revoked`), or its device
   * is no longer allowed as it came, or Annex is stopping.
   */
  disconnected(ws: WebSocket, revoked: boolean): void {
    const device = this.deps.deviceOf(ws);
    const keep = !!device && this.deps.running() && !revoked && this.deps.deviceAllowed(device);
    for (const [id, owner] of [...this.owners]) {
      if (owner !== ws) continue;
      this.release(id);
      if (keep && ptyManager.isRunning(id)) this.detach(id, device!);
      else ptyManager.killShell(id);
    }
  }

  private sendOutput(ws: WebSocket, agentId: string, { data, outputSeq }: OutputChunk): void {
    this.send(ws, 'pty:data', { agentId, data, ...(outputSeq !== undefined && { outputSeq }) });
  }

  /**
   * Sends a controller's shell output to that controller only, held back while its app is in the background.
   * A detached shell's stays in its PTY buffer for the reattach snapshot (#3843). False for any other terminal.
   */
  publish(id: string, chunk: OutputChunk): boolean {
    if (this.detached.has(id)) return true;
    const ws = this.owners.get(id);
    if (!ws) return false;
    const claim = this.claims.get(id);
    let backlog = claim && this.parkedOutput.get(claim);
    if (!backlog && claim && this.deps.isParked(ws)) {
      backlog = { chunks: [], bytes: 0, needsSnapshot: false, restoring: false };
      this.parkedOutput.set(claim, backlog);
    }
    if (!backlog) { this.sendOutput(ws, id, chunk); return true; }
    if (backlog.needsSnapshot) return true;
    backlog.bytes += Buffer.byteLength(chunk.data);
    if (backlog.bytes > PARKED_OUTPUT_BYTES || backlog.chunks.length >= PARKED_OUTPUT_CHUNKS) {
      Object.assign(backlog, { needsSnapshot: true, chunks: [], bytes: 0 });
      return true;
    }
    backlog.chunks.push(chunk);
    return true;
  }

  /** `ws` is in front again: sends what was held back. */
  resume(ws: WebSocket): void {
    for (const [id, owner] of this.owners) {
      if (owner !== ws) continue;
      const claim = this.claims.get(id);
      const backlog = claim && this.parkedOutput.get(claim);
      if (claim && backlog && !backlog.restoring) void this.restore(ws, id, claim, backlog);
    }
  }

  private async restore(ws: WebSocket, id: string, claim: ShellClaim, backlog: ParkedOutput): Promise<void> {
    const current = () => this.isHeldUnder(id, ws, claim) && this.deps.stillPaired(ws);
    let appliedSeq: number | undefined;
    backlog.restoring = true;
    try {
      // The PTY mirror preserves the screen even when the raw backlog exceeded
      // its budget. Output that arrives while it serializes still has its seq.
      for (let attempt = 0; backlog.needsSnapshot && attempt < 2; attempt++) {
        backlog.needsSnapshot = false;
        const snapshot = await this.deps.readScreen(id, 'pty:reattach-shell:ack');
        if (!current()) return;
        if (this.deps.isParked(ws)) { backlog.needsSnapshot = true; return; }
        if (!snapshot) { backlog.needsSnapshot = true; break; }
        if (!backlog.needsSnapshot) {
          appliedSeq = snapshot.seq;
          this.sendScreen(ws, id, snapshot);
        }
      }
      if (!current() || this.deps.isParked(ws)) return;
      this.parkedOutput.delete(claim);
      if (backlog.needsSnapshot) { this.refuseReattach(ws, TERMINAL_UNAVAILABLE, id); return; }
      for (const chunk of backlog.chunks) {
        if (!current()) break;
        const data = appliedSeq === undefined ? chunk.data : unseenPtySuffix(chunk.data, chunk.outputSeq, appliedSeq);
        if (data) this.sendOutput(ws, id, { ...chunk, data });
      }
    } catch { // telemetry-exempt: the peer receives a bounded terminal error
      if (current() && !this.deps.isParked(ws)) {
        this.parkedOutput.delete(claim);
        this.refuseReattach(ws, TERMINAL_UNAVAILABLE, id);
      } else backlog.needsSnapshot = true;
    } finally {
      backlog.restoring = false;
    }
  }

  private sendScreen(ws: WebSocket, sessionId: string, { data, seq, cols, rows, scrollbackLines }: Snapshot): void {
    this.send(ws, 'pty:reattach-shell:ack', {
      sessionId, cwd: ptyManager.getShellCwd(sessionId), buffer: data, outputSeq: seq,
      ...(cols !== undefined && rows !== undefined && { cols, rows }),
      ...(scrollbackLines !== undefined && { scrollbackLines }),
    });
  }

  refuseReattach(ws: WebSocket, code: string, sessionId: string | undefined, extra: Record<string, unknown> = {}): void {
    this.send(ws, 'error', { message: code, code, op: 'pty:reattach-shell', ...(sessionId !== undefined && { sessionId }), ...extra });
  }

  /**
   * `pty:reattach-shell` (#3843): the same device takes back its own shell, the
   * same PTY and process, with its screen as `pty:attach` serves one. It never
   * starts a shell. Only a device proven to be the shell's own hears anything
   * but `session_not_found`.
   *
   * Linearization: the claim is a synchronous ownership swap with a fresh token.
   * After the snapshot await the token must still be current and the device still
   * allowed; otherwise no ack. The later claim wins, and an earlier socket that
   * held it is told `session_in_use` and gets no more of its output.
   */
  async reattach(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const { sessionId } = payload;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_SHELL_SESSION_ID_LENGTH) {
      // Echoed when it's a string at all: the phone routes errors by it.
      this.refuseReattach(ws, 'invalid_session_id', typeof sessionId === 'string' ? sessionId : undefined);
      return;
    }
    const refuse = (code: string, extra?: Record<string, unknown>) => this.refuseReattach(ws, code, sessionId, extra);
    const device = this.deps.deviceOf(ws);
    const ownDevice = sameDevice(this.deviceFor(sessionId), device);
    if (!device || !this.deps.controlAllowed(ws)) {
      // A device no longer allowed loses this shell now, rather than leaving it to its grace (#3843).
      if (ownDevice && this.detached.has(sessionId)) this.endDetached(sessionId);
      else if (ownDevice) this.endOwned(sessionId);
      refuse('authorization_revoked');
      return;
    }
    if (!ownDevice || !ptyManager.isRunning(sessionId)) {
      // Another device's shell, a desktop terminal or an agent all look like nothing here.
      const tombstone = this.has(sessionId) ? undefined : this.tombstoneFor(device, sessionId);
      if (tombstone) refuse(tombstone.code, tombstone.exitCode !== undefined ? { exitCode: tombstone.exitCode } : {});
      else refuse('session_not_found');
      return;
    }
    const previousOwner = this.owners.get(sessionId);
    if (previousOwner !== ws && this.isFull(ws, sessionId)) {
      refuse('too_many_shells');
      return;
    }

    // The claim: synchronous, so of two the later one holds it.
    const previousClaim = this.claims.get(sessionId);
    const deadline = this.undetach(sessionId)?.deadline ?? Date.now() + SHELL_REATTACH_GRACE_MS;
    const claim = this.claim(sessionId, ws, true);
    // An attached socket of the same device loses it now; one still reattaching hears after its own await.
    if (previousOwner && previousOwner !== ws && !previousClaim?.reattaching) this.refuseReattach(previousOwner, 'session_in_use', sessionId);
    // The pty:resize limits (#4409). A size outside them is ignored, as an unusable one always was: the
    // reattach goes on, the shell keeps its size and the ack reports it.
    if (isSupportedRemotePtySize({ cols: payload.cols, rows: payload.rows })) ptyManager.resize(sessionId, payload.cols as number, payload.rows as number);

    let snapshot: Snapshot | null = null;
    let failure = TERMINAL_UNAVAILABLE;
    try {
      snapshot = await this.deps.readScreen(sessionId, 'pty:reattach-shell:ack');
    } catch (err) {
      appLog('core:annex', 'error', 'pty:reattach-shell snapshot failed', { meta: { error: errorText(err) } });
      tel.exception(Object.assign(new Error('annex_shell_reattach_snapshot_failed'), { stack: undefined }), { origin: 'main', handled: true });
      failure = 'internal_error';
    }

    const current = this.isHeldUnder(sessionId, ws, claim);
    if (!this.deps.controlAllowed(ws)) {
      // Revoked after the claim: the shell ends, as every shell of a removed pairing does.
      if (current) this.endOwned(sessionId);
      refuse('authorization_revoked');
      return;
    }
    if (!current) {
      // Superseded by a later claim, or the shell ended (its pty:exit already went to this socket).
      refuse(ptyManager.isRunning(sessionId) ? 'session_in_use' : 'session_exited');
      return;
    }
    // Disconnected meanwhile: its close handler already detached the shell.
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!snapshot) {
      // Back to waiting for its device, with the time it had left.
      this.release(sessionId);
      this.detach(sessionId, device, deadline);
      refuse(failure);
      return;
    }
    claim.reattaching = false;
    this.sendScreen(ws, sessionId, snapshot);
  }

  /** `pty:close` for a shell `ws` may close. False when it is not its own. */
  close(ws: WebSocket, sessionId: string): boolean {
    // Its own device's detached shell can be closed without reattaching first (#3843).
    if (sameDevice(this.detached.get(sessionId)?.device ?? null, this.deps.deviceOf(ws))) this.endDetached(sessionId);
    else if (this.owners.get(sessionId) === ws) this.endOwned(sessionId);
    else return false;
    this.send(ws, 'pty:close:ack', { sessionId });
    return true;
  }
}
