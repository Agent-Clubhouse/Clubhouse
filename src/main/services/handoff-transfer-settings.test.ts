import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./project-store', () => ({ peekProjects: async () => [{ id: 'project' }, { id: 'other' }] }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import { tel } from '../telemetry/facade';
import { enableSettingsAudit, withSettingsSurface, _resetSettingsAuditForTesting } from './settings-audit';
import {
  getHandoffTransferBounds,
  inspectHandoffTransferBounds,
  setHandoffTransferBounds,
  _resetHandoffTransferSettingsForTesting,
} from './handoff-transfer-settings';
const limits = { totalBytes: 2 * 1024 ** 3, perFileBytes: 512 * 1024 ** 2, maxFiles: 1000 };
const set = (value: unknown, id = 'project') => withSettingsSurface('ui', undefined, () => setHandoffTransferBounds(id, value));
beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-transfer-limits-'));
  _resetHandoffTransferSettingsForTesting();
  _resetSettingsAuditForTesting(false);
});
afterEach(() => {
  _resetSettingsAuditForTesting(false);
  removeTestTempDirSync(state.dir);
});

it('persists person-selected bounds independently per registered project, audits changes, and survives restart', async () => {
  enableSettingsAudit();
  const auditSpy = vi.spyOn(tel, 'event');
  expect(inspectHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
  expect(await getHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
  expect(await set(limits)).toEqual(limits);
  expect(auditSpy).toHaveBeenCalledWith(
    'clubhouse.audit.setting',
    expect.any(Array),
    expect.objectContaining({ detail: expect.objectContaining({ key: 'handoff.transfer_bounds', changed: true }) }),
  );
  expect(inspectHandoffTransferBounds('project')).toEqual(limits);
  expect(inspectHandoffTransferBounds('other')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
  _resetHandoffTransferSettingsForTesting();
  expect(await getHandoffTransferBounds('project')).toEqual(limits);
  expect(await getHandoffTransferBounds('other')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
});

it('rejects unregistered or invalid project ids on both read and write without persisting them', async () => {
  await expect(getHandoffTransferBounds('missing')).rejects.toThrow('registered project');
  await expect(getHandoffTransferBounds('')).rejects.toThrow('registered project');
  await expect(set(limits, 'missing')).rejects.toThrow('registered project');
  expect(fs.existsSync(path.join(state.dir, 'handoff-transfer-settings.json'))).toBe(false);
  expect(inspectHandoffTransferBounds('missing')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
});

it('refuses agent origins and invalid ceilings without changing the committed limits', async () => {
  await set(limits);
  for (const surface of ['mcp', 'dispatcher', 'annex_desktop', 'mobile'] as const) {
    await expect(withSettingsSurface(surface, 'agent', () => setHandoffTransferBounds('project', limits))).rejects.toThrow('Only the person');
  }
  await expect(withSettingsSurface('ui', 'agent', () => setHandoffTransferBounds('project', limits))).rejects.toThrow('Only the person');
  for (const invalid of [null, { ...limits, totalBytes: 17 * 1024 ** 3 }, { ...limits, perFileBytes: limits.totalBytes + 1 }, { ...limits, maxFiles: 10001 }, { ...limits, totalBytes: Infinity }]) await expect(set(invalid)).rejects.toThrow();
  expect(await getHandoffTransferBounds('project')).toEqual(limits);
});

it('does not raise limits when persistence fails, and refuses corrupt or schema-invalid policy without overwriting it', async () => {
  await set(limits);
  const write = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk failed'));
  await expect(set({ ...limits, totalBytes: 4 * 1024 ** 3 })).rejects.toThrow(); write.mockRestore();
  expect(await getHandoffTransferBounds('project')).toEqual(limits);

  const policy = path.join(state.dir, 'handoff-transfer-settings.json');
  fs.writeFileSync(policy, '{broken'); _resetHandoffTransferSettingsForTesting();
  await expect(getHandoffTransferBounds('project')).rejects.toThrow('unreadable');
  expect(() => inspectHandoffTransferBounds('project')).toThrow();
  await expect(set(limits)).rejects.toThrow('unreadable'); expect(fs.readFileSync(policy, 'utf8')).toBe('{broken');

  // Invalid project id key on disk must be rejected by parser on both passive and store reads.
  const badIdDoc = JSON.stringify({ v: 1, projects: { '': limits } });
  fs.writeFileSync(policy, badIdDoc); _resetHandoffTransferSettingsForTesting();
  expect(() => inspectHandoffTransferBounds('project')).toThrow('Invalid handoff transfer project.');
  await expect(getHandoffTransferBounds('project')).rejects.toThrow('unreadable');

  // Invalid bounds values on disk must be rejected by parser on both passive and store reads.
  const badBoundsDoc = JSON.stringify({ v: 1, projects: { project: { totalBytes: 10, perFileBytes: 20, maxFiles: 1 } } });
  fs.writeFileSync(policy, badBoundsDoc); _resetHandoffTransferSettingsForTesting();
  expect(() => inspectHandoffTransferBounds('project')).toThrow();
  await expect(getHandoffTransferBounds('project')).rejects.toThrow('unreadable');
});
