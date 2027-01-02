import { describe, expect, it, vi } from 'vitest';
import { throwingExports } from './throwing-module';

describe('throwingExports', () => {
  it('wraps every real function export in a throwing vi.fn naming <moduleName>.<name>', () => {
    class ExampleService {}
    const original = {
      alpha: () => 'a',
      beta: async () => 'b',
      default: () => 'default',
      ExampleService,
    };

    const mocked = throwingExports(original, 'example-mod');

    expect(Object.keys(mocked).sort()).toEqual(Object.keys(original).sort());
    expect(vi.isMockFunction(mocked.alpha)).toBe(true);
    expect(vi.isMockFunction(mocked.beta)).toBe(true);
    expect(vi.isMockFunction(mocked.default)).toBe(true);
    expect(vi.isMockFunction(mocked.ExampleService)).toBe(true);

    expect(() => mocked.alpha()).toThrow('a test reached example-mod.alpha');
    expect(() => mocked.beta()).toThrow('a test reached example-mod.beta');
    expect(() => mocked.default()).toThrow('a test reached example-mod.default');
    expect(() => new mocked.ExampleService()).toThrow('a test reached example-mod.ExampleService');
  });

  it('keeps non-function exports intact and invents no phantom keys', () => {
    const config = { retries: 3 };
    const original = {
      TAG: '[TAG]',
      LIMIT: 42,
      ENABLED: false,
      EMPTY: null,
      UNSET: undefined,
      config,
      run: () => 'ok',
    };

    const mocked = throwingExports(original, 'constants-mod');

    expect(Object.keys(mocked)).toEqual(Object.keys(original));
    expect(Object.getOwnPropertyNames(mocked)).toEqual(Object.getOwnPropertyNames(original));
    expect('__esModule' in mocked).toBe(false);
    expect('phantomKey' in mocked).toBe(false);

    expect(mocked.TAG).toBe('[TAG]');
    expect(mocked.LIMIT).toBe(42);
    expect(mocked.ENABLED).toBe(false);
    expect(mocked.EMPTY).toBeNull();
    expect(mocked.UNSET).toBeUndefined();
    expect(mocked.config).toBe(config);
    expect(() => mocked.run()).toThrow('a test reached constants-mod.run');
  });

  it('preserves enumerable and non-enumerable __esModule when present', () => {
    const enumerable = throwingExports({ __esModule: true, action: () => {} }, 'cjs-enum');
    expect(enumerable.__esModule).toBe(true);
    expect(Object.getOwnPropertyDescriptor(enumerable, '__esModule')?.enumerable).toBe(true);
    expect(Object.keys(enumerable)).toEqual(['__esModule', 'action']);
    expect(() => enumerable.action()).toThrow('a test reached cjs-enum.action');

    const nonEnumSource: Record<string, unknown> = { action: () => {} };
    Object.defineProperty(nonEnumSource, '__esModule', { value: true, enumerable: false });
    const nonEnumerable = throwingExports(nonEnumSource, 'cjs-non-enum');
    expect(nonEnumerable.__esModule).toBe(true);
    expect(Object.getOwnPropertyDescriptor(nonEnumerable, '__esModule')?.enumerable).toBe(false);
    expect(Object.keys(nonEnumerable)).toEqual(['action']);
    expect(() => (nonEnumerable.action as () => void)()).toThrow('a test reached cjs-non-enum.action');
  });

  it('works on null-prototype module namespace objects and stays armed across mock resets', async () => {
    const realModule = await import('./deferred');
    const mocked = throwingExports(realModule, './deferred');

    expect(Object.keys(mocked)).toEqual(Object.keys(realModule));
    for (const name of Object.keys(realModule)) {
      const value = (mocked as Record<string, unknown>)[name];
      if (typeof value === 'function') {
        expect(() => (value as () => unknown)()).toThrow(`a test reached ./deferred.${name}`);
      }
    }

    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.restoreAllMocks();

    expect(() => mocked.deferred()).toThrow('a test reached ./deferred.deferred');
  });
});
