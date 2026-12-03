/** Optional, host-only loader. No renderer, Annex route, or platform admission is added here. */
export interface NativeFileSaveBinding {
  apiVersion: 1; platform: 'linux' | 'win32'; compiledModuleAbi: number; backendReady: boolean; available: true;
}
export function loadNativeFileSaveBinding(platform: string = process.platform, load: () => unknown = () => require('clubhouse-file-save-native')): NativeFileSaveBinding | undefined {
  if (platform !== 'linux' && platform !== 'win32') return undefined;
  try {
    const binding = load() as NativeFileSaveBinding;
    if (binding?.available === true && binding.apiVersion === 1 && binding.platform === platform && Number.isSafeInteger(binding.compiledModuleAbi) && binding.compiledModuleAbi > 0 && typeof binding.backendReady === 'boolean') return binding;
  } catch {
    // telemetry-exempt: optional missing/incompatible native binary keeps the existing platform refusal; no loader/path diagnostics escape.
  }
  return undefined;
}
export function nativeFileSaveRuntime() {
  const binding = loadNativeFileSaveBinding();
  return binding ? { loaded: true, apiVersion: binding.apiVersion, compiledModuleAbi: binding.compiledModuleAbi, backendReady: binding.backendReady }
    : { loaded: false, backendReady: false };
}
