import { beforeEach, vi } from 'vitest';
import { createBridgeMock } from './bridge-mock';

// Pure-logic renderer tests run in Node (no jsdom boot overhead), where
// `window` is absent; alias `window` to `globalThis` so `window.clubhouse` works.
if (typeof globalThis.window === 'undefined') {
  vi.stubGlobal('window', globalThis);
}

// The preload bridge stand-in. test/bridge-mock.ts is type-checked against the real bridge
// (tsconfig.test-setup.json), so drift fails `npm run typecheck`.
vi.stubGlobal('clubhouse', createBridgeMock());
// A fresh stand-in for every test, so an assignment one test makes doesn't leak into the next.
beforeEach(() => {
  vi.stubGlobal('clubhouse', createBridgeMock());
});
