/** Shared, token-free candidate enumeration and binary probing.
 * Callers retain their own eligibility order, quota projection and selection policy.
 * Dependencies are supplied by the routers so their existing mock boundaries hold.
 */
import { AUTO_CANDIDATE_PROVIDERS, type AutoCandidateProvider } from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';

export function autoCandidateProviders(registered: (provider: AutoCandidateProvider) => unknown) {
  return AUTO_CANDIDATE_PROVIDERS.filter((provider) => !providerDescriptor(provider)?.experimental || !!registered(provider));
}

/** Preserve input order and concurrency, without caching or speculative probes. */
export function collectAutoCandidates<P, C>(providers: readonly P[], collect: (provider: P) => Promise<C>): Promise<C[]> {
  return Promise.all(providers.map(collect));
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
    onError?.(error);
    return false;
  }
}
