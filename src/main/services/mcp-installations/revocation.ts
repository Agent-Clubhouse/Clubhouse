import { REVOCATION_RETRY_BASE_SECONDS, REVOCATION_RETRY_CAP_SECONDS, REVOCATION_RETRY_MAX_ATTEMPT } from '../backoff-constants';
import { backoff } from '../timing';
import { ServiceVerifier } from './attestation';
import { snapshotBinding, type Binding } from './host-entry';
import { bounded, capture, fenced, lifetime, live, sameLease, type AuthorityHost, type FamilyKey, type Operation } from './oauth';

export interface RevocationJob {
  readonly binding: Binding;
  readonly requestId: string;
  /** Time of durable local denial, in seconds. */
  readonly deniedAt: number;
}

export interface RevocationRecord extends RevocationJob {
  readonly version: number;
  readonly attempts: number;
  readonly state: 'pending' | 'sending' | 'confirmed' | 'expired';
  readonly nextAt: number;
}

/** Protected, rollback-checked journal. Read returns null only for a known unused request ID.
 * The CAS must sync before returning true, preserving terminal records and the original scope.
 * The host schedules pending rows by nextAt. An interrupted send stays unconfirmed. */
export interface RevocationJournal {
  read(requestId: string): RevocationRecord | null;
  commit(expectedVersion: number | null, record: RevocationRecord): boolean;
}

/** The host issues a separate lease authorizing only this retired generation's job. */
export interface RevocationHost extends AuthorityHost {
  readonly journal: RevocationJournal;
  /** Verify approval, durable denial and exact job scope. Refuse cancellation, replacement and time rollback. */
  current(job: RevocationJob): boolean;
  useRetiredKey(job: RevocationJob, use: (key: FamilyKey) => Promise<void>): Promise<void>;
}

/** Local denial is recorded separately by the host before scheduling this job.
 * A prior verified result says nothing about current connectivity. */
type Revocation =
  | { readonly revocation: 'confirmed'; readonly transport: 'connected' | 'offline' }
  | { readonly revocation: 'unconfirmed'; readonly transport: 'failed' | 'offline' | 'connected' };

// Attempts are one-based after send; attempt zero retains the legacy 30s delay.
const revocationBackoff = backoff(REVOCATION_RETRY_BASE_SECONDS, REVOCATION_RETRY_CAP_SECONDS);
const windowSeconds = 30 * 86400;
const pending = new Set<string>();

function sameTarget(record: RevocationRecord, job: RevocationJob): boolean {
  const { pins, ...binding } = job.binding;
  const saved = snapshotBinding(record.binding);
  return record.requestId === job.requestId && record.deniedAt === job.deniedAt
    && Object.entries(binding).every(([key, value]) => saved[key as keyof Binding] === value)
    && Object.entries(pins).every(([key, value]) => saved.pins[key as keyof Binding['pins']] === value);
}

/** One scheduled attempt. Only an explicit service non-commit makes a sent job eligible again. */
export async function revoke(
  input: RevocationJob, host: RevocationHost, verifier: ServiceVerifier,
): Promise<Revocation> {
  const fallback = (transport: 'failed' | 'offline' | 'connected'): Revocation =>
    ({ revocation: 'unconfirmed', transport });
  let held: string | undefined;
  try {
    const { requestId, deniedAt } = input;
    const binding = snapshotBinding(input.binding);
    const job = Object.freeze({ binding, requestId, deniedAt });
    const start = host.now();
    const expiry = deniedAt + windowSeconds;
    if (!requestId || !Number.isSafeInteger(deniedAt) || deniedAt < 1 || !Number.isSafeInteger(expiry)
      || !Number.isSafeInteger(start) || start < deniedAt || pending.has(binding.installationId)) return fallback('offline');
    held = binding.installationId;
    pending.add(held);
    const deadline = start >= expiry ? start + 15 : Math.min(start + 15, expiry);
    const op: Operation = {
      host, lease: capture(host, binding), now: () => host.now(),
      signal: lifetime(host, AbortSignal.timeout((deadline - start) * 1000)),
      deadline, current: () => host.now() >= start && host.current(job),
    };
    const initial = fenced(op, () => host.journal.read(requestId));
    if (initial && (!sameTarget(initial, job)
      || !Number.isSafeInteger(initial.nextAt) || !Number.isSafeInteger(initial.attempts)
      || initial.attempts < 0 || !Number.isSafeInteger(initial.version) || initial.version < 1)) return fallback('offline');

    if (initial?.state === 'confirmed') return { revocation: 'confirmed', transport: 'offline' };
    if (initial && initial.state !== 'pending') return fallback('offline');

    let version = initial?.version ?? 0;
    let attempts = initial?.attempts ?? 0;
    const persist = (state: RevocationRecord['state'], nextAt = 0) => {
      const record = Object.freeze({ ...job, version: version + 1, state, attempts, nextAt });
      if (!live(op) || host.journal.commit(version || null, record) !== true) throw new Error('journal-conflict');
      version = record.version;
    };
    if (start >= expiry) {
      if (initial) fenced(op, () => persist('expired'));
      return fallback('offline');
    }
    if (initial && start < initial.nextAt) return fallback('offline');
    // A crash or inaccessible key before dispatch must not trigger a busy loop.
    fenced(op, () => persist('pending', Math.min(expiry, start + 60)));

    let used = false;
    let result: Revocation = fallback('offline');
    await bounded(op.signal, host.useRetiredKey(job, async key => {
      if (used || !live(op) || key.jkt !== binding.jkt) return;
      used = true;
      const challenge = verifier.challenge(binding, host.now(), requestId);
      let signed: unknown;
      let deferred = false;
      const sent = await key.send(op, {
        kind: 'revoke', target: binding, verifier: challenge.nonce, requestId,
      }, body => { signed = body; }, () => {
        // The service explicitly declined the operation. Delay the next attempt
        // from this response, never from the previous scheduled time.
        const delay = revocationBackoff(Math.min(REVOCATION_RETRY_MAX_ATTEMPT, attempts));
        persist('pending', Math.min(expiry, host.now() + delay));
        deferred = true;
      }, () => {
        attempts++;
        persist('sending');
      });
      if (!sent || !live(op)) {
        result = fallback(deferred ? 'connected' : 'failed');
        return;
      }
      const proof = await verifier.verify(op, challenge, signed);
      if (proof.result === 'verified' && live(op)) {
        fenced(op, () => persist('confirmed'));
        result = { revocation: 'confirmed', transport: 'connected' };
      } else result = fallback('connected');
    }));
    return sameLease(host, op.lease) ? result : fallback('offline');
  } catch {
    // telemetry-exempt: unavailable key material or uncertain remote effects cannot be confirmed.
    return fallback('failed');
  } finally {
    if (held) pending.delete(held);
  }
}
