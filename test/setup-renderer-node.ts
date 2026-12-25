import { beforeEach, vi } from 'vitest';
import { createBridgeMock } from './bridge-mock';

// Pure-logic renderer tests run in Node (no jsdom boot overhead), where
// `window` is absent; define `window` as a real globalThis property so
// `vi.unstubAllGlobals()` restores it rather than wiping it to `undefined`.
if (typeof globalThis.window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    value: globalThis,
    writable: true,
    configurable: true,
  });
}

// The preload bridge stand-in. test/bridge-mock.ts is type-checked against the real bridge
// (tsconfig.test-setup.json), so drift fails `npm run typecheck`.
vi.stubGlobal('clubhouse', createBridgeMock());
// A fresh stand-in for every test, so an assignment one test makes doesn't leak into the next.
beforeEach(() => {
  vi.stubGlobal('clubhouse', createBridgeMock());
});
