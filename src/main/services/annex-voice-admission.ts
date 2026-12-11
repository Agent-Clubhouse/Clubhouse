/**
 * Which paired callers the voice broker serves, and under what admission
 * (docs/contracts/voice-broker-v1.md §2). A caller is its device and a binding
 * naming exactly how it was authorized: the pairing in effect, the direction
 * and the certificate, all from the Annex server's own authentication and
 * pairing record, never the body or path. One binding is one principal, so a
 * check of one transport's call never borrows another's authority.
 *
 * The server supplies the facts (the pairing in effect now, the authorizer,
 * whether Annex is on and its generation); this module keeps the bindings and
 * answers the broker's authorize and each request's admission fence.
 */
import type { AnnexPrincipal } from './annex-authorizer';
import type { VoiceBrokerAuth, VoiceBrokerCaller } from '../../shared/voice-broker';

export interface VoiceAdmissionDeps {
  /** The pairing in effect for a device now ('' for none). */
  pairingIncarnationNow(fingerprint: string): string;
  /** Whether the authorizer allows this principal now. */
  stillAllowed(principal: AnnexPrincipal): boolean;
  /** Annex is on: its TLS server is up. */
  serverOn(): boolean;
  /** Bumped each time Annex stops. */
  serverGeneration(): number;
}

/** One admission: what a binding names, made once and replaced only when it ended. */
export interface VoiceBinding {
  principal: AnnexPrincipal;
  incarnation: string;
}

/** The broker's own bound on a caller's pairing field: a binding that doesn't fit is refused, never cut. */
const VOICE_BINDING = /^[A-Za-z0-9._:+/=-]{1,256}$/;

export class VoiceAdmissions {
  private readonly bindings = new Map<string, VoiceBinding>();

  constructor(private readonly deps: VoiceAdmissionDeps) {}

  private key(caller: VoiceBrokerCaller): string {
    return `${caller.deviceId}\n${caller.pairingIncarnation}`;
  }

  /**
   * The voice caller for an authorized principal admitted under `incarnation`. Null when that isn't
   * the pairing in effect for its device now, or Annex is off.
   */
  callerFor(principal: AnnexPrincipal, incarnation: string): VoiceBrokerCaller | null {
    if (!this.deps.serverOn() || !incarnation || incarnation !== this.deps.pairingIncarnationNow(principal.fingerprint)) return null;
    const binding = `${incarnation}:${principal.via}:${principal.pin}`;
    if (!VOICE_BINDING.test(binding)) return null;
    const caller = { deviceId: principal.fingerprint, pairingIncarnation: binding };
    const key = this.key(caller);
    const existing = this.bindings.get(key);
    // The same admission stays the same entry, so a request's fence holds across its siblings;
    // a binding made again after it ended (revoke, Annex off) is a new entry.
    if (!existing || existing.principal.role !== principal.role) this.bindings.set(key, { principal, incarnation });
    return caller;
  }

  /** The binding a caller names, if it is still held. */
  bindingOf(caller: VoiceBrokerCaller): VoiceBinding | undefined {
    return this.bindings.get(this.key(caller));
  }

  /** The broker's authorize: Annex on, the binding's pairing still in effect, and its own principal still allowed. */
  authorize(caller: VoiceBrokerCaller): VoiceBrokerAuth {
    if (!this.deps.serverOn()) return 'not_paired';
    const bound = this.bindingOf(caller);
    if (!bound || this.deps.pairingIncarnationNow(caller.deviceId) !== bound.incarnation) return 'not_paired';
    return this.deps.stillAllowed(bound.principal) ? 'ok' : 'not_paired';
  }

  /**
   * A request's fence, taken when it was admitted: true while the same binding entry is held (not one
   * made again after a revoke or Annex off and on), the server generation is the same, the broker's
   * check passes, and the request's own principal is still allowed.
   */
  fence(caller: VoiceBrokerCaller, requestStillAllowed: () => boolean): () => boolean {
    const entry = this.bindingOf(caller);
    const generation = this.deps.serverGeneration();
    return () => !!entry
      && this.bindingOf(caller) === entry
      && this.deps.serverGeneration() === generation
      && this.authorize(caller) === 'ok'
      && requestStillAllowed();
  }

  /** A device's pairing ended: its bindings go. */
  endDevice(fingerprint: string): void {
    for (const key of [...this.bindings.keys()]) if (key.startsWith(`${fingerprint}\n`)) this.bindings.delete(key);
  }

  /** Annex is going off: every binding goes. Returns the devices that had one. */
  endAll(): string[] {
    const devices = new Set([...this.bindings.keys()].map((key) => key.slice(0, key.indexOf('\n'))));
    this.bindings.clear();
    return [...devices];
  }
}
