import { describe, expect, it } from 'vitest';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';

describe('ManagedStartRefused', () => {
  it.each([
    ['skills_path_unsafe', 'Unsafe skills folder'],
    ['antigravity_instructions_changed', '  Instructions changed\nPlease retry.'],
    ['plugin_projection_blocked', ''],
  ] as const)('preserves the error identity, code and message for %s', (code, message) => {
    const err = new ManagedStartRefused(code, message);
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ManagedStartRefused);
    expect(err.name).toBe('ManagedStartRefused');
    expect(err.code).toBe(code);
    expect(err.message).toBe(message);
  });

  it('omits cause when the options or the cause key are absent', () => {
    const withoutOptions = new ManagedStartRefused('skills_path_unsafe', 'Unsafe');
    const emptyOptions = new ManagedStartRefused('skills_path_unsafe', 'Unsafe', {});
    for (const err of [withoutOptions, emptyOptions]) {
      expect('cause' in err).toBe(false);
      expect(err.cause).toBeUndefined();
    }
  });

  it.each([undefined, null, 0, '', false])(
    'retains an explicitly supplied cause of %o',
    (cause) => {
      const err = new ManagedStartRefused('native_input_unisolated', 'Failed', { cause });
      expect('cause' in err).toBe(true);
      expect(err.cause).toBe(cause);
    },
  );

  it('keeps the original error as the cause', () => {
    const cause = new Error('Read failed');
    const err = new ManagedStartRefused('antigravity_mcp_read_failed', 'Failed', { cause });
    expect('cause' in err).toBe(true);
    expect(err.cause).toBe(cause);
  });

  it('accepts a cause supplied by an inherited getter', () => {
    const cause = new Error('Write failed');
    class Options {
      get cause() { return cause; }
    }
    const err = new ManagedStartRefused('antigravity_delivery_incomplete', 'Failed', new Options());
    expect(err.cause).toBe(cause);
  });
});

describe('isManagedStartRefused', () => {
  it('recognizes both direct instances and subclasses', () => {
    class PluginRefusal extends ManagedStartRefused {}
    const plugin = new PluginRefusal('plugin_projection_blocked', 'Blocked');
    expect(isManagedStartRefused(new ManagedStartRefused('skills_path_unsafe', 'Unsafe'))).toBe(true);
    expect(isManagedStartRefused(plugin)).toBe(true);
    expect(plugin.name).toBe('ManagedStartRefused');
  });

  it('rejects ordinary errors and objects with matching fields', () => {
    const fields = { name: 'ManagedStartRefused', code: 'skills_path_unsafe', message: 'Unsafe' };
    expect(isManagedStartRefused(new Error('Unsafe'))).toBe(false);
    expect(isManagedStartRefused(fields)).toBe(false);
    expect(isManagedStartRefused(Object.assign(new Error(), fields))).toBe(false);
  });

  it.each([null, undefined, false, 0, 'ManagedStartRefused', 1n, Symbol('error')])(
    'rejects the primitive %s',
    (value) => {
      expect(isManagedStartRefused(value)).toBe(false);
    },
  );
});
