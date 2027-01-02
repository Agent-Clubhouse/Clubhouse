import { vi } from 'vitest';

/**
 * Builds a mock module from `mod`'s real export names where every function
 * export is a `vi.fn` throwing `a test reached ${moduleName}.${name}`.
 * Non-function exports are kept as-is, `__esModule` is preserved only when
 * present on `mod`, and no keys absent from `mod` are invented.
 */
export function throwingExports<T extends Record<string, unknown>>(
  mod: T,
  moduleName: string,
): T {
  const result: Record<string, unknown> = {};

  const esModule = Object.getOwnPropertyDescriptor(mod, '__esModule');
  if (esModule) {
    Object.defineProperty(result, '__esModule', {
      value: mod.__esModule,
      enumerable: esModule.enumerable,
      configurable: true,
      writable: true,
    });
  }

  for (const name of Object.keys(mod)) {
    if (name === '__esModule') continue;
    const value = mod[name];
    if (typeof value === 'function') {
      result[name] = vi.fn(function throwingExport(): never {
        throw new Error(`a test reached ${moduleName}.${name}`);
      });
    } else {
      result[name] = value;
    }
  }

  return result as T;
}
