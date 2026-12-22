import { describe, expect, it } from 'vitest';
import { BUILTIN_PROVIDER_IDS, isExperimentalProvider } from '../../../shared/providers/descriptors';
import { SCRIBE_FALLBACK_PROVIDER_IDS } from './scribe-provider-routing';

describe('SCRIBE_FALLBACK_PROVIDER_IDS (#5481)', () => {
  it('holds only built-in CLI ids, each once', () => {
    for (const id of SCRIBE_FALLBACK_PROVIDER_IDS) expect(BUILTIN_PROVIDER_IDS as readonly string[]).toContain(id);
    expect(new Set(SCRIBE_FALLBACK_PROVIDER_IDS).size).toBe(SCRIBE_FALLBACK_PROVIDER_IDS.length);
  });

  it('tries Codex, then Claude, then the other stable built-ins, including copilot-cli', () => {
    expect(SCRIBE_FALLBACK_PROVIDER_IDS).toEqual(['codex-cli', 'claude-code', 'copilot-cli']);
    expect(SCRIBE_FALLBACK_PROVIDER_IDS).not.toContain('github-copilot');
  });

  it('leaves experimental providers to the user enabling them', () => {
    expect(SCRIBE_FALLBACK_PROVIDER_IDS.filter((id) => isExperimentalProvider(id))).toEqual([]);
  });
});
