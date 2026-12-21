/** Local wait evidence only; never part of an Action definition, run or wire payload. */
import { formatAgentAddress, parseAgentAddress } from '../../../shared/agent-address';

export interface RemoteDeletionWitness {
  target: string;
  /** Binds this target to this host identity and the peer's private saved pairing incarnation. */
  pairing: string;
  observedAt: number;
}

export function sanitizeRemoteDeletionWitness(raw: unknown, target: unknown, startedAt: number): RemoteDeletionWitness | undefined {
  if (!Number.isFinite(startedAt) || startedAt < 0 || !raw || typeof raw !== 'object' || Array.isArray(raw) || typeof target !== 'string') return undefined;
  const value = raw as Record<string, unknown>;
  const address = parseAgentAddress(target);
  if (!address.machine || address.agentId.includes('@') || formatAgentAddress(address) !== target || value.target !== target
    || typeof value.pairing !== 'string' || !/^[a-f0-9]{64}$/.test(value.pairing)
    || typeof value.observedAt !== 'number' || !Number.isFinite(value.observedAt) || value.observedAt < 0 || value.observedAt > startedAt) return undefined;
  return { target, pairing: value.pairing, observedAt: value.observedAt };
}
