import { describe, expect, it, vi } from 'vitest';
import { loadNativeFileSaveBinding, nativeFileSaveRuntime } from './native-file-save-binding';

describe('optional native large-save binding admission', () => {
  it.each(['darwin', 'freebsd'])('never loads or builds on %s', platform => {
    const load = vi.fn(); expect(loadNativeFileSaveBinding(platform, load)).toBeUndefined(); expect(load).not.toHaveBeenCalled();
  });
  it.each(['linux', 'win32'])('does not throw when an ignored install or missing binary is encountered on %s', platform => {
    expect(loadNativeFileSaveBinding(platform, () => { throw new Error('sensitive loader diagnostic'); })).toBeUndefined();
  });
  it.each(['linux', 'win32'])('validates the native identity without treating a foundation binary as a ready backend on %s', platform => {
    const binding = { available: true, apiVersion: 1, platform, compiledModuleAbi: 139, backendReady: false };
    expect(loadNativeFileSaveBinding(platform, () => binding)).toBe(binding);
    for (const invalid of [{ ...binding, available: false }, { ...binding, platform: 'other' }, { ...binding, apiVersion: 2 }, { ...binding, compiledModuleAbi: -1 }, { ...binding, backendReady: undefined }]) expect(loadNativeFileSaveBinding(platform, () => invalid)).toBeUndefined();
  });
  it('exposes only bounded startup evidence', () => {
    expect(typeof nativeFileSaveRuntime().loaded).toBe('boolean');
    expect(typeof nativeFileSaveRuntime().backendReady).toBe('boolean');
    expect(Object.keys(nativeFileSaveRuntime()).every(key => ['loaded', 'apiVersion', 'compiledModuleAbi', 'backendReady'].includes(key))).toBe(true);
  });
});
