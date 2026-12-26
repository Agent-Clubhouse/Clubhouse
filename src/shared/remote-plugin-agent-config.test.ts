import { describe, expect, it } from 'vitest';
import { isValidPluginId } from './manifest-validator';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';
import * as config from './remote-plugin-agent-config';

describe('remote plugin agent config', () => {
  it('exposes the wire limits in bytes', () => {
    expect(config.PLUGIN_AGENT_CONFIG_LIMITS).toStrictEqual({
      maxBodyBytes: 256 * 1024,
      maxContentBytes: 128 * 1024,
      maxResponseBytes: 512 * 1024,
    });
  });

  it('re-exports the shared resource validators', () => {
    expect(config.isValidPluginId).toBe(isValidPluginId);
    expect(config.isProviderSkillName).toBe(isProviderSkillName);
    expect(config.isSafeRemoteConfigId).toBe(isSafeRemoteConfigId);
  });

  it('encodes project and resource as separate path segments', () => {
    const project = 'project/a ?#%';
    const resource = 'a/b ?#%';
    const base = '/api/v1/projects/project%2Fa%20%3F%23%25';
    const encoded = 'a%2Fb%20%3F%23%25';
    expect(config.remotePluginAgentDefaultsPath(project, resource)).toBe(`${base}/plugins/${encoded}/agent-defaults`);
    expect(config.remotePluginManagedPartsPath(project, resource)).toBe(`${base}/plugins/${encoded}/managed-parts`);
    expect(config.remoteSourceSkillPath(project, resource)).toBe(`${base}/source-skills/${encoded}`);
    expect(config.remoteSourceAgentTemplatePath(project, resource)).toBe(`${base}/source-agent-templates/${encoded}`);
  });
});

// Numeric-looking IDs distinguish exact identity from coercive equality.
const projectId = '12';
const resource = '34';
const header = { version: 1, projectId };
const plugin = { ...header, pluginId: resource };

const acknowledgements = [
  { guard: config.isRemotePluginAgentDefaultsResponse, key: 'pluginId', flag: 'saved' },
  { guard: config.isRemoteSourceSkillWriteResponse, key: 'skillName', flag: 'saved' },
  { guard: config.isRemoteSourceSkillDeleteResponse, key: 'skillName', flag: 'deleted' },
  { guard: config.isRemoteSourceAgentTemplateWriteResponse, key: 'agentName', flag: 'saved' },
  { guard: config.isRemoteSourceAgentTemplateDeleteResponse, key: 'agentName', flag: 'deleted' },
];

it.each([
  ...acknowledgements.map(({ guard, key, flag }) => ({ guard, key, outcome: { [flag]: true } })),
  { guard: config.isRemotePluginManagedPartsSetResponse, key: 'pluginId', outcome: { result: { notes: ['updated'] } } },
  { guard: config.isRemotePluginManagedPartsReadResponse, key: 'pluginId', outcome: { parts: { instructions: 'help', mcpServers: ['local'] } } },
])('$guard.name requires a v1 record for the requested project and resource', ({ guard, key, outcome }) => {
  const answer = { ...header, [key]: resource, ...outcome };
  expect(guard(answer, projectId, resource)).toBe(true);
  // Keep every field valid on the array so only the record check can reject it.
  const invalid: unknown[] = [
    null, 'text', Object.assign([], answer),
    { ...answer, version: 2 }, { ...answer, version: '1' },
    { ...answer, projectId: 'other' }, { ...answer, projectId: 12 },
    { ...answer, [key]: 'other' }, { ...answer, [key]: 34 },
    { ...header, ...outcome },
  ];
  for (const wrong of invalid) {
    expect(guard(wrong, projectId, resource), JSON.stringify(wrong)).toBe(false);
  }
});

it.each(acknowledgements)('requires literal true for $key $flag', ({ guard, key, flag }) => {
  const answer = { ...header, [key]: resource };
  for (const value of [undefined, false, 1, 'true']) {
    expect(guard({ ...answer, [flag]: value }, projectId, resource)).toBe(false);
  }
  const other = flag === 'saved' ? 'deleted' : 'saved';
  expect(guard({ ...answer, [other]: true }, projectId, resource)).toBe(false);
});

describe('managed parts', () => {
  function acceptsResult(result: unknown) {
    return config.isRemotePluginManagedPartsSetResponse({ ...plugin, result }, projectId, resource);
  }

  function acceptsParts(parts: unknown) {
    return config.isRemotePluginManagedPartsReadResponse({ ...plugin, parts }, projectId, resource);
  }

  it('requires result.notes to be an array of strings, possibly empty', () => {
    expect(acceptsResult({ notes: [] })).toBe(true);
    const array = Object.assign([], { notes: ['ok'] });
    for (const result of [undefined, null, array, {}, { notes: 'ok' }, { notes: ['ok', 7] }]) {
      expect(acceptsResult(result)).toBe(false);
    }
  });

  it('allows null or string instructions, but requires the field and a list of server names', () => {
    expect(acceptsParts({ instructions: null, mcpServers: [] })).toBe(true);
    expect(acceptsParts({ instructions: '', mcpServers: ['a', 'b'] })).toBe(true);
    const array = Object.assign([], { instructions: 'help', mcpServers: ['local'] });
    for (const parts of [
      undefined, null, array, {}, { instructions: null }, { mcpServers: [] },
      { instructions: 1, mcpServers: [] }, { instructions: '', mcpServers: 'local' },
      { instructions: null, mcpServers: ['local', false] },
    ]) {
      expect(acceptsParts(parts)).toBe(false);
    }
  });
});
