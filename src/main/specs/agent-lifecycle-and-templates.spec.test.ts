import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { lifecycle, templates } from '../../../specs/fixtures/agent-lifecycle-and-templates.json';
import type { AccessLevel } from '../../shared/agent-access';
import { codexLevelSettings } from '../../shared/codex-policy-settings';
import type { ExecutionPolicy } from '../../shared/execution-policy';
import type { ManagedTemplate, ManagedTemplateSettings } from '../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../shared/types';
import { getDurableConfig, peekDurableConfigs } from '../services/agent-config-queries';
import { ownsAgentBranch } from '../services/agent-git';
import { spawnAgent } from '../services/agent-system';
import { accessAbove } from '../services/clubhouse-mcp/access-ceiling';
import { startQuickAgent } from '../services/quick-agent-service';
import { requiredTemplateConsumerPolicy } from '../services/managed-agents/template-consumer-policy';
import { diffTemplates, pushSettings } from '../services/managed-agents/template-push';

vi.mock('../services/agent-system', () => ({ spawnAgent: vi.fn(), isHeadlessAgent: vi.fn() }));
vi.mock('../services/agent-runtime', () => ({ isChatAgent: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/agent-grants-store', () => ({ getAgentGrantChanges: vi.fn() }));

it.each([
  { feature: 'agent-lifecycle', fixtures: lifecycle },
  { feature: 'agent-templates-and-policy', fixtures: templates },
])('binds each fixture to a scenario in $feature', ({ feature, fixtures }) => {
  const source = readFileSync(new URL(`../../../specs/${feature}.feature`, import.meta.url), 'utf8');
  const titles = [...source.matchAll(/^ {2}Scenario: (.+)$/gm)].map((match) => match[1]);
  for (const { scenario } of Object.values(fixtures)) expect(titles.filter((title) => title === scenario)).toHaveLength(1);
});

it(lifecycle.backup.scenario, async () => {
  const { primary, agent, expectedError } = lifecycle.backup;
  const project = await mkdtemp(join(tmpdir(), 'clubhouse-agent-spec-'));
  try {
    const settings = join(project, '.clubhouse', 'agents.json');
    const backup = settings + '.bak';
    const saved = JSON.stringify([agent]);
    await mkdir(join(project, '.clubhouse'));
    await writeFile(settings, primary);
    await writeFile(backup, saved);

    expect(await peekDurableConfigs(project)).toEqual([agent]);
    await expect(getDurableConfig(project, agent.id, { forLaunch: true })).rejects.toThrow(expectedError);
    expect(await readFile(settings, 'utf8')).toBe(primary);
    expect(await readFile(backup, 'utf8')).toBe(saved);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it(lifecycle.standby.scenario, () => {
  const { name, branch, branchOwned, expectedOwned } = lifecycle.standby;
  const worktree = { branch, worktreePath: join('project', '.clubhouse', 'agents', name) };
  expect(ownsAgentBranch({ ...worktree, branchOwned })).toBe(expectedOwned);
  expect(ownsAgentBranch({ ...worktree, branchOwned: true })).toBe(true);
});

it(lifecycle.quick.scenario, async () => {
  const { project: id, name, prompt, provider, expectedStatus } = lifecycle.quick;
  const directory = await mkdtemp(join(tmpdir(), 'clubhouse-quick-spec-'));
  try {
    const started = await startQuickAgent({ project: { id, path: directory }, name, prompt, orchestrator: provider });
    expect(started).toMatchObject({ name, kind: 'quick', status: expectedStatus, projectId: id });
    expect(spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: started.id, kind: 'quick', cwd: directory, projectPath: directory, mission: prompt,
    }));
    expect(await peekDurableConfigs(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it(templates.independentPolicy.scenario, () => {
  const { access, initial, edited, expectedInitial, expectedEdited } = templates.independentPolicy;
  expect(codexLevelSettings(access as AccessLevel, initial as ExecutionPolicy)).toEqual(expectedInitial);
  expect(codexLevelSettings(access as AccessLevel, edited as ExecutionPolicy)).toEqual(expectedEdited);
});

const setup: ManagedTemplate['setup'] = { blocks: [], skills: [], mcps: [] };

function templatePatch(agent: DurableAgentConfig, before: ManagedTemplateSettings, after: ManagedTemplateSettings) {
  const diff = diffTemplates({ setup, settings: before }, { setup, settings: after }, (id) => id);
  return pushSettings(agent, before, after, diff);
}

function canApply(caller: AccessLevel, agent: DurableAgentConfig, patch: ManagedTemplateSettings, retainedAccess: AccessLevel) {
  const required = requiredTemplateConsumerPolicy(agent, patch, patch.access ?? retainedAccess);
  return !accessAbove(required, caller);
}

it(templates.retainedAccess.scenario, () => {
  const { caller, before, after, consumerAccess, expectedPatch, expectedAllowed } = templates.retainedAccess;
  const outcomes = consumerAccess.map((access) => {
    const agent: DurableAgentConfig = { ...lifecycle.backup.agent, access: access as AccessLevel, approvalPolicy: 'untrusted' };
    const patch = templatePatch(agent, before as ManagedTemplateSettings, after as ManagedTemplateSettings);
    expect(patch).toEqual(expectedPatch);
    return canApply(caller as AccessLevel, agent, patch, access as AccessLevel);
  });
  expect(outcomes).toEqual(expectedAllowed);
});

it(templates.retainedApproval.scenario, () => {
  const { caller, before, after, consumer, expectedPatch, expectedRequired } = templates.retainedApproval;
  const agent = { ...lifecycle.backup.agent, ...consumer } as DurableAgentConfig;
  const patch = templatePatch(agent, before as ManagedTemplateSettings, after as ManagedTemplateSettings);
  expect(patch).toEqual(expectedPatch);
  expect(requiredTemplateConsumerPolicy(agent, patch, consumer.access as AccessLevel)).toBe(expectedRequired);
  expect(canApply(caller as AccessLevel, agent, patch, consumer.access as AccessLevel)).toBe(false);
});

it(templates.resetApproval.scenario, () => {
  const { callers, before, after, consumer, expectedPatch, expectedAllowed } = templates.resetApproval;
  const agent = { ...lifecycle.backup.agent, ...consumer } as DurableAgentConfig;
  const patch = templatePatch(agent, before as ManagedTemplateSettings, after as ManagedTemplateSettings);
  expect(patch).toEqual(expectedPatch);
  expect(callers.map((caller) => canApply(caller as AccessLevel, agent, patch, consumer.access as AccessLevel))).toEqual(expectedAllowed);
});
