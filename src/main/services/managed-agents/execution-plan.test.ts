import { describe, expect, it } from 'vitest';
import { canonicalInventory, canonicalExecutionPlan } from './execution-plan';
import { planManagedPluginProjection, type CanonicalProjectionInput, type LoadedPluginBundle } from './projection';
import { hookInput } from './__fixtures__/plugin-hooks';
import { canonicalHash } from '../asset-catalog/canonical-hash';

function projectionInput(): CanonicalProjectionInput {
  const input = hookInput();
  const pin = { key: 'guard', kind: 'hook' as const, assetId: 'guard-child', revision: 1, sha256: canonicalHash(input.hook) };
  const bundle: LoadedPluginBundle = { id: 'plugin', revision: 1, name: 'Plugin',
    payload: { schemaVersion: 1, scope: { kind: 'app' }, description: '', constituents: [pin], inventoryFiles: [...input.inventory],
      bundleSha256: canonicalHash('bundle'), provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'source', manifestSha256: canonicalHash('manifest'), sourceSnapshotSha256: canonicalHash('snapshot') } },
    children: [{ constituent: pin, kind: 'hook', name: 'Guard', payload: input.hook }] };
  return { standaloneBlocks: [], standaloneSkills: [], standaloneMcps: [], selections: [{ id: 'plugin', enabled: true, excludedConstituents: ['guard'] }],
    loadedPlugins: new Map([['plugin', bundle]]), target: input.target };
}
describe('one domain-separated complete execution plan', () => {
  it('uses the same object in the projection and public preview receipt', () => {
    const input = projectionInput(), preview = planManagedPluginProjection(input);
    expect(preview.executionPlanDigest).toBe(preview.summary.executionPlanDigest);
    expect(Object.isFrozen(preview.executionPlanDigest)).toBe(true);
    expect(planManagedPluginProjection(input).executionPlanDigest).toEqual(preview.executionPlanDigest);
  });
  it('covers the files of every selected plugin', () => {
    const input = projectionInput(), first = input.loadedPlugins.get('plugin') as LoadedPluginBundle;
    const other: LoadedPluginBundle = { ...first, id: 'other', name: 'Other', payload: { ...first.payload, inventoryFiles: [{ path: 'data.json', content: 'first' }] } };
    const loadedPlugins = new Map(input.loadedPlugins); loadedPlugins.set('other', other);
    const both = { ...input, loadedPlugins, selections: [...input.selections, { id: 'other', enabled: true, excludedConstituents: ['guard'] }] };
    const planned = planManagedPluginProjection(both);
    other.payload.inventoryFiles[0].content = 'changed support configuration';
    const changed = planManagedPluginProjection(both);
    expect(changed.executionPlanDigest).not.toEqual(planned.executionPlanDigest);
  });
  it('includes non-executable data bytes, modes, exclusions and source IO fields', () => {
    const input = projectionInput(), original = planManagedPluginProjection(input).executionPlanDigest;
    const bundle = input.loadedPlugins.get('plugin') as LoadedPluginBundle;
    bundle.payload.inventoryFiles[1] = { ...bundle.payload.inventoryFiles[1], content: '{"deny":true}' };
    expect(planManagedPluginProjection(input).executionPlanDigest).not.toEqual(original);
    const mode = planManagedPluginProjection(input).executionPlanDigest;
    bundle.payload.inventoryFiles[1] = { ...bundle.payload.inventoryFiles[1], executable: true };
    expect(planManagedPluginProjection(input).executionPlanDigest).not.toEqual(mode);
    expect(planManagedPluginProjection({ ...projectionInput(), selections: [{ id: 'plugin', enabled: false, excludedConstituents: [] }] }).executionPlanDigest).not.toEqual(original);
  });
  it('covers every bundled MCP field even though all installation routes remain disabled', () => {
    const input = projectionInput(), bundle = input.loadedPlugins.get('plugin') as LoadedPluginBundle;
    const definition = { serverKey: 'search', transport: 'http' as const, url: 'https://service.example/mcp', envVars: ['EXTERNAL'] };
    const pin = { key: 'mcp', kind: 'mcp' as const, assetId: 'mcp-child', revision: 1, sha256: canonicalHash(definition) };
    bundle.payload.constituents.push(pin); bundle.children.push({ constituent: pin, kind: 'mcp', name: 'Search', payload: definition });
    input.selections[0].excludedConstituents.push('mcp');
    const before = planManagedPluginProjection(input).executionPlanDigest;
    const changed = { ...definition, url: 'https://changed.example/mcp', envVars: ['OTHER'] };
    bundle.children[1] = { constituent: pin, kind: 'mcp', name: 'Search', payload: changed };
    const after = planManagedPluginProjection(input);
    expect(after.executionPlanDigest).not.toEqual(before); expect(after.mcps).toEqual([]);
    expect(after.summary.inertConstituents.find(item => item.kind === 'mcp')!.reason).toBe('bundled_mcp_disabled');
  });
  it('preserves identical bytes across cosmetic re-import while copies need a distinct identity', () => {
    const input = projectionInput(), before = planManagedPluginProjection(input).executionPlanDigest;
    const bundle = input.loadedPlugins.get('plugin') as LoadedPluginBundle;
    bundle.revision++; bundle.payload.provenance.sourceKey = 'changed-cosmetic-source';
    expect(planManagedPluginProjection(input).executionPlanDigest).toEqual(before);
    bundle.id = 'copy';
    expect(planManagedPluginProjection({ ...input, loadedPlugins: new Map([['copy', bundle]]), selections: [{ ...input.selections[0], id: 'copy' }] }).executionPlanDigest).not.toEqual(before);
  });
  it('hashes decoded content consistently and refuses collisions or noncanonical encodings', () => {
    expect(canonicalInventory([{ path: 'data', encoding: 'utf8', content: 'hello' }])).toEqual(canonicalInventory([{ path: 'data', encoding: 'base64', content: 'aGVsbG8=' }]));
    expect(() => canonicalInventory([{ path: 'data', encoding: 'base64', content: 'aGVsbG8' }])).toThrow('canonical');
    expect(() => canonicalInventory([{ path: 'DATA', content: 'a' }, { path: 'data', content: 'b' }])).toThrow('colliding');
  });
  it('never confuses a content hash with the execution-plan domain', () => {
    const preimage: Parameters<typeof canonicalExecutionPlan>[0] = { target: {}, selections: [], plugins: [], standalone: {}, projection: {}, composition: {}, nativeIsolation: {} };
    expect(canonicalExecutionPlan(preimage).sha256).not.toBe(canonicalHash(preimage));
  });
  // An agent's saved CLI switch holds a digest over the whole plan, so a changed plan here stops that agent's next start.
  it.each([
    ['codex-cli', 'cfd69f4fce9db6a9a533c2d1a62928f8d24cd406cbe685ad72a5c00e4833c10b'],
    ['claude-code', '36e1cdf8e40bd55e707f77241c6850126a771392f2c15030e70ae5428c11cef6'],
  ])('keeps the plan of a setup without plugins as it was on %s', (provider, sha256) => {
    const { summary } = planManagedPluginProjection({
      standaloneBlocks: [{ id: 'block-1', name: 'Tone', builtin: false, revision: 2, content: 'Be brief.' }], standaloneSkills: [],
      standaloneMcps: [{ id: 'mcp-1', name: 'Search', builtin: false, revision: 1, droppedEnvValues: [],
        content: { kind: 'mcp', serverKey: 'search', transport: 'stdio', command: 'serve', envVars: ['TOKEN'] } }],
      selections: [], loadedPlugins: new Map(), target: { provider, runtime: 'terminal', platform: 'darwin' },
    });
    expect(summary.executionPlanDigest.sha256).toBe(sha256);
    expect(Object.keys(summary)).toEqual(['target', 'executionPlanDigest', 'blocked', 'reasons', 'plugins', 'constituents', 'inertConstituents',
      'antigravityBudget', 'instructionOrder', 'hooks']);
    expect(summary.hooks).toEqual([]);
  });
});
