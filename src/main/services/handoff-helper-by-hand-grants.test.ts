/** The permissions a receiving helper gets, capped by the real shared limit (clubhouse-mcp/grant-check.ts). */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant } from '../../shared/agent-grants';
import type { GrantChange, TemplateGrant } from '../../shared/agent-grant-changes';
import type { HandoffByHandApproval } from './handoff-by-hand';

const userData = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, getPath: (name: Parameters<typeof actual.app.getPath>[0]) => (name === 'userData' && userData.dir ? userData.dir : actual.app.getPath(name)) } };
});
const state = vi.hoisted(() => ({ template: [] as unknown[], build: vi.fn(), bootstrap: vi.fn() }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyProjectWitness: () => ({ current: () => true }) }));
vi.mock('./managed-agents/agents', () => ({
  prepareManagedAgentCreation: async () => ({ settings: { access: 'ask', grants: structuredClone(state.template) }, setup: { blocks: [], skills: [], mcps: [] } }),
  createManagedAgent: state.build,
}));
vi.mock('./managed-agents', () => ({ managedAgents: () => ({ defaultHelperTemplateId: async () => 'helper-template' }) }));
vi.mock('./asset-catalog/store', () => ({ withDispatcherCatalogWrites: (_id: string, work: () => unknown) => work() }));
vi.mock('./clubhouse-mcp/dispatcher-bootstrap', () => ({ createDispatcherManagedAgent: state.bootstrap }));
vi.mock('./handoff-host', () => ({ localHandoffAgent: (agentId: string) => ({ agentId, machine: 'local' }) }));

import { updateAgentGrantChanges } from './agent-grants-store';
import { createReceivingHelperByHand } from './handoff-helper-by-hand';
import { resetAllSettingsStoresForTests } from './settings-store';

const ACTOR = 'sleeping-dispatcher';
let projectPath = '';

beforeEach(() => {
  userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-grants-'));
  resetAllSettingsStoresForTests();
  projectPath = path.join(userData.dir, 'project');
  fs.mkdirSync(projectPath);
  state.build.mockResolvedValue({ id: 'new-helper' });
  state.bootstrap.mockImplementation(async (_id, _args, _project, _grants, create) => {
    await create();
    return { content: [{ type: 'text', text: JSON.stringify({ id: 'new-helper', status: 'sleeping' }) }] };
  });
});
afterEach(() => {
  resetAllSettingsStoresForTests();
  removeTestTempDirSync(userData.dir);
  userData.dir = '';
});

/** The grants shown for approval, which are also the ones the helper is created with. */
async function received(held: Array<Omit<Grant, 'source'>>, template: TemplateGrant[], actorPath = '/dispatcher'): Promise<TemplateGrant[]> {
  state.template = template;
  const approve = vi.fn<HandoffByHandApproval>(async () => true);
  await createReceivingHelperByHand({
    agentId: ACTOR, projectPath: actorPath, owner: 'pairing', intent: { id: 'handoff' }, current: () => {}, approve,
    caller: { kind: 'agent', agentId: ACTOR, projectPath: actorPath, access: 'ask' },
    grants: held.map((g): Grant => ({ ...g, source: 'user' })),
  }, { id: 'p', path: projectPath, name: 'Project' }, 'helper');
  const shown = (approve.mock.calls[0][1].prepared as { settings: { grants: TemplateGrant[] } }).settings.grants;
  expect(state.build.mock.calls[0][3].settings.grants).toEqual(shown);
  return shown;
}

const SELF = { kind: 'self' } as const;
const ANY = { kind: 'any' } as const;

describe('the permissions of a receiving helper created by hand', () => {
  it('never passes on changing its own permissions without asking', async () => {
    const own = { action: 'grant.self.write', target: SELF } as const;
    expect(await received([{ ...own, mode: 'allow' }], [{ ...own, mode: 'allow' }])).toEqual([{ ...own, mode: 'ask' }]);
  });

  it.each(['ask', 'off'] as const)('keeps a template\'s own %s for changing its own permissions', async (mode) => {
    const own = { action: 'grant.self.write', target: SELF } as const;
    expect(await received([{ ...own, mode: 'allow' }], [{ ...own, mode }])).toEqual([{ ...own, mode }]);
  });

  it('limits managing connections by what the actor may view', async () => {
    const off: GrantChange = { action: 'connection.read', target: ANY, mode: 'off', by: 'user' };
    await updateAgentGrantChanges(ACTOR, () => ({ changes: [off] }));
    const manage = { action: 'connection.manage', target: ANY, mode: 'allow' } as const;
    expect(await received([manage], [manage])).toEqual([{ ...manage, mode: 'off' }]);
  });

  it('passes on managing and viewing connections the actor has', async () => {
    const manage = { action: 'connection.manage', target: ANY, mode: 'allow' } as const;
    const view = { action: 'connection.read', target: ANY, mode: 'allow' } as const;
    expect(await received([manage], [manage, view])).toEqual([manage, view]);
  });

  it('passes on what the actor holds, and lowers or turns off the rest', async () => {
    const template: TemplateGrant[] = [
      { action: 'agent.read', target: ANY, mode: 'allow' },
      { action: 'agent.wake', target: ANY, mode: 'allow' },
      { action: 'agent.sleep', target: ANY, mode: 'allow' },
    ];
    expect((await received([
      { action: 'agent.read', target: ANY, mode: 'allow' }, { action: 'agent.wake', target: ANY, mode: 'ask' },
    ], template)).map((g) => g.mode)).toEqual(['allow', 'ask', 'off']);
  });

  it('counts the helper\'s own project as the actor\'s only when they share it', async () => {
    const own = { action: 'project.read', target: { kind: 'project', project: 'own' }, mode: 'allow' } as const;
    expect(await received([own], [own])).toEqual([{ ...own, mode: 'off' }]);
    state.build.mockClear();
    expect(await received([own], [own], projectPath)).toEqual([own]);
  });
});
