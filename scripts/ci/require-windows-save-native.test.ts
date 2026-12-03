import { expect, it, vi } from 'vitest';
import { requireWindowsSavePrimitiveBinding, WINDOWS_SAVE_PRIMITIVE_FUNCTIONS, WINDOWS_SAVE_NATIVE_FUNCTIONS, requireWindowsSaveBinding, requireWindowsSaveSyscalls } from './require-windows-save-native';
import { nativeWindowsSyscalls } from '../../src/main/services/windows-staged-file-io';
import { loadNativeFileSaveBinding } from '../../src/main/services/native-file-save-binding';
vi.mock('../../src/main/services/native-file-save-binding', () => ({ loadNativeFileSaveBinding: vi.fn() }));
const binding = (windows: Record<string, unknown>) => ({ available: true, backendReady: true, apiVersion: 1, platform: 'win32', compiledModuleAbi: 139, windows });
function adapter(windows: Record<string, unknown>) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32'); vi.mocked(loadNativeFileSaveBinding).mockReturnValue(binding(windows)); return nativeWindowsSyscalls();
}
it('rejects a truthy incomplete namespace and fails the required suite rather than skipping', () => {
  expect(adapter({})).toBeUndefined(); expect(() => requireWindowsSaveBinding(binding({}), 'win32')).toThrow('unavailable or incomplete');
  expect(() => requireWindowsSaveSyscalls(undefined)).toThrow('unavailable or incomplete');
});
it.each(WINDOWS_SAVE_NATIVE_FUNCTIONS)('requires %s in both preflight and the actual adapter', name => {
  const namespace = Object.fromEntries(WINDOWS_SAVE_NATIVE_FUNCTIONS.map(key => [key, vi.fn()])); delete namespace[name];
  expect(adapter(namespace)).toBeUndefined(); expect(() => requireWindowsSaveBinding(binding(namespace), 'win32')).toThrow('unavailable or incomplete');
});
it('allows a complete binding and adapter', () => {
  const namespace = Object.fromEntries(WINDOWS_SAVE_NATIVE_FUNCTIONS.map(key => [key, vi.fn()]));
  expect(() => requireWindowsSaveBinding(binding(namespace), 'win32')).not.toThrow(); expect(() => requireWindowsSaveSyscalls(adapter(namespace))).not.toThrow();
});

it('keeps an unready binding unavailable to production while requiring the complete primitive set', () => {
  const namespace = Object.fromEntries(WINDOWS_SAVE_NATIVE_FUNCTIONS.map(key => [key, vi.fn()]));
  const unready = { ...binding(namespace), backendReady: false };
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32'); vi.mocked(loadNativeFileSaveBinding).mockReturnValue(unready);
  expect(nativeWindowsSyscalls()).toBeUndefined(); expect(() => requireWindowsSaveBinding(unready, 'win32')).toThrow('not built');
  expect(() => requireWindowsSavePrimitiveBinding(unready, 'win32')).not.toThrow();
  for (const name of WINDOWS_SAVE_PRIMITIVE_FUNCTIONS) {
    const incomplete = { ...namespace }; delete incomplete[name];
    expect(() => requireWindowsSavePrimitiveBinding({ ...unready, windows: incomplete }, 'win32')).toThrow('unavailable or incomplete');
  }
});
