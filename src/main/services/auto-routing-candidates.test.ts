import { describe, expect, it, vi } from 'vitest';
import { AUTO_CANDIDATE_PROVIDERS } from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { autoCandidateProviders, collectAutoCandidates, probeAutoAvailability } from './auto-routing-candidates';

describe('shared Auto candidate collection', () => {
  it('preserves the routers’ default provider set and experimental lookup count', () => {
    for (const registered of [false, true]) {
      const oldLookup = vi.fn((_provider: string) => registered);
      const lookup = vi.fn((_provider: string) => registered);
      const expected = AUTO_CANDIDATE_PROVIDERS.filter((p) => !providerDescriptor(p)?.experimental || !!oldLookup(p));
      expect(autoCandidateProviders(lookup)).toEqual(expected);
      expect(lookup.mock.calls).toEqual(oldLookup.mock.calls);
    }
  });

  it('retains input order, candidate metadata and quota identity without extra collection calls', async () => {
    const quota = { state: 'unknown', unknownReason: 'not_read' };
    const providers = ['codex-cli', 'claude-code'];
    const collect = vi.fn(async (provider: string) => ({ provider, available: true, runtime: 'chat', model: 'mapped', quota }));
    const candidates = await collectAutoCandidates(providers, collect);
    expect(candidates.map((candidate) => candidate.provider)).toEqual(providers);
    expect(candidates.every((candidate) => candidate.quota === quota)).toBe(true);
    expect(collect.mock.calls).toEqual(providers.map((provider) => [provider]));
  });

  it.each([true, false])('makes exactly one availability probe for available=%s', async (available) => {
    const checkAvailability = vi.fn(async () => ({ available }));
    const lookup = vi.fn(() => ({ checkAvailability }));
    expect(await probeAutoAvailability(lookup)).toBe(available);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(checkAvailability).toHaveBeenCalledTimes(1);
  });

  it('does not probe missing providers and reports probe exceptions only to the supplied observer', async () => {
    const onError = vi.fn();
    expect(await probeAutoAvailability(() => undefined, onError)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    const error = new Error('unavailable');
    const checkAvailability = vi.fn(async (): Promise<{ available: boolean }> => { throw error; });
    expect(await probeAutoAvailability(() => ({ checkAvailability }), onError)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
    expect(checkAvailability).toHaveBeenCalledTimes(1);
    expect(await probeAutoAvailability(() => { throw error; })).toBe(false);
  });
});
