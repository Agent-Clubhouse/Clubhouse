import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../../../test/temp-dir';

const env = vi.hoisted(() => ({
  userData: '',
}));

vi.mock('electron', async () => {
  const actual = await vi.importActual<typeof import('../../../../__mocks__/electron')>('../../../../__mocks__/electron');
  return {
    ...actual,
    app: {
      ...actual.app,
      getPath: () => env.userData,
    },
  };
});

vi.mock('../mcp-call-gate', async (original) => ({
  ...await original<typeof import('../mcp-call-gate')>(),
  mcpCallAccess: () => 'open',
}));

vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));

vi.mock('../../agent-config', () => ({
  getDurableConfig: vi.fn(async () => ({ name: 'Dispatcher' })),
}));

vi.mock('../../log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../../../telemetry/feature-events', () => ({
  helperPresetsChanged: vi.fn(),
}));

vi.mock('../../grant-telemetry', async (original) => ({
  ...await original<typeof import('../../grant-telemetry')>(),
  recordGrantDecision: vi.fn(),
  recordGrantRequest: vi.fn(),
}));

vi.mock('../../helper-model-catalog', async (original) => ({
  ...await original<typeof import('../../helper-model-catalog')>(),
  observeHelperModelCatalog: vi.fn(async () => undefined),
}));

vi.mock('../../provider-quota', () => ({
  peekQuotaCalibrationPlan: () => ({ plan: 'pro' }),
  readProviderQuota: async () => ({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }),
  peekProviderQuota: () => ({ state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }),
  forceProviderQuota: async () => ({
    quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
    outcome: 'ok',
  }),
}));

vi.mock('../../../orchestrators', () => {
  const lists: Record<string, { source: 'live'; fetchedAt: number; models: Array<{ id: string; label: string; efforts?: string[] }> }> = {
    'claude-code': {
      source: 'live',
      fetchedAt: 1_700_000_000_000,
      models: [
        { id: 'haiku', label: 'Haiku', efforts: ['low', 'medium', 'high'] },
        { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'] },
        { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'max'] },
      ],
    },
    'codex-cli': {
      source: 'live',
      fetchedAt: 1_700_000_000_000,
      models: [
        { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high'] },
        { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high'] },
        { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high'] },
      ],
    },
    'copilot-cli': {
      source: 'live',
      fetchedAt: 1_700_000_000_000,
      models: [
        { id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5', efforts: [] },
        { id: 'claude-haiku-5.5', label: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high'] },
        { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
        { id: 'claude-opus-5.5', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
      ],
    },
    'antigravity-cli': {
      source: 'live',
      fetchedAt: 1_700_000_000_000,
      models: [
        { id: 'default', label: 'Default', efforts: ['low', 'medium', 'high'] },
      ],
    },
  };
  const providers = Object.entries(lists).map(([id, list]) => ({
    id,
    checkAvailability: async () => ({ available: true }),
    getCapabilities: () => ({ headless: true }),
    listModels: async () => list,
    acceptsModel: (model: string, modelList: { models: Array<{ id: string }> }) =>
      model === 'default' || modelList.models.some((entry) => entry.id === model),
  }));
  return {
    getProvider: (id: string) => providers.find((p) => p.id === id),
    getAllProviders: () => providers,
  };
});

import { agentRegistry } from '../../agent-registry';
import { listGrantRequests, takeGrantRequest, _resetGrantRequestsForTesting } from '../../grant-requests';
import { _resetHelperRoutingForTesting, _settleHelperRoutingForTesting } from '../../helper-routing';
import { invalidateProviderAvailabilityDisplay } from '../../provider-availability-display';
import { resetAllSettingsStoresForTests } from '../../settings-store';
import { setDispatcherAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { callTool, _resetForTesting } from '../tool-registry';
import { registerHelperPresetTools } from './helper-preset-tools';

const parseResult = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text ?? '{}');

function settingsPath(): string {
  return path.join(env.userData, 'orchestration-settings.json');
}

function seedSettingsFile(rawText: string): void {
  fs.writeFileSync(settingsPath(), rawText, 'utf8');
  resetAllSettingsStoresForTests();
}

function readSettingsText(): string {
  return fs.readFileSync(settingsPath(), 'utf8');
}

/**
 * Runs the real Dispatcher Ask-first cycle for `set_helper_presets`:
 * 1. First call returns `needs the user's approval` with disk untouched.
 * 2. User approves the real pending `settings.app.write` grant request.
 * 3. Replayed call runs through real `updateHelperPresets` -> `orchestration-settings` -> `settings-store`.
 */
async function approveAndCallSetHelperPresets(args: Record<string, unknown>) {
  const beforeDisk = fs.existsSync(settingsPath()) ? readSettingsText() : null;

  const asked = await callTool('dispatcher', 'set_helper_presets', args);
  expect(asked.isError).toBe(true);
  expect(asked.content[0].text).toContain('needs the user\'s approval');

  const afterAskDisk = fs.existsSync(settingsPath()) ? readSettingsText() : null;
  expect(afterAskDisk).toBe(beforeDisk);

  const pending = listGrantRequests();
  expect(pending.length).toBeGreaterThanOrEqual(1);
  const request = pending[pending.length - 1];
  expect(request).toMatchObject({
    kind: 'call',
    agentId: 'dispatcher',
    agentName: 'Dispatcher',
    toolName: 'set_helper_presets',
    actions: ['settings.app.write'],
    where: 'the app',
  });

  const taken = takeGrantRequest(request.requestId, true);
  expect(taken?.requestId).toBe(request.requestId);

  return callTool('dispatcher', 'set_helper_presets', args);
}

beforeEach(() => {
  env.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-helper-presets-e2e-'));
  resetAllSettingsStoresForTests();
  _resetHelperRoutingForTesting();
  invalidateProviderAvailabilityDisplay();
  _resetForTesting();
  _resetDispatcherGateForTesting();
  _resetGrantRequestsForTesting();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  agentRegistry.register('dispatcher', { projectPath: '/workspace/dispatcher', orchestrator: 'claude-code', runtime: 'chat' });
  agentRegistry.register('plain', { projectPath: '/workspace/plain', orchestrator: 'claude-code', runtime: 'chat' });
  setDispatcherAgent('dispatcher', true);
  registerHelperPresetTools();
});

afterEach(async () => {
  vi.useRealTimers();
  await _settleHelperRoutingForTesting();
  resetAllSettingsStoresForTests();
  _resetHelperRoutingForTesting();
  _resetGrantRequestsForTesting();
  _resetDispatcherGateForTesting();
  _resetForTesting();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  if (env.userData) {
    removeTestTempDirSync(env.userData);
    env.userData = '';
  }
});

describe('set_helper_presets end-to-end post-approval regression coverage (#6726)', () => {
  const rule1Raw = '{"id": "rule-1", "provider": "claude-code", "startMs": 1766707200000, "endMs": 1766793600000, "createdAtMs": 1766700000000, "zone": "America/Chicago"}';
  const rule2Raw = '{"id": "rule-2", "provider": "codex-cli", "startMs": 1766793600000, "endMs": 1766880000000, "createdAtMs": 1766700001000, "zone": "UTC", "priority": 5}';
  const rule3Raw = '{"id": "rule-3", "provider": "antigravity-cli", "startMs": 1766880000000, "endMs": 1766966400000, "createdAtMs": 1766700002000, "zone": "UTC"}';

  it('deletes the last rule from a single-line 2-rule array at r114.0 after Ask-first approval, writes valid JSON, preserves rule 1 byte-for-byte, and bumps revision', async () => {
    const initial = [
      '{',
      '  "globalHelperCap": 20,',
      `  "helperAutoRules": [${rule1Raw}, ${rule2Raw}],`,
      '  "helperPresetsRevision": 114',
      '}',
      '',
    ].join('\n');
    seedSettingsFile(initial);

    const beforeRead = parseResult(await callTool('plain', 'read_helper_auto_rules', {}));
    expect(beforeRead.revision).toBe('r114.0');
    expect(beforeRead.rules.map((r: { id: string }) => r.id)).toEqual(['rule-1', 'rule-2']);

    const deleteArgs = { revision: 'r114.0', autoRule: { operation: 'delete', id: 'rule-2' } };
    const result = await approveAndCallSetHelperPresets(deleteArgs);
    expect(result.isError).toBeFalsy();

    const body = parseResult(result);
    expect(body).toMatchObject({ ok: true, revision: 'r115.0' });
    expect(body.rules).toEqual([
      {
        id: 'rule-1',
        provider: 'claude-code',
        startMs: 1766707200000,
        endMs: 1766793600000,
        createdAtMs: 1766700000000,
        zone: 'America/Chicago',
        priority: 0,
      },
    ]);

    const afterDisk = readSettingsText();
    const parsedDisk = JSON.parse(afterDisk);
    expect(parsedDisk.helperPresetsRevision).toBe(115);
    expect(parsedDisk.helperAutoRules).toHaveLength(1);
    expect(parsedDisk.helperAutoRules[0].id).toBe('rule-1');
    expect(afterDisk).toContain(`"helperAutoRules": [${rule1Raw}]`);
    expect(afterDisk).not.toContain('rule-2');

    const afterRead = parseResult(await callTool('plain', 'read_helper_auto_rules', {}));
    expect(afterRead.revision).toBe('r115.0');
    expect(afterRead.rules.map((r: { id: string }) => r.id)).toEqual(['rule-1']);

    // Cold reload from disk verifies the persisted file parses cleanly on restart.
    resetAllSettingsStoresForTests();
    const coldRead = parseResult(await callTool('plain', 'read_helper_auto_rules', {}));
    expect(coldRead.revision).toBe('r115.0');
    expect(coldRead.rules.map((r: { id: string }) => r.id)).toEqual(['rule-1']);

    // One-time approval is consumed: replaying the same call asks again.
    const replay = await callTool('dispatcher', 'set_helper_presets', deleteArgs);
    expect(replay.isError).toBe(true);
    expect(replay.content[0].text).toContain('needs the user\'s approval');
  });

  it('deletes the active codex-cli 3rd rule from a single-line 2-expired + 1-active array at r115.0 after approval, advances to r116.0, survives cold reload, and refuses r115.0 retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_767_605_400_000);

    const expired1Raw = '{"id": "expired-1", "provider": "claude-code", "startMs": 1767596400000, "endMs": 1767600000000, "createdAtMs": 1767510000000, "zone": "America/Chicago"}';
    const expired2Raw = '{"id": "expired-2", "provider": "antigravity-cli", "startMs": 1767600000000, "endMs": 1767603600000, "createdAtMs": 1767510001000, "zone": "UTC"}';
    const activeCodexRaw = '{"id": "active-codex", "provider": "codex-cli", "startMs": 1767603600000, "endMs": 1767607200000, "createdAtMs": 1767510002000, "zone": "UTC"}';
    const initial = [
      '{',
      '  "globalHelperCap": 20,',
      `  "helperAutoRules": [${expired1Raw}, ${expired2Raw}, ${activeCodexRaw}],`,
      '  "helperPresetsRevision": 115',
      '}',
      '',
    ].join('\n');
    seedSettingsFile(initial);

    const beforeRead = parseResult(await callTool('plain', 'read_helper_auto_rules', {}));
    expect(beforeRead.revision).toBe('r115.0');
    expect(beforeRead.rules.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([
      ['expired-1', 'Expired'],
      ['expired-2', 'Expired'],
      ['active-codex', 'Active'],
    ]);

    const result = await approveAndCallSetHelperPresets({
      revision: 'r115.0',
      autoRule: { operation: 'delete', id: 'active-codex' },
    });
    expect(result.isError).toBeFalsy();
    const body = parseResult(result);
    expect(body).toMatchObject({ ok: true, revision: 'r116.0' });
    expect(body.rules.map((r: { id: string }) => r.id)).toEqual(['expired-1', 'expired-2']);

    const afterDisk = readSettingsText();
    const parsedDisk = JSON.parse(afterDisk);
    expect(parsedDisk.helperPresetsRevision).toBe(116);
    expect(parsedDisk.helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['expired-1', 'expired-2']);
    expect(afterDisk).toContain(`"helperAutoRules": [${expired1Raw}, ${expired2Raw}]`);
    expect(afterDisk).not.toContain('active-codex');

    resetAllSettingsStoresForTests();
    const coldRead = parseResult(await callTool('plain', 'read_helper_auto_rules', {}));
    expect(coldRead.revision).toBe('r116.0');
    expect(coldRead.rules.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([
      ['expired-1', 'Expired'],
      ['expired-2', 'Expired'],
    ]);

    // Retrying with the pre-delete r115.0 revision after approval is refused without mutating disk.
    const staleRetry = await approveAndCallSetHelperPresets({
      revision: 'r115.0',
      autoRule: { operation: 'delete', id: 'expired-2' },
    });
    expect(staleRetry.isError).toBe(true);
    expect(parseResult(staleRetry)).toMatchObject({
      ok: false,
      code: 'helper_routing_stale',
      revision: 'r116.0',
    });
    expect(readSettingsText()).toBe(afterDisk);
  });

  it('deletes the first, middle, and only remaining rules cleanly on single-line arrays and preserves adjacent unrecognized legacy rules verbatim', async () => {
    // 1. Delete middle rule (rule-2) from a 3-rule single-line array.
    seedSettingsFile(`{\n  "globalHelperCap": 20,\n  "helperAutoRules": [${rule1Raw}, ${rule2Raw}, ${rule3Raw}],\n  "helperPresetsRevision": 10\n}\n`);
    const deleteMiddle = await approveAndCallSetHelperPresets({ revision: 'r10.0', autoRule: { operation: 'delete', id: 'rule-2' } });
    expect(deleteMiddle.isError).toBeFalsy();
    expect(parseResult(deleteMiddle)).toMatchObject({ ok: true, revision: 'r11.0' });
    let diskText = readSettingsText();
    expect(JSON.parse(diskText).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['rule-1', 'rule-3']);
    expect(diskText).toContain(rule1Raw);
    expect(diskText).toContain(rule3Raw);
    expect(diskText).not.toContain('rule-2');

    // 2. Delete first rule (rule-1) from the remaining 2-rule single-line array.
    const deleteFirst = await approveAndCallSetHelperPresets({ revision: 'r11.0', autoRule: { operation: 'delete', id: 'rule-1' } });
    expect(deleteFirst.isError).toBeFalsy();
    expect(parseResult(deleteFirst)).toMatchObject({ ok: true, revision: 'r12.0' });
    diskText = readSettingsText();
    expect(JSON.parse(diskText).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['rule-3']);
    expect(diskText).toContain(`"helperAutoRules": [${rule3Raw}]`);

    // 3. Delete the only remaining rule (rule-3) down to [].
    const deleteOnly = await approveAndCallSetHelperPresets({ revision: 'r12.0', autoRule: { operation: 'delete', id: 'rule-3' } });
    expect(deleteOnly.isError).toBeFalsy();
    expect(parseResult(deleteOnly)).toMatchObject({ ok: true, revision: 'r13.0', rules: [] });
    diskText = readSettingsText();
    expect(JSON.parse(diskText).helperAutoRules).toEqual([]);
    expect(diskText).toContain('"helperAutoRules": []');
    expect(parseResult(await callTool('plain', 'read_helper_auto_rules', {})).rules).toEqual([]);

    // 4. Delete valid rules adjacent to an unrecognized legacy rule (both after and before it).
    const legacyRaw = '{"id": "legacy-retired", "provider": "retired-cli", "startMs": 1.0e3, "futureFlag": true}';
    seedSettingsFile(`{\n  "globalHelperCap": 20,\n  "helperAutoRules": [${rule1Raw}, ${legacyRaw}, ${rule2Raw}],\n  "helperPresetsRevision": 20\n}\n`);

    const deleteAfterLegacy = await approveAndCallSetHelperPresets({ revision: 'r20.0', autoRule: { operation: 'delete', id: 'rule-2' } });
    expect(deleteAfterLegacy.isError).toBeFalsy();
    diskText = readSettingsText();
    expect(JSON.parse(diskText).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['rule-1', 'legacy-retired']);
    expect(diskText).toContain(`${rule1Raw}, ${legacyRaw}`);

    const deleteBeforeLegacy = await approveAndCallSetHelperPresets({ revision: 'r21.0', autoRule: { operation: 'delete', id: 'rule-1' } });
    expect(deleteBeforeLegacy.isError).toBeFalsy();
    diskText = readSettingsText();
    expect(JSON.parse(diskText).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['legacy-retired']);
    expect(diskText).toContain(`"helperAutoRules": [${legacyRaw}]`);
    expect(parseResult(await callTool('plain', 'read_helper_auto_rules', {}))).toMatchObject({ revision: 'r22.0', rules: [] });
  });

  it('handles compact single-line (zero indentation) and CRLF-formatted orchestration-settings.json deletions cleanly', async () => {
    // Compact zero-indentation JSON.
    const compactRule1 = '{"id":"rule-1","provider":"claude-code","startMs":1766707200000,"endMs":1766793600000,"createdAtMs":1766700000000,"zone":"UTC"}';
    const compactRule2 = '{"id":"rule-2","provider":"codex-cli","startMs":1766793600000,"endMs":1766880000000,"createdAtMs":1766700001000,"zone":"UTC"}';
    seedSettingsFile(`{"globalHelperCap":20,"helperAutoRules":[${compactRule1},${compactRule2}],"helperPresetsRevision":5}`);

    const compactDelete = await approveAndCallSetHelperPresets({ revision: 'r5.0', autoRule: { operation: 'delete', id: 'rule-2' } });
    expect(compactDelete.isError).toBeFalsy();
    expect(parseResult(compactDelete)).toMatchObject({ ok: true, revision: 'r6.0' });
    const compactAfter = readSettingsText();
    expect(JSON.parse(compactAfter)).toMatchObject({
      globalHelperCap: 20,
      helperPresetsRevision: 6,
      helperAutoRules: [JSON.parse(compactRule1)],
    });
    expect(compactAfter).toContain(`"helperAutoRules":[${compactRule1}]`);

    // CRLF single-line helperAutoRules array.
    seedSettingsFile(`{\r\n  "globalHelperCap": 20,\r\n  "helperAutoRules": [${rule1Raw}, ${rule2Raw}],\r\n  "helperPresetsRevision": 8\r\n}\r\n`);
    const crlfSingleDelete = await approveAndCallSetHelperPresets({ revision: 'r8.0', autoRule: { operation: 'delete', id: 'rule-2' } });
    expect(crlfSingleDelete.isError).toBeFalsy();
    const crlfSingleAfter = readSettingsText();
    expect(crlfSingleAfter).toContain('\r\n');
    expect(JSON.parse(crlfSingleAfter)).toMatchObject({
      globalHelperCap: 20,
      helperPresetsRevision: 9,
      helperAutoRules: [JSON.parse(rule1Raw)],
    });
    expect(crlfSingleAfter).toContain(`"helperAutoRules": [${rule1Raw}]`);

    // CRLF multiline helperAutoRules array deleting a middle element.
    seedSettingsFile(`{\r\n  "globalHelperCap": 20,\r\n  "helperAutoRules": [\r\n    ${rule1Raw},\r\n    ${rule2Raw},\r\n    ${rule3Raw}\r\n  ],\r\n  "helperPresetsRevision": 12\r\n}\r\n`);
    const crlfMultiDelete = await approveAndCallSetHelperPresets({ revision: 'r12.0', autoRule: { operation: 'delete', id: 'rule-2' } });
    expect(crlfMultiDelete.isError).toBeFalsy();
    const crlfMultiAfter = readSettingsText();
    expect(crlfMultiAfter).toContain('\r\n');
    expect(JSON.parse(crlfMultiAfter).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['rule-1', 'rule-3']);
    expect(crlfMultiAfter).toContain(rule1Raw);
    expect(crlfMultiAfter).toContain(rule3Raw);
  });

  it('exercises sibling mutators post-approval on a single-line disk store: autoRule create/update (priority add/remove), cells, and reset variants', async () => {
    const initial = [
      '{',
      '  "globalHelperCap": 20,',
      `  "helperAutoRules": [${rule1Raw}],`,
      '  "helperPresets": {"claude-code": {"easy": {"model": "opus", "effort": "low"}, "hard": {"model": "sonnet", "effort": "high"}}, "codex-cli": {"easy": {"model": "gpt-6.1-terra", "effort": "low"}}},',
      '  "helperPresetsRevision": 30',
      '}',
      '',
    ].join('\n');
    seedSettingsFile(initial);

    // 1. autoRule create (with priority).
    const createdRes = await approveAndCallSetHelperPresets({
      revision: 'r30.0',
      autoRule: {
        operation: 'create',
        provider: 'codex-cli',
        startMs: 1766880000000,
        endMs: 1766966400000,
        zone: 'UTC',
        priority: 12,
      },
    });
    expect(createdRes.isError).toBeFalsy();
    const createdBody = parseResult(createdRes);
    expect(createdBody).toMatchObject({ ok: true, revision: 'r31.0' });
    const createdRule = createdBody.rules.find((r: { id: string }) => r.id !== 'rule-1');
    expect(createdRule).toMatchObject({ provider: 'codex-cli', priority: 12, zone: 'UTC' });
    expect(readSettingsText()).toContain(rule1Raw);
    expect(JSON.parse(readSettingsText()).helperAutoRules).toHaveLength(2);

    // 2. autoRule update: change provider/window and update priority.
    const updatedWithPriority = await approveAndCallSetHelperPresets({
      revision: 'r31.0',
      autoRule: {
        operation: 'update',
        id: createdRule.id,
        provider: 'antigravity-cli',
        startMs: 1766880000000,
        endMs: 1767052800000,
        zone: 'America/New_York',
        priority: -5,
      },
    });
    expect(updatedWithPriority.isError).toBeFalsy();
    const updatedBody1 = parseResult(updatedWithPriority);
    expect(updatedBody1).toMatchObject({ ok: true, revision: 'r32.0' });
    const updated1 = updatedBody1.rules.find((r: { id: string }) => r.id === createdRule.id);
    expect(updated1).toMatchObject({
      id: createdRule.id,
      createdAtMs: createdRule.createdAtMs,
      provider: 'antigravity-cli',
      zone: 'America/New_York',
      priority: -5,
    });
    expect(readSettingsText()).toContain(rule1Raw);

    // 3. autoRule update: omit priority -> removes priority from disk (default 0 on read).
    const updatedWithoutPriority = await approveAndCallSetHelperPresets({
      revision: 'r32.0',
      autoRule: {
        operation: 'update',
        id: createdRule.id,
        provider: 'antigravity-cli',
        startMs: 1766880000000,
        endMs: 1767052800000,
        zone: 'America/New_York',
      },
    });
    expect(updatedWithoutPriority.isError).toBeFalsy();
    expect(parseResult(updatedWithoutPriority)).toMatchObject({ ok: true, revision: 'r33.0' });
    const diskRulesAfterClear = JSON.parse(readSettingsText()).helperAutoRules as Array<Record<string, unknown>>;
    const clearedDiskRule = diskRulesAfterClear.find((r) => r.id === createdRule.id);
    expect(clearedDiskRule).toBeDefined();
    expect(clearedDiskRule).not.toHaveProperty('priority');
    const listedAfterClear = parseResult(await callTool('plain', 'read_helper_auto_rules', {}));
    expect(listedAfterClear.rules.find((r: { id: string }) => r.id === createdRule.id)?.priority).toBe(0);

    // 4. cells mutation (including Copilot cell with effort: null).
    const cellsRes = await approveAndCallSetHelperPresets({
      revision: 'r33.0',
      cells: [
        { provider: 'claude-code', difficulty: 'medium', model: 'opus', effort: 'medium' },
        { provider: 'copilot-cli', difficulty: 'minimum', model: 'claude-haiku-4.5', effort: null },
      ],
    });
    expect(cellsRes.isError).toBeFalsy();
    expect(parseResult(cellsRes)).toMatchObject({ ok: true, revision: 'r34.0' });
    let diskPresets = JSON.parse(readSettingsText()).helperPresets;
    expect(diskPresets['claude-code'].medium).toEqual({ model: 'opus', effort: 'medium' });
    expect(diskPresets['copilot-cli'].minimum).toEqual({ model: 'claude-haiku-4.5', effort: null });
    const readPresets = parseResult(await callTool('plain', 'read_helper_presets', {}));
    expect(readPresets.revision).toBe('r34.0');
    expect(readPresets.providers['claude-code'].cells.medium.custom).toEqual({ model: 'opus', effort: 'medium' });
    expect(readPresets.providers['copilot-cli'].cells.minimum.custom).toEqual({ model: 'claude-haiku-4.5', effort: null });

    // 5. reset { provider, difficulty }.
    const resetCellRes = await approveAndCallSetHelperPresets({
      revision: 'r34.0',
      reset: { provider: 'claude-code', difficulty: 'easy' },
    });
    expect(resetCellRes.isError).toBeFalsy();
    expect(parseResult(resetCellRes)).toMatchObject({ ok: true, revision: 'r35.0' });
    diskPresets = JSON.parse(readSettingsText()).helperPresets;
    expect(diskPresets['claude-code']).toEqual({
      hard: { model: 'sonnet', effort: 'high' },
      medium: { model: 'opus', effort: 'medium' },
    });
    expect(diskPresets['codex-cli']).toEqual({ easy: { model: 'gpt-6.1-terra', effort: 'low' } });
    expect(diskPresets['copilot-cli']).toEqual({ minimum: { model: 'claude-haiku-4.5', effort: null } });

    // 6. reset { provider }.
    const resetProviderRes = await approveAndCallSetHelperPresets({
      revision: 'r35.0',
      reset: { provider: 'claude-code' },
    });
    expect(resetProviderRes.isError).toBeFalsy();
    expect(parseResult(resetProviderRes)).toMatchObject({ ok: true, revision: 'r36.0' });
    diskPresets = JSON.parse(readSettingsText()).helperPresets;
    expect(diskPresets).not.toHaveProperty('claude-code');
    expect(diskPresets['codex-cli']).toEqual({ easy: { model: 'gpt-6.1-terra', effort: 'low' } });
    expect(diskPresets['copilot-cli']).toEqual({ minimum: { model: 'claude-haiku-4.5', effort: null } });

    // 7. reset {} (all providers), preserving unrelated cap and helperAutoRules.
    const resetAllRes = await approveAndCallSetHelperPresets({
      revision: 'r36.0',
      reset: {},
    });
    expect(resetAllRes.isError).toBeFalsy();
    expect(parseResult(resetAllRes)).toMatchObject({ ok: true, revision: 'r37.0' });
    const finalDisk = JSON.parse(readSettingsText());
    expect(finalDisk.globalHelperCap).toBe(20);
    expect(finalDisk.helperPresets).toEqual({});
    expect(finalDisk.helperPresetsRevision).toBe(37);
    expect(finalDisk.helperAutoRules).toHaveLength(2);
    expect(readSettingsText()).toContain(rule1Raw);
  });

  it('refuses a stale revision post-approval and leaves orchestration-settings.json untouched on disk', async () => {
    const initial = [
      '{',
      '  "globalHelperCap": 20,',
      `  "helperAutoRules": [${rule1Raw}, ${rule2Raw}],`,
      '  "helperPresetsRevision": 114',
      '}',
      '',
    ].join('\n');
    seedSettingsFile(initial);

    // Case 1: Directly stale revision approved and replayed.
    const staleResult = await approveAndCallSetHelperPresets({
      revision: 'r113.0',
      autoRule: { operation: 'delete', id: 'rule-2' },
    });
    expect(staleResult.isError).toBe(true);
    const staleBody = parseResult(staleResult);
    expect(staleBody).toMatchObject({
      ok: false,
      code: 'helper_routing_stale',
      revision: 'r114.0',
    });
    expect(staleBody.rules.map((r: { id: string }) => r.id)).toEqual(['rule-1', 'rule-2']);
    expect(readSettingsText()).toBe(initial);

    // Case 2: Call A asks at r114.0, Call B commits at r114.0 -> r115.0, then Call A is approved and replayed.
    const callAArgs = { revision: 'r114.0', autoRule: { operation: 'delete', id: 'rule-1' } };
    const askA = await callTool('dispatcher', 'set_helper_presets', callAArgs);
    expect(askA.isError).toBe(true);
    const requestA = listGrantRequests().find((req) => req.details?.includes('rule-1'))!;
    expect(requestA).toBeDefined();

    const commitB = await approveAndCallSetHelperPresets({
      revision: 'r114.0',
      autoRule: { operation: 'delete', id: 'rule-2' },
    });
    expect(commitB.isError).toBeFalsy();
    const afterBText = readSettingsText();
    expect(JSON.parse(afterBText).helperPresetsRevision).toBe(115);

    takeGrantRequest(requestA.requestId, true);
    const replayA = await callTool('dispatcher', 'set_helper_presets', callAArgs);
    expect(replayA.isError).toBe(true);
    expect(parseResult(replayA)).toMatchObject({
      ok: false,
      code: 'helper_routing_stale',
      revision: 'r115.0',
    });
    expect(readSettingsText()).toBe(afterBText);
  });
});
