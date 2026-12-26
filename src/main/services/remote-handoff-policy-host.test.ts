import { app } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import type { Project } from '../../shared/types';
import type { getHandoffSecretSettings, setHandoffSecretSettings } from './handoff-secret-settings';
import type { getHandoffTransferBounds, setHandoffTransferBounds } from './handoff-transfer-settings';
import type { peekProjectsChecked } from './project-store';
import { HostHandoffPolicy } from './remote-handoff-policy-host';
import { currentSettingsOrigin } from './settings-audit';

const { list, getBounds, getSecrets, setBounds, setSecrets } = vi.hoisted(() => ({
  list: vi.fn<typeof peekProjectsChecked>(),
  getBounds: vi.fn<typeof getHandoffTransferBounds>(), getSecrets: vi.fn<typeof getHandoffSecretSettings>(),
  setBounds: vi.fn<typeof setHandoffTransferBounds>(), setSecrets: vi.fn<typeof setHandoffSecretSettings>(),
}));
let dir: string;
let registry: { pending: boolean; generation: number };
vi.mock('./base-dir', () => ({ getBaseDirPath: () => dir }));
vi.mock('./project-store', () => ({
  projectRegistryMutationState: () => ({ ...registry }), peekProjectsChecked: list,
}));
vi.mock('./handoff-transfer-settings', () => ({ getHandoffTransferBounds: getBounds, setHandoffTransferBounds: setBounds }));
vi.mock('./handoff-secret-settings', () => ({ getHandoffSecretSettings: getSecrets, setHandoffSecretSettings: setSecrets }));

let host: HostHandoffPolicy;
let project: Project;
let registryFile: string;
let transferFile: string;
let secretFile: string;
const bounds = { totalBytes: 2048, perFileBytes: 1024, maxFiles: 2 };
const secrets = { notSecretPaths: ['fixture.txt'], historyActionIds: ['handoff-secret:action'] };
const unreadable = { code: 'handoff_policy_unreadable', status: 409 };
const unavailable = { code: 'handoff_policy_project_unavailable', status: 404 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-host-'));
  vi.spyOn(app, 'getPath').mockReturnValue(dir);
  project = { id: 'p', name: 'repo', displayName: 'Project', path: path.join(dir, 'repo') };
  fs.mkdirSync(project.path);
  registryFile = path.join(dir, 'projects.json');
  fs.writeFileSync(registryFile, JSON.stringify([project]));
  transferFile = path.join(dir, 'handoff-transfer-settings.json');
  secretFile = path.join(dir, 'handoff-secret-settings.json');
  registry = { pending: false, generation: 1 };
  list.mockResolvedValue({ readable: true, projects: [project] });
  getBounds.mockResolvedValue(HANDOFF_TRANSFER_DEFAULTS);
  getSecrets.mockResolvedValue({ notSecretPaths: [], historyActionIds: [] });
  host = new HostHandoffPolicy();
});

afterEach(() => removeTestTempDirSync(dir));

function policy(value: unknown) {
  return JSON.stringify({ v: 1, projects: { p: value } });
}

it('reads defaults for absent files and prepares an unchanged snapshot', async () => {
  const snapshot = await host.read('p');
  expect(snapshot.view).toEqual({
    feature: 'project-handoff-policy', projectId: 'p', projectName: 'Project',
    bounds: HANDOFF_TRANSFER_DEFAULTS, notSecretPaths: [], historyActionIds: [],
  });
  expect(snapshot.revision).toMatch(/^[a-f0-9]{64}$/);
  await host.prepare(snapshot);
});

it('uses the strict registry match and the corresponding committed bounds and exceptions', async () => {
  const other = { ...project, id: 'other', name: 'other' };
  list.mockResolvedValue({ readable: true, projects: [other, { ...project, displayName: '' }] });
  fs.writeFileSync(transferFile, policy(bounds));
  fs.writeFileSync(secretFile, policy(secrets));
  getBounds.mockResolvedValue(bounds);
  getSecrets.mockResolvedValue(secrets);
  expect((await host.read('p')).view).toMatchObject({ projectName: 'repo', bounds, ...secrets });
  expect(list).toHaveBeenCalledWith({ strict: true });
  expect(getBounds).toHaveBeenCalledWith('p');
  expect(getSecrets).toHaveBeenCalledWith('p');
});

it('refuses missing, ambiguous or unreadable registry entries before loading settings', async () => {
  await expect(host.read('absent')).rejects.toMatchObject(unavailable);
  list.mockResolvedValueOnce({ readable: true, projects: [project, project] });
  await expect(host.read('p')).rejects.toMatchObject(unavailable);
  list.mockResolvedValueOnce({ readable: false, projects: [project] });
  await expect(host.read('p')).rejects.toMatchObject(unavailable);
  expect(getBounds).not.toHaveBeenCalled();
  expect(getSecrets).not.toHaveBeenCalled();
});

it('does not start discovery while a registry mutation is pending', async () => {
  registry.pending = true;
  await expect(host.read('p')).rejects.toThrow('handoff_policy_target_changed');
  expect(list).not.toHaveBeenCalled();
});

it('rejects a directory in place of the registry file', async () => {
  fs.renameSync(registryFile, path.join(dir, 'old.json'));
  fs.mkdirSync(registryFile);
  await expect(host.read('p')).rejects.toMatchObject(unreadable);
});

it.each(['missing', 'file', 'link'])('rejects a %s target in place of a project directory', async kind => {
  const target = path.join(dir, 'target');
  if (kind === 'file') fs.writeFileSync(target, '');
  if (kind === 'link') fs.symlinkSync(project.path, target, 'junction');
  project.path = target;
  await expect(host.read('p')).rejects.toMatchObject(unreadable);
});

it('accepts exactly 4 MiB of valid policy and refuses one byte more', async () => {
  const valid = policy(HANDOFF_TRANSFER_DEFAULTS);
  fs.writeFileSync(transferFile, valid.padEnd(4 * 1024 * 1024));
  expect((await host.read('p')).view.bounds).toEqual(HANDOFF_TRANSFER_DEFAULTS);
  fs.appendFileSync(transferFile, ' ');
  await expect(host.read('p')).rejects.toMatchObject(unreadable);
});

it.each(['{', '{"v":2,"projects":{}}', '{"v":1,"projects":[]}', '{"v":1,"projects":{},"extra":1}'])(
  'rejects malformed policy %s', async raw => {
    fs.writeFileSync(secretFile, raw);
    await expect(host.read('p')).rejects.toMatchObject(unreadable);
  },
);

it.each(['bounds', 'notSecretPaths', 'historyActionIds'] as const)('rejects a disk mismatch in %s alone', async field => {
  if (field === 'bounds') fs.writeFileSync(transferFile, policy(bounds));
  else fs.writeFileSync(secretFile, policy({ notSecretPaths: [], historyActionIds: [], [field]: secrets[field] }));
  await expect(host.read('p')).rejects.toMatchObject(unreadable);
});

it('binds the snapshot to its issuing host and registry generation', async () => {
  const snapshot = await host.read('p');
  expect(() => new HostHandoffPolicy().check(snapshot)).toThrow('handoff_policy_target_changed');
  registry.generation++;
  expect(() => host.check(snapshot)).toThrow('handoff_policy_target_changed');
  expect((await host.read('p')).revision).not.toBe(snapshot.revision);
});

it('detects registry replacement while loading committed settings', async () => {
  getSecrets.mockImplementationOnce(async () => {
    fs.appendFileSync(registryFile, ' ');
    return { notSecretPaths: [], historyActionIds: [] };
  });
  await expect(host.read('p')).rejects.toThrow('handoff_policy_changed');
});

it('stops before rediscovery if a policy appeared after review', async () => {
  const snapshot = await host.read('p');
  fs.writeFileSync(secretFile, policy(secrets));
  await expect(host.prepare(snapshot)).rejects.toThrow('handoff_policy_changed');
  expect(list).toHaveBeenCalledOnce();
});

it('refuses a different project directory at rediscovery even when the original still exists', async () => {
  const snapshot = await host.read('p');
  const replacement = path.join(dir, 'replacement');
  fs.mkdirSync(replacement);
  list.mockResolvedValue({ readable: true, projects: [{ ...project, path: replacement }] });
  await expect(host.prepare(snapshot)).rejects.toThrow('handoff_policy_changed');
});

it('checks the original again if a registry mutation starts just after the fresh read', async () => {
  const snapshot = await host.read('p');
  const read = host.read.bind(host);
  vi.spyOn(host, 'read').mockImplementationOnce(async id => {
    const fresh = await read(id);
    registry.pending = true;
    return fresh;
  });
  await expect(host.prepare(snapshot)).rejects.toThrow('handoff_policy_target_changed');
});

it('passes the original fence to each writer under actorless UI authority and propagates refusal', async () => {
  const snapshot = await host.read('p');
  const fence = { prepare: vi.fn(), check: vi.fn() };
  setBounds.mockImplementationOnce(async () => {
    expect(currentSettingsOrigin()).toEqual({ surface: 'ui' });
    return bounds;
  });
  await host.commit(snapshot, { kind: 'bounds', bounds }, fence);
  expect(setBounds).toHaveBeenCalledWith('p', bounds, fence);
  expect(setSecrets).not.toHaveBeenCalled();
  setSecrets.mockRejectedValueOnce(new Error('receipt failed'));
  await expect(host.commit(snapshot, { kind: 'not-secret', paths: secrets.notSecretPaths }, fence))
    .rejects.toThrow('receipt failed');
  expect(setSecrets).toHaveBeenCalledWith('p', secrets.notSecretPaths, fence);
  expect(setBounds).toHaveBeenCalledOnce();
  expect(currentSettingsOrigin()).toEqual({ surface: 'system' });
});
