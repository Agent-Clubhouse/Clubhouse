/** The saved record of helpers' granted levels (#6894), on a real file: it must outlast an app restart and never read as more than was saved. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DurableAgentConfig } from '../../shared/types';

const m = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { orchestratorAtGrant, saveHelperGrant, stoppedOrchestratorLimits } from './helper-granted-level';
import { resetAllSettingsStoresForTests } from './settings-store';

const lead = (extra: Record<string, unknown> = {}) => ({ id: 'orch-1', name: 'lead', access: 'auto', freeAgentMode: true, ...extra }) as unknown as DurableAgentConfig;
const file = () => path.join(m.root, 'helper-granted-levels.json');
/** A restart: nothing in memory, only what's on disk. */
const restart = () => resetAllSettingsStoresForTests();

describe('helper granted levels', () => {
  beforeEach(() => { m.root = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-grants-')); restart(); });
  afterEach(() => { fs.rmSync(m.root, { recursive: true, force: true }); });

  it('Given a saved grant, when the app restarts, then the stopped orchestrator counts as the granted level', async () => {
    await saveHelperGrant('helper-1', { ...orchestratorAtGrant(lead(), undefined), access: 'auto' });
    restart();
    expect(stoppedOrchestratorLimits('helper-1', lead())).toEqual({ launch: { freeAgentMode: true, permissionMode: 'auto', access: 'auto' } });
    expect(stoppedOrchestratorLimits('helper-2', lead())).toBeUndefined();
  });

  it('Given another orchestrator asks, then the grant is forgotten, on disk too', async () => {
    await saveHelperGrant('helper-1', { ...orchestratorAtGrant(lead(), undefined), access: 'auto' });
    expect(stoppedOrchestratorLimits('helper-1', lead({ id: 'orch-2' }))).toBeUndefined();
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(file(), 'utf8')).helpers).toEqual({}));
    restart();
    expect(stoppedOrchestratorLimits('helper-1', lead())).toBeUndefined();
  });

  it.each([
    ['an unknown level', { access: 'root' }],
    ['no orchestrator level', { parentSaved: undefined }],
    ['an unknown sandbox', { parentPolicy: { sandbox: 'none' } }],
    ['an unknown approval policy', { parentPolicy: { approvalPolicy: 'always' } }],
    ['a null policy', { parentPolicy: { approvalPolicy: null } }],
  ])('Given a grant with %s on disk, then it is no grant', (_what, bad) => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, helpers: { 'helper-1': { parentAgentId: 'orch-1', access: 'auto', parentSaved: 'auto', ...bad } } }));
    expect(stoppedOrchestratorLimits('helper-1', lead())).toBeUndefined();
  });

  it('Given a record file that is not JSON, then there is no grant', () => {
    fs.writeFileSync(file(), '{"version":1,"helpers":{');
    expect(stoppedOrchestratorLimits('helper-1', lead())).toBeUndefined();
  });

  it('Given a sandbox or approval policy saved on the stopped orchestrator, then it can only tighten', async () => {
    await saveHelperGrant('helper-1', {
      ...orchestratorAtGrant(lead(), { freeAgentMode: true, permissionMode: 'auto', sandbox: 'workspace-write', approvalPolicy: 'on-request' }),
      access: 'auto',
    });
    expect(stoppedOrchestratorLimits('helper-1', lead({ sandbox: 'read-only', approvalPolicy: 'untrusted' }))?.policy)
      .toEqual({ sandbox: 'read-only', approvalPolicy: 'untrusted' });
    expect(stoppedOrchestratorLimits('helper-1', lead({ sandbox: 'danger-full-access', approvalPolicy: 'never' }))?.policy)
      .toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(stoppedOrchestratorLimits('helper-1', lead())?.policy).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  });

  it.each([
    ['was lowered in Settings while it ran', 'ask', 'auto', 'ask'],
    ['ran raised from the chat menu', 'ask', 'ask', 'auto'],
  ] as const)('Given the orchestrator %s, when it stops, then only a real lowering lowers the helper', async (_what, savedAccess, started, expected) => {
    const saved = lead({ access: savedAccess, freeAgentMode: false });
    await saveHelperGrant('helper-1', { ...orchestratorAtGrant(saved, { freeAgentMode: started === 'auto', permissionMode: 'auto', access: started }), access: 'auto' });
    expect(stoppedOrchestratorLimits('helper-1', saved)?.launch.access).toBe(expected);
  });

  it('Given a failed save, then the start goes on and no grant is made up', async () => {
    fs.mkdirSync(file());
    await expect(saveHelperGrant('helper-1', { ...orchestratorAtGrant(lead(), undefined), access: 'auto' })).resolves.toBeUndefined();
    restart();
    expect(stoppedOrchestratorLimits('helper-1', lead())).toBeUndefined();
  });
});
