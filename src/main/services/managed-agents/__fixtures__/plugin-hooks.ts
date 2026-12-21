import type { HookTupleEvidence } from '../../../orchestrators/managed-hook-contract';
import { HOOK_COMPOSITION_GENERATION, HOOK_RUNNER_GENERATION, protectedCompositionContract } from '../../../orchestrators/managed-hook-contract';
import { canonicalExecutionPlan, canonicalInventory, hookExecutionSemantics } from '../execution-plan';
import type { PluginHookInput } from '../plugin-hook-governance';

export const TEST_HOOK_EVIDENCE: HookTupleEvidence[] = [{ provider: 'claude-code', event: 'permission.request', runtime: 'terminal', platform: 'darwin',
  sourceContract: 'clubhouse', asynchronous: false, inputContract: 'closed-event-tool-name-v1', outputContract: 'decision-v1', toolDialect: 'clubhouse', toolIdentityMap: {},
  adapterGeneration: 'fixture-shim-v1', confinementGeneration: HOOK_RUNNER_GENERATION, compositionGeneration: HOOK_COMPOSITION_GENERATION,
  nativeApproval: true, mandatoryChecks: true, isolationThroughReload: true }];
export function planHook(input: PluginHookInput): PluginHookInput {
  return { ...input, digest: canonicalExecutionPlan({ target: input.target, selections: [{ id: input.pluginId, enabled: input.enabled, excluded: input.excluded }],
    plugins: { id: input.pluginId, key: input.constituentKey, inventory: canonicalInventory(input.inventory), hook: hookExecutionSemantics(input.hook) },
    standalone: {}, projection: { evidence: TEST_HOOK_EVIDENCE }, composition: protectedCompositionContract(input.target.provider),
    nativeIsolation: input.binding.nativeIsolation, admissionBinding: input.binding }) };
}
export function hookInput(): PluginHookInput {
  return planHook({ pluginId: 'plugin', constituentKey: 'guard', digest: { version: 1, algorithm: 'sha256', sha256: '0'.repeat(64) },
    binding: { host: 'host', project: 'project', incarnation: 'agent-created-1', lifecycle: 'session-1', policy: 'policy-1', authorization: 'grants-1',
      runner: 'node-pinned-sha256-v1', adapter: 'fixture-shim-v1', composition: HOOK_COMPOSITION_GENERATION, callbackChannel: 'channel-1',
      nativeIsolation: 'isolated-1', externalBindingsGeneration: 'opaque-bindings-1', cwd: 'bundle-root', env: 'empty', data: 'none', resources: 'caps-1' },
    target: { provider: 'claude-code', runtime: 'terminal', platform: 'darwin' },
    hook: { event: 'permission.request', sourceEvent: 'PermissionRequest', sourceContract: 'clubhouse', command: 'node', args: ['guard.js'],
      files: [{ path: 'guard.js', content: 'console.log(JSON.stringify({decision:"allow"}));', encoding: 'utf8' }],
      matcher: { language: 'all' }, outputContract: 'restrictive' },
    inventory: [{ path: 'guard.js', content: 'console.log(JSON.stringify({decision:"allow"}));', encoding: 'utf8' },
      { path: 'support/config.json', content: '{"deny":false}', encoding: 'utf8', executable: false }],
    enabled: true, excluded: false, current: () => {}, executionCurrent: () => {} });
}
