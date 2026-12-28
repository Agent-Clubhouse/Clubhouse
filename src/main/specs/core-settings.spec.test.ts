import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixtures from '../../../specs/fixtures/core-settings.json';
import { readAgentMcpIdsForSettings, readProjectMcpIdsForSettings, writeDefaultMcps } from '../services/agent-settings-service';
import * as annex from '../services/annex-settings';
import { chatIdleSettings, readAgentIdleSettings, readAppIdleSettings } from '../services/chat-idle-settings';
import { listSettings, readSettings } from '../services/settings-read-service';
import { resetAllSettingsStoresForTests } from '../services/settings-store';
import { DEFAULT_UPDATE_SETTINGS, getSettings, saveSettings } from '../services/update-settings';
import { saveUpdatePreferences } from '../services/update-settings-control';

let profile: string;
let project: string;

vi.mock('electron', () => ({ app: { getPath: () => profile, isPackaged: false, getVersion: () => '1.0.0' } }));
vi.mock('../services/base-dir', () => ({ getBaseDirPath: () => profile }));
vi.mock('../services/auto-update-service', async () => ({
  ...await import('../services/update-settings'),
  startPeriodicChecks: vi.fn(),
  stopPeriodicChecks: vi.fn(),
}));

beforeEach(() => {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'core-settings-'));
  project = fs.mkdtempSync(path.join(profile, 'project-'));
  resetAllSettingsStoresForTests();
});

afterEach(() => {
  fs.rmSync(profile, { recursive: true, force: true });
});

describe.each([
  { feature: 'core-settings-persistence.feature', cases: Object.values(fixtures.persistence) },
  { feature: 'core-settings-capabilities.feature', cases: Object.values(fixtures.capabilities) },
])('$feature', ({ feature, cases }) => {
  it('binds each fixture to a unique scenario in the feature', () => {
    const content = fs.readFileSync(new URL(`../../../specs/${feature}`, import.meta.url), 'utf8');
    const titles = [...content.matchAll(/^\s*Scenario: (.+)$/gm)].map((match) => match[1]);
    const boundTitles = cases.map(({ title }) => title);
    expect(new Set(boundTitles).size).toBe(boundTitles.length);
    expect(titles).toEqual(expect.arrayContaining(boundTitles));
  });
});

const { persistence, capabilities } = fixtures;
const dispatcher = { scope: 'all', agentId: 'dispatcher' } as const;

it(persistence.updatePreferences.title, async () => {
  const { before, patch, expected } = persistence.updatePreferences;
  await saveSettings({ ...DEFAULT_UPDATE_SETTINGS, ...before });
  await saveUpdatePreferences(patch);
  resetAllSettingsStoresForTests();
  expect(getSettings()).toMatchObject(expected);
});

it(persistence.idleSleep.title, async () => {
  const { appMinutes, override, inherit, overrideMinutes } = persistence.idleSleep;
  await chatIdleSettings.saveSettings({ idleTimeoutMinutes: appMinutes });
  resetAllSettingsStoresForTests();
  const app = readAppIdleSettings();
  expect(readAgentIdleSettings(undefined, app)).toMatchObject({ effective: appMinutes, source: 'app' });
  expect(readAgentIdleSettings(override, app)).toMatchObject({ effective: overrideMinutes, source: 'agent' });
  expect(readAgentIdleSettings(inherit, app)).toMatchObject({ effective: appMinutes, source: 'app' });
});

it(persistence.projectMcps.title, async () => {
  const { projectSelection, agentSelection } = persistence.projectMcps;
  await writeDefaultMcps(project, projectSelection);
  const configured = await readProjectMcpIdsForSettings(project);
  expect(readAgentMcpIdsForSettings(undefined, configured)).toMatchObject({ effective: projectSelection, source: 'project' });
  expect(readAgentMcpIdsForSettings(agentSelection, configured)).toMatchObject({ effective: agentSelection, source: 'agent' });
});

it(persistence.unsetMcps.title, async () => {
  const { expected } = persistence.unsetMcps;
  const configured = await readProjectMcpIdsForSettings(project);
  expect(readAgentMcpIdsForSettings(undefined, configured)).toEqual(expected);
});

it(persistence.failedAnnexSave.title, async () => {
  const { saved, attempted } = persistence.failedAnnexSave;
  await annex.saveSettings({ ...annex.getSettings(), ...saved });
  const file = path.join(profile, 'annex-settings.json');
  const original = path.join(profile, 'original-annex-settings.json');
  fs.renameSync(file, original);
  fs.mkdirSync(file); // The destination cannot be replaced by a file.
  await expect(annex.updateSettings((current) => ({ ...current, ...attempted }))).rejects.toThrow();
  expect(annex.getSettings()).toMatchObject(saved);
  fs.rmdirSync(file);
  fs.renameSync(original, file);
  resetAllSettingsStoresForTests();
  expect(annex.getSettings()).toMatchObject(saved);
  await annex.updateSettings((current) => ({ ...current, ...attempted }));
  resetAllSettingsStoresForTests();
  expect(annex.getSettings()).toMatchObject(attempted);
});

it(capabilities.discovery.title, async () => {
  const { schemaVersion, readableKey, agentId, savedEffort, expectedOperations } = capabilities.discovery;
  const projectRecord = { id: 'spec-project', name: 'Spec project', path: project };
  fs.writeFileSync(path.join(profile, 'projects.json'), JSON.stringify({ version: 1, projects: [projectRecord] }));
  fs.mkdirSync(path.join(project, '.clubhouse'));
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([
    { id: agentId, name: 'Spec agent', color: 'indigo', createdAt: '2026-12-01T00:00:00Z', effort: savedEffort },
  ]));
  const catalog = await listSettings(dispatcher, schemaVersion);
  expect(catalog).toMatchObject({ schema_version: schemaVersion, operations: expectedOperations });
  expect(catalog.sections.flatMap(({ keys }) => keys)).toContain(readableKey);
  const readback = await readSettings(dispatcher, { schemaVersion, select: [readableKey], agentIds: [agentId], detail: true });
  expect(readback.targets).toMatchObject([{
    target: 'agent',
    id: agentId,
    settings: { [readableKey]: { stored: savedEffort, source: 'agent' } },
  }]);
});

it(capabilities.ordinaryAgent.title, async () => {
  const { agentId, expectedSections } = capabilities.ordinaryAgent;
  const catalog = await listSettings({ scope: 'own', agentId, projectPath: project });
  expect(catalog.sections.map(({ section }) => section)).toEqual(expectedSections);
});

it(capabilities.updateDiscovery.title, async () => {
  const { excludedWords } = capabilities.updateDiscovery;
  const catalog = await listSettings(dispatcher);
  const keys = catalog.sections.flatMap(({ keys }) => keys);
  for (const word of excludedWords) {
    expect(keys.filter((key) => key.includes(word))).toEqual([]);
  }
});
