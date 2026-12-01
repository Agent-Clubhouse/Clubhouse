import { expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

// Deliberately omit every helper-only native export, as unrelated Annex consumers may do.
vi.mock('./project-store', () => ({}));
vi.mock('./agent-config', () => ({}));
const effects = vi.hoisted(() => ({ apply: vi.fn(), flush: vi.fn() }));
vi.mock('./managed-agents/agents', () => ({ applyManagedSettings: effects.apply }));
import { annexAgentHelperTemplates, createAgentHelperTemplateHost, type AgentHelperTemplateHostDeps } from './annex-agent-helper-template-host';

it('imports and constructs the unused helper route without resolving native exports', () => {
  expect(annexAgentHelperTemplates.read).toBeTypeOf('function');
  expect(createAgentHelperTemplateHost().prepare).toBeTypeOf('function');
  expect(effects.apply).not.toHaveBeenCalled();
  expect(effects.flush).not.toHaveBeenCalled();
});

it('refuses a used missing project-generation dependency before any effect', async () => {
  await expect(createAgentHelperTemplateHost().prepare({ projectId: 'project', agentId: 'agent' }, () => {}))
    .rejects.toThrow('projectRegistryMutationState');
  expect(effects.apply).not.toHaveBeenCalled();
  expect(effects.flush).not.toHaveBeenCalled();
});

it('refuses a used missing acceptance subscription before the native apply or flush', async () => {
  const agent = { id: 'agent', name: 'Agent', createdAt: 'original', managed: { version: 1, blocks: [], skills: [], mcps: [] } } as DurableAgentConfig;
  const close = vi.fn(async () => {});
  const deps: Partial<AgentHelperTemplateHostDeps> = {
    generation: () => ({ generation: 0, pending: false }),
    projects: async () => ({ readable: true, projects: [{ id: 'project', name: 'Project', path: '/inert/project' }] } as Awaited<ReturnType<AgentHelperTemplateHostDeps['projects']>>),
    primary: async () => ({ readable: true, agents: [agent] }),
    cached: () => structuredClone(agent),
    witness: () => ({ current: () => true }),
    registration: async () => ({ isCurrent: () => true, close }),
    namespace: async () => 'inert-root',
    templates: async () => [{ id: 'default', name: 'Default' }],
    defaultTemplate: async () => 'default',
    flush: effects.flush,
  };
  const prepared = await createAgentHelperTemplateHost(deps).prepare({ projectId: 'project', agentId: 'agent' }, () => {});
  try {
    await expect(prepared.apply('default', () => {})).rejects.toThrow('onAgentConfigChanged');
    expect(effects.apply).not.toHaveBeenCalled();
    expect(effects.flush).not.toHaveBeenCalled();
  } finally { await prepared.close(); }
  expect(close).toHaveBeenCalledTimes(1);
});
