import { describe, expect, it, vi } from 'vitest';
import { LINUX_SAVE_NATIVE_FUNCTIONS, requireLinuxSaveBinding, requireLinuxSaveSyscalls } from './require-linux-save-native';
import { nativeLinuxSyscalls } from '../../src/main/services/linux-staged-file-io';
import { loadNativeFileSaveBinding } from '../../src/main/services/native-file-save-binding';

vi.mock('../../src/main/services/native-file-save-binding', () => ({ loadNativeFileSaveBinding: vi.fn() }));

function binding(linux: Record<string, unknown>) {
  return { available: true, backendReady: true, apiVersion: 1, platform: 'linux', compiledModuleAbi: 139, linux };
}
function namespace() { return Object.fromEntries(LINUX_SAVE_NATIVE_FUNCTIONS.map(name => [name, vi.fn()])); }
function adapter(linux: Record<string, unknown>) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  vi.mocked(loadNativeFileSaveBinding).mockReturnValue(binding(linux));
  return nativeLinuxSyscalls();
}

describe('required Linux native kernel proof admission', () => {
  it('rejects a truthy but empty namespace in both preflight and the required kernel suite', () => {
    expect(() => requireLinuxSaveBinding(binding({}), 'linux')).toThrow('unavailable or incomplete');
    expect(adapter({})).toBeUndefined();
    expect(() => requireLinuxSaveSyscalls(undefined)).toThrow('unavailable or incomplete');
  });
  it.each(LINUX_SAVE_NATIVE_FUNCTIONS)('matches nativeLinuxSyscalls when %s is missing', name => {
    const incomplete = namespace(); delete incomplete[name];
    expect(adapter(incomplete)).toBeUndefined();
    expect(() => requireLinuxSaveBinding(binding(incomplete), 'linux')).toThrow('unavailable or incomplete');
    expect(() => requireLinuxSaveSyscalls(incomplete)).toThrow('unavailable or incomplete');
  });
  it('allows the complete namespace through preflight and the actual adapter', () => {
    const complete = namespace();
    expect(() => requireLinuxSaveBinding(binding(complete), 'linux')).not.toThrow();
    expect(() => requireLinuxSaveSyscalls(adapter(complete))).not.toThrow();
  });
});
