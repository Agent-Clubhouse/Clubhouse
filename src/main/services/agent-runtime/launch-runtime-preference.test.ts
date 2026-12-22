import { expect, it, vi } from 'vitest';
import type { ChatRuntimeSettings } from '../../../shared/chat';
import { CHAT_DRIVER_PREFERENCE_CASES, RUNTIME_PREFERENCE_CASES } from '../dispatcher/__fixtures__/runtime-preference-cases';
import { resolveLaunchRuntimePreference } from './launch-runtime-preference';

const prefs = vi.hoisted(() => ({ enabled: true, providerRuntime: {} as ChatRuntimeSettings, reads: 0 }));
vi.mock('../chat-runtime-settings', () => ({
  isChatEnabled: () => prefs.enabled,
  getSettings: () => { prefs.reads++; return prefs.providerRuntime; },
}));

it.each([...RUNTIME_PREFERENCE_CASES, ...CHAT_DRIVER_PREFERENCE_CASES])('gives the exact shape: $name', (c) => {
  Object.assign(prefs, { enabled: c.chatEnabled, providerRuntime: c.providerRuntime, reads: 0 });
  const runtime = resolveLaunchRuntimePreference(c.provider, c.runtimeMode);
  // As JSON too: callers hash it, so key order counts. Strict, so `driver: undefined` fails.
  const expected = c.driver ? { mode: c.mode, driver: c.driver } : { mode: c.mode };
  expect(runtime).toStrictEqual(expected);
  expect(JSON.stringify(runtime)).toBe(JSON.stringify(expected));
  expect(prefs.reads).toBe(c.chatEnabled ? 1 : 0); // The saved choices aren't read with Chat off.
});
