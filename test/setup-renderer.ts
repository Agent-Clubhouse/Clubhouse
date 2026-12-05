import '@testing-library/jest-dom/vitest';
import { beforeEach, vi } from 'vitest';
import { createBridgeMock } from './bridge-mock';

// jsdom has no layout engine. ProseMirror's selection scrolling can measure
// text ranges during a keydown flush; supply empty geometry only when absent.
for (const prototype of [Range.prototype, Text.prototype]) {
  if (!('getClientRects' in prototype)) {
    Object.defineProperty(prototype, 'getClientRects', {
      configurable: true,
      value: () => Object.assign([], { item: () => null }),
    });
  }
  if (!('getBoundingClientRect' in prototype)) {
    Object.defineProperty(prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(),
    });
  }
}

// jsdom doesn't have ResizeObserver — provide a no-op polyfill for tests
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as any;
}

// jsdom doesn't implement scrollIntoView — provide a no-op polyfill
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = function () {};
}


// The preload bridge stand-in. test/bridge-mock.ts is type-checked against the real bridge
// (tsconfig.test-setup.json), so drift fails `npm run typecheck`.
vi.stubGlobal('clubhouse', createBridgeMock());
// A fresh stand-in for every test, so an assignment one test makes doesn't leak into the next.
beforeEach(() => {
  vi.stubGlobal('clubhouse', createBridgeMock());
});
