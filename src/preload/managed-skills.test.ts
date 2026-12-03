import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { annexClient } from './annexClient';
import { IPC } from '../shared/ipc-channels';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));
beforeEach(() => { vi.clearAllMocks(); vi.mocked(ipcRenderer.invoke).mockResolvedValue('inert'); });
it('forwards only selected target, reviewed skill action and original admission/status through the human channel', async () => {
  const api = annexClient.annexClient, target = { projectId: 'p', agentId: 'a', partId: 'skill' }, change = { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'update' as const, draft: { name: 'Skill', description: '', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Human text' }] } } }, commit = { operation: 'original', admission: 'c'.repeat(64) };
  await api.managedSkillsRead('host', target); await api.managedSkillsReview('host', change);
  await api.managedSkillsSubmit('host', target, commit); await api.managedSkillsOutcome('host', target, commit.operation);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls).toEqual([
    [IPC.ANNEX_CLIENT.MANAGED_SKILLS, 'host', 'read', target], [IPC.ANNEX_CLIENT.MANAGED_SKILLS, 'host', 'review', change],
    [IPC.ANNEX_CLIENT.MANAGED_SKILLS, 'host', 'submit', { target, ...commit }], [IPC.ANNEX_CLIENT.MANAGED_SKILLS, 'host', 'status', { target, operation: commit.operation }],
  ]);
});
