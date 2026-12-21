import type { HookTupleEvidence } from '../../../orchestrators/managed-hook-contract';
import { HOOK_COMPOSITION_GENERATION, HOOK_RUNNER_GENERATION } from '../../../orchestrators/managed-hook-contract';
import { canonicalHash } from '../../asset-catalog/canonical-hash';
import { planManagedPluginProjection, type LoadedPluginBundle, type StandaloneBlockInput } from '../projection';
import type { PluginHookInput } from '../plugin-hook-governance';

export const TEST_HOOK_EVIDENCE: HookTupleEvidence[] = [{ provider: 'claude-code', event: 'permission.request', runtime: 'terminal', platform: 'darwin',
  sourceContract: 'clubhouse', asynchronous: false, inputContract: 'closed-event-tool-name-v1', outputContract: 'decision-v1', toolDialect: 'clubhouse', toolIdentityMap: {},
  adapterGeneration: 'fixture-shim-v1', confinementGeneration: HOOK_RUNNER_GENERATION, compositionGeneration: HOOK_COMPOSITION_GENERATION,
  nativeApproval: true, mandatoryChecks: true, isolationThroughReload: true }];
export function planHook(input: Omit<PluginHookInput, 'finalPlan'> & { finalPlan?: PluginHookInput['finalPlan'] },
  standaloneBlocks: readonly StandaloneBlockInput[] = []): PluginHookInput {
  const constituent = { key: input.constituentKey, kind: 'hook' as const, assetId: 'guard-child', revision: 1, sha256: canonicalHash(input.hook) };
  const bundle: LoadedPluginBundle = { id: input.pluginId, name: 'Fixture', revision: 1, payload: {
    schemaVersion: 1, scope: { kind: 'app' }, description: '', constituents: [constituent], inventoryFiles: [...input.inventory],
    bundleSha256: canonicalHash(input.inventory), provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'fixture',
      manifestSha256: canonicalHash('manifest'), sourceSnapshotSha256: canonicalHash(input.inventory) } },
    children: [{ constituent, kind: 'hook', name: 'Guard', payload: input.hook }] };
  const plan = planManagedPluginProjection({ standaloneBlocks, standaloneSkills: [], standaloneMcps: [],
    selections: [{ id: input.pluginId, enabled: input.enabled, excludedConstituents: input.excluded ? [input.constituentKey] : [] }],
    loadedPlugins: new Map([[input.pluginId, bundle]]), target: input.target, admissionBinding: input.binding });
  return { ...input, digest: plan.executionPlanDigest, finalPlan: plan.hookReviewPlan };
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
