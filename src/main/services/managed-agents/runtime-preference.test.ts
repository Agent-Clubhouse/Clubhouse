import * as os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRuntimeSettings } from '../../../shared/chat';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { RUNTIME_PREFERENCE_CASES, type RuntimePreferenceCase } from '../dispatcher/__fixtures__/runtime-preference-cases';
import { resolveManagedRuntimePreference } from './runtime-preference';

const prefs = vi.hoisted(() => ({ enabled: true, providerRuntime: {} as ChatRuntimeSettings, reads: 0 }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../chat-runtime-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../chat-runtime-settings')>(),
  isChatEnabled: () => prefs.enabled,
  getSettings: () => { prefs.reads++; return prefs.providerRuntime; },
}));

const PROVIDERS = [...new Set(RUNTIME_PREFERENCE_CASES.map((c) => c.provider))];
const casesFor = (provider: string) => RUNTIME_PREFERENCE_CASES.filter((c) => c.provider === provider);
/** The exact object: no `driver` key when there is none. */
const expected = (c: RuntimePreferenceCase) => (c.driver ? { mode: c.mode, driver: c.driver } : { mode: c.mode });

function use(enabled: boolean, providerRuntime: ChatRuntimeSettings): void {
  prefs.enabled = enabled; prefs.providerRuntime = providerRuntime; prefs.reads = 0;
}
beforeEach(() => use(true, {}));

describe('resolveManagedRuntimePreference (#5462)', () => {
  it.each(PROVIDERS)('keeps the exact shape and hash for every preference on %s', (provider) => {
    const cases = casesFor(provider);
    expect(cases).toHaveLength(24);
    for (const c of cases) {
      use(c.chatEnabled, c.providerRuntime);
      const runtime = resolveManagedRuntimePreference(provider, c.runtimeMode);
      // Strict: `driver: undefined` would fail here, though canonicalHash drops it.
      expect(runtime, c.name).toStrictEqual(expected(c));
      expect(JSON.stringify(runtime), c.name).toBe(JSON.stringify(expected(c)));
      expect(canonicalHash(runtime), c.name).toBe(canonicalHash(expected(c)));
      expect(prefs.reads, c.name).toBe(c.chatEnabled ? 1 : 0);
    }
  });

  it('keeps a saved driver with Chat, and defaults a CLI with no setting to Chat', () => {
    use(true, { 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } });
    expect(resolveManagedRuntimePreference('claude-code')).toStrictEqual({ mode: 'chat', driver: 'claude_agent_sdk' });
    expect(resolveManagedRuntimePreference('another-cli')).toStrictEqual({ mode: 'chat' });
  });
});
