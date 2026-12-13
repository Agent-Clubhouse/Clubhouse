import type { InstallationStatus } from '../../../shared/mcp-installation';
import { ServiceVerifier } from './attestation';
import { snapshotBinding, type Binding } from './host-entry';
import {
  bounded, capture, fenced, lifetime, live, sameLease, type AuthorityHost, type AuthorityLease, type FamilyKey, type Operation,
} from './oauth';

export interface AccessHost extends AuthorityHost {
  /** A revoked, superseded, locked or expired access lease must stay invalid. */
  current(binding: Binding): boolean;
  useKey(binding: Binding, use: (key: FamilyKey) => Promise<void>): Promise<void>;
  /** Synchronous, lease-scoped access. No credential survives the signing or dispatch turn. */
  withAccess(binding: Binding, use: (access: string) => void): void;
}

type Identity = InstallationStatus['identity'];
type Health = Readonly<{ identity: Identity; transport: 'connected' | 'failed' | 'offline' }>;

/** Evidence belongs to this lease only. Reads never start a probe. */
export class InstallationIdentity {
  private readonly binding: Binding;
  private readonly lease: AuthorityLease;
  private state: Identity = 'unknown';
  private transport: Health['transport'] = 'offline';
  private expiresAt = 0;
  private checking = false;
  private invalidated = false;

  constructor(binding: Binding, private readonly host: AccessHost, private readonly verifier: ServiceVerifier) {
    this.binding = snapshotBinding(binding);
    this.lease = capture(host, this.binding);
  }

  invalidate(): void {
    this.invalidated = true;
    this.state = 'stale';
    this.transport = 'offline';
  }

  private current(): boolean {
    if (!this.invalidated && this.host.current(this.binding) === true && sameLease(this.host, this.lease)) return true;
    this.invalidate();
    return false;
  }

  status(): Health {
    try {
      if (this.current() && (this.state === 'match' || this.state === 'mismatch')) {
        const now = this.host.now();
        if (!Number.isSafeInteger(now) || now >= this.expiresAt) this.state = 'stale';
      }
    } catch {
      // telemetry-exempt: an unavailable host cannot establish current identity.
      this.invalidate();
    }
    return Object.freeze({ identity: this.state, transport: this.transport });
  }

  async verify(): Promise<Health> {
    if (this.checking || this.invalidated) return this.status();
    this.checking = true;
    this.state = 'unknown';
    this.transport = 'failed';
    try {
      const op: Operation = {
        host: this.host, lease: this.lease, now: () => this.host.now(), current: () => this.current(),
        signal: lifetime(this.host, AbortSignal.timeout(15_000)), deadline: this.host.now() + 15,
      };
      let used = false;
      if (live(op)) await bounded(op.signal, this.host.useKey(this.binding, async key => {
        if (used || !live(op)) return;
        used = true;
        const challenge = this.verifier.challenge(this.binding, op.now());
        let signed: unknown;
        const sent = await key.send(op, {
          kind: 'attest', target: this.binding, verifier: challenge.nonce,
          withAccess: use => this.host.withAccess(this.binding, use),
        }, body => { signed = body; });
        if (!sent || !live(op)) return;
        const proof = await this.verifier.verify(op, challenge, signed);
        if (!live(op) || proof.result === 'issued') return;
        fenced(op, () => {
          this.transport = 'connected';
          this.state = proof.result === 'verified' ? 'match' : proof.result;
          this.expiresAt = 'expiresAt' in proof ? proof.expiresAt : 0;
        });
      }));
    } catch {
      // telemetry-exempt: never include broker or transport errors in health.
      this.state = 'unknown';
      this.transport = 'failed';
    } finally {
      this.checking = false;
    }
    return this.status();
  }
}
