/** Shared, token-free candidate enumeration and binary probing.
 * Callers retain their own eligibility order, quota projection and selection policy.
 * Dependencies are supplied by the routers so their existing mock boundaries hold.
 */
import { AUTO_CANDIDATE_PROVIDERS, type AutoCandidateProvider, type HelperRoutingSkip, type QuotaView } from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';

export function autoCandidateProviders(registered: (provider: AutoCandidateProvider) => unknown) {
  return AUTO_CANDIDATE_PROVIDERS.filter((provider) => !providerDescriptor(provider)?.experimental || !!registered(provider));
}

/** Preserve input order and concurrency, without caching or speculative probes. */
export function collectAutoCandidates<P, C>(providers: readonly P[], collect: (provider: P) => Promise<C>): Promise<C[]> {
  return Promise.all(providers.map((provider) => collect(provider)));
}

export async function probeAutoAvailability(
  lookup: () => { checkAvailability(): Promise<{ available: boolean }> } | undefined,
  onError?: (error: unknown) => void,
): Promise<boolean> {
  try {
    const instance = lookup();
    if (!instance) return false;
    return (await instance.checkAvailability()).available;
  } catch (error) {
    // telemetry-exempt: lookup/probe failures are optionally reported by onError and intentionally fall back to unavailable.
    onError?.(error);
    return false;
  }
}

export type AutoRoutingRefusal = HelperRoutingSkip | 'incompatible_access' | 'incompatible_runtime';

export interface AutoCandidateEligibility {
  enabled: boolean;
  policySkip?: 'auto_not_supported' | 'auto_disabled';
  available: boolean;
  compatibleAccess?: boolean;
  compatibleRuntime?: boolean;
  coolingDown?: boolean;
}

/** Ordered exactly like durable Auto's eligibility checks. Helper-only gates
 * (headless capability and cooldown recovery) are supplied by its inspector. */
export function autoCandidateRefusal(input: AutoCandidateEligibility): AutoRoutingRefusal | null {
  if (!input.enabled) return 'cli_disabled';
  if (input.policySkip) return input.policySkip;
  if (!input.available) return 'cli_unavailable';
  if (input.compatibleAccess === false) return 'incompatible_access';
  if (input.compatibleRuntime === false) return 'incompatible_runtime';
  if (input.coolingDown) return 'cooling_down';
  return null;
}

export interface AutoRoutingCandidate<P, C, M, V> extends AutoCandidateEligibility {
  provider: P;
  quota: QuotaView | null;
  refusalReason: AutoRoutingRefusal | null;
  context: C;
  mapping: M | null;
  value: V | null;
}

/** One lazy collection pipeline. No stage is speculatively run: a refused
 * candidate never resolves a model or reads quota. Inspectors preserve each
 * router's existing runtime checks and cooldown recovery, including their order.
 * Quota refusal is supplied by the router because pool completeness and budget
 * eligibility differ; attaching that refusal never changes selection policy. */
export async function collectAutoRoutingCandidate<P, C, M, V>(input: {
  provider: P;
  enabled: boolean;
  policySkip?: 'auto_not_supported' | 'auto_disabled';
  availability: () => Promise<boolean>;
  inspect: (available: boolean) => C | Promise<C>;
  eligibility: (context: C) => Partial<Pick<AutoCandidateEligibility, 'available' | 'compatibleAccess' | 'compatibleRuntime' | 'coolingDown'>>;
  resolve: (context: C) => Promise<M | null>;
  readQuota: (mapping: M, context: C) => Promise<{ quota: QuotaView; value: V; refusalReason: AutoRoutingRefusal | null }>;
}): Promise<AutoRoutingCandidate<P, C, M, V>> {
  const available = input.enabled && !input.policySkip ? await input.availability() : false;
  const context = await input.inspect(available);
  const eligibility = { enabled: input.enabled, ...(input.policySkip && { policySkip: input.policySkip }), available, ...input.eligibility(context) };
  const candidate: AutoRoutingCandidate<P, C, M, V> = {
    provider: input.provider, ...eligibility, context,
    quota: null, refusalReason: autoCandidateRefusal(eligibility), mapping: null, value: null,
  };
  if (candidate.refusalReason) return candidate;
  candidate.mapping = await input.resolve(context);
  if (!candidate.mapping) return { ...candidate, refusalReason: 'no_valid_mapping' };
  const reading = await input.readQuota(candidate.mapping, context);
  return { ...candidate, ...reading };
}

export function autoQuotaRefusal(quota: Pick<QuotaView, 'state'>): 'quota_exhausted' | 'quota_near_limit' | null {
  return quota.state === 'exhausted' ? 'quota_exhausted' : quota.state === 'near_limit' ? 'quota_near_limit' : null;
}
