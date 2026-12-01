import { describe, expect, it } from 'vitest';
import { isAgentIconAdmission, isAgentIconReceipt, isAgentIconView } from './remote-agent-icon';
import { isFolderSettingAdmission, isFolderSettingReceipt, isFolderSettingsView, isFolderSettingTarget } from './remote-folder-setting';
import { isHostOperationCommit } from './remote-host-operation';

const target = { projectId: 'p', agentId: 'a' };
const rev = 'a'.repeat(64), operation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('agent icon contract', () => {
  it('rejects a view for another agent, an unknown field and a bad revision', () => {
    const view = { version: 1, target, revision: rev, hasImage: true, emoji: null, editable: true };
    expect(isAgentIconView(view, target)).toBe(true);
    expect(isAgentIconView(view, { ...target, agentId: 'b' })).toBe(false);
    expect(isAgentIconView({ ...view, path: '/x' }, target)).toBe(false);
    expect(isAgentIconView({ ...view, revision: 'short' }, target)).toBe(false);
  });
  it('requires the admission to match the requested action and be consistent', () => {
    const change = { target, revision: rev, action: 'remove' } as const;
    expect(isAgentIconAdmission({ operation, admission: rev, summary: { action: 'remove', bytes: 0, digest: null } }, change)).toBe(true);
    expect(isAgentIconAdmission({ operation, admission: rev, summary: { action: 'set', bytes: 4, digest: rev } }, change)).toBe(false);
    expect(isAgentIconAdmission({ operation, admission: rev, summary: { action: 'remove', bytes: 0, digest: rev } }, change)).toBe(false);
  });
  it('keeps receipts in the icon error family and pending receipts unresolved', () => {
    expect(isAgentIconReceipt({ operation, subject: target, state: 'settled', applied: false, error: 'agent_icon_stale' }, target, operation)).toBe(true);
    expect(isAgentIconReceipt({ operation, subject: target, state: 'settled', applied: false, error: 'folder_setting_stale' }, target, operation)).toBe(false);
    expect(isAgentIconReceipt({ operation, subject: target, state: 'pending', applied: true }, target, operation)).toBe(false);
  });
});

describe('folder setting contract', () => {
  it('validates targets and refuses traversal segments', () => {
    expect(isFolderSettingTarget({ kind: 'goobers.instanceRoot' })).toBe(true);
    expect(isFolderSettingTarget({ kind: 'plugin.directory', pluginId: 'dirs', scope: 'app', key: 'dir' })).toBe(true);
    expect(isFolderSettingTarget({ kind: 'plugin.directory', pluginId: '..', scope: 'app', key: 'dir' })).toBe(false);
    expect(isFolderSettingTarget({ kind: 'goobers.instanceRoot', path: '/x' })).toBe(false);
  });
  it('rejects duplicate rows, control characters and a clear that became a path', () => {
    const row = { target: { kind: 'goobers.instanceRoot' }, label: 'L', scope: 'App', value: '/x', revision: rev };
    expect(isFolderSettingsView({ version: 1, truncated: false, settings: [row] })).toBe(true);
    expect(isFolderSettingsView({ version: 1, truncated: false, settings: [row, row] })).toBe(false);
    expect(isFolderSettingsView({ version: 1, truncated: false, settings: [{ ...row, value: 'a\u0000' }] })).toBe(false);
    const change = { target: row.target, revision: rev, expected: '', value: '' } as never;
    expect(isFolderSettingAdmission({ operation, admission: rev, summary: { value: '/x' } }, change)).toBe(false);
    expect(isFolderSettingAdmission({ operation, admission: rev, summary: { value: '' } }, change)).toBe(true);
  });
  it('binds a receipt to its setting', () => {
    const t = { kind: 'goobers.instanceRoot' } as const;
    expect(isFolderSettingReceipt({ operation, subject: t, state: 'settled', applied: true }, t, operation)).toBe(true);
    expect(isFolderSettingReceipt({ operation, subject: { kind: 'plugin.directory', pluginId: 'x', scope: 'app', key: 'k' }, state: 'settled', applied: true }, t, operation)).toBe(false);
  });
  it('commits carry only an operation and token', () => {
    expect(isHostOperationCommit({ operation, admission: rev })).toBe(true);
    expect(isHostOperationCommit({ operation, admission: rev, extra: 1 })).toBe(false);
  });
});
