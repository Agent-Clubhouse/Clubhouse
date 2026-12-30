import { holdSettingsPublication } from '../../../../../test/hold-settings-publication';
import { removeTestTempDirSync } from '../../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const data = vi.hoisted(() => ({ dir: '', nativeTheme: { shouldUseDarkColors: true }, windowSends: [vi.fn(), vi.fn()], annexBroadcast: vi.fn() }));
vi.mock('electron', () => ({ nativeTheme: data.nativeTheme, app: { isPackaged: false, getPath: () => data.dir }, BrowserWindow: { getAllWindows: () => data.windowSends.map((send) => ({ isDestroyed: () => false, webContents: { send } })) } }));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('../dispatcher-gate', async (original) => ({ ...await original<typeof import('../dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'dispatcher' }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../agent-config', () => ({ getDurableConfig: async () => ({ name: 'Agent' }) }));
vi.mock('../../../telemetry/feature-events', () => ({ themeChanged: vi.fn() }));
vi.mock('../../annex-server', () => ({ broadcastThemeChanged: data.annexBroadcast }));

import { registerThemeTools } from './theme-tools';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import * as themeService from '../../theme-service';
const { changeSelection, getSettings, saveSettings } = themeService;
import { resetAllSettingsStoresForTests } from '../../settings-store';
import { syncPluginThemes } from '../../plugin-theme-store';
import { _resetGrantRequestsForTesting, callKey, dropCallApprovalsFor, hasCallApproval, listGrantRequests, takeGrantRequest } from '../../grant-requests';
import { GRANT_REQUEST_TTL_MS } from '../../../../shared/grant-requests';
import { updateAgentGrantChanges } from '../../agent-grants-store';
import { IPC } from '../../../../shared/ipc-channels';
import * as updates from '../../update-settings';

const invoke = (id = 'dispatcher', theme_id = 'nord') => callTool(id, 'set_theme', { theme_id });

beforeEach(() => {
  data.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-tools-'));
  vi.clearAllMocks();
  resetAllSettingsStoresForTests();
  _resetGrantRequestsForTesting();
  _resetForTesting();
  syncPluginThemes([{ id: 'plugin:test:ocean', name: 'Ocean', type: 'dark' }, { id: 'custom:mine', name: 'Mine', type: 'light' }]);
  registerThemeTools();
  for (const id of ['dispatcher', 'plain']) agentRegistry.register(id, { projectPath: data.dir, orchestrator: 'claude-code', runtime: 'chat' });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  _resetGrantRequestsForTesting();
  await updateAgentGrantChanges('plain', () => undefined);
  for (const id of ['dispatcher', 'plain']) agentRegistry.untrack(id);
  syncPluginThemes([]);
  removeTestTempDirSync(data.dir);
});

describe('set_theme', () => {
  it('offers the Dispatcher the tool and enforces approval before saving and applying it', async () => {
    expect(getScopedToolList('dispatcher').map((tool) => tool.name)).toContain('set_theme');
    expect(JSON.stringify(await invoke())).toContain('Needs you');
    expect(getSettings().themeId).toBe('catppuccin-mocha');
    for (const send of data.windowSends) expect(send).not.toHaveBeenCalled();
    expect(data.annexBroadcast).not.toHaveBeenCalled();
    const [request] = listGrantRequests();
    expect(request).toMatchObject({ toolName: 'set_theme', argumentsText: JSON.stringify({ theme_id: 'nord' }, null, 2) });
    expect(JSON.stringify(await invoke('dispatcher', 'dracula'))).toContain('Needs you');
    const otherRequest = listGrantRequests().find((pending) => pending.requestId !== request.requestId)!;
    expect(otherRequest.argumentsText).toBe(JSON.stringify({ theme_id: 'dracula' }, null, 2));
    takeGrantRequest(request.requestId, true);
    expect(JSON.stringify(await invoke('dispatcher', 'dracula'))).toContain('Needs you');
    expect(getSettings().themeId).toBe('catppuccin-mocha');
    expect((await invoke()).isError).toBeFalsy();
    expect(getSettings().themeId).toBe('nord');
    for (const send of data.windowSends) {
      expect(send).toHaveBeenCalledExactlyOnceWith(IPC.APP.THEME_CHANGED);
    }
    expect(data.annexBroadcast).toHaveBeenCalledOnce();
    takeGrantRequest(otherRequest.requestId, true);
    expect((await invoke('dispatcher', 'dracula')).isError).toBeFalsy();
    expect(getSettings().themeId).toBe('dracula');
    for (const send of data.windowSends) expect(send).toHaveBeenCalledTimes(2);
    expect(data.annexBroadcast).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(await invoke())).toContain('Needs you');
  });

  it('reports a Preview flip during an approved concrete write as a refusal', async () => {
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    const setPreview = (previewChannel: boolean) => updates.updateSettings((current) => ({ ...current, previewChannel }));
    await setPreview(true);
    await changeSelection({ pairedThemes: true });
    expect(JSON.stringify(await invoke())).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    const file = path.join(data.dir, 'theme-settings.json');
    const before = fs.readFileSync(file, 'utf8');
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); await setPreview(false); });
      return handle;
    });
    try {
      const refused = await invoke();
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain('Preview changed while saving');
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(data.annexBroadcast).not.toHaveBeenCalled();
      expect(JSON.stringify(await invoke())).toContain('Needs you');
      takeGrantRequest(listGrantRequests()[0].requestId, true);
      expect((await invoke()).isError).toBeFalsy();
      expect(getSettings()).toEqual({ themeId: 'nord' });
      await setPreview(true);
      expect(getSettings()).toMatchObject({ themeId: 'catppuccin-mocha', paired: { pairId: 'catppuccin' } });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['theme', 'Preview'])('orders an approved MCP save with %s rename held', async (first) => {
    vi.stubEnv('CLUBHOUSE_TEST_STABLE_BUILD', '1');
    const preview = (previewChannel: boolean) => updates.updateSettings((current) => ({ ...current, previewChannel }));
    await preview(true);
    await saveSettings({ themeId: 'daffodil' });
    await changeSelection({ pairedThemes: true });
    expect(JSON.stringify(await invoke())).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    const select = () => invoke();
    const disable = () => preview(false);
    const themeFile = 'theme-settings.json', previewFile = 'update-settings.json';
    if (first === 'theme') {
      const [theme, update] = await holdSettingsPublication(data.dir, themeFile, previewFile, select, disable);
      expect(theme.status).toBe('fulfilled');
      if (theme.status === 'fulfilled') expect(theme.value.isError).toBeFalsy();
      expect(update.status).toBe('fulfilled');
    } else {
      const [update, theme] = await holdSettingsPublication(data.dir, previewFile, themeFile, disable, select);
      expect(update.status).toBe('fulfilled');
      expect(theme).toMatchObject({ status: 'fulfilled', value: { isError: true } });
      expect(JSON.stringify(theme)).toContain('Preview changed while saving');
      expect(data.annexBroadcast).not.toHaveBeenCalled();
    }
    expect(getSettings()).toEqual({ themeId: 'daffodil' });
  });

  it('uses the chosen original side in pair mode only after approval, then restores the previous single', async () => {
    await saveSettings({ themeId: 'daffodil' });
    await changeSelection({ pairedThemes: true });
    await changeSelection({ appearance: 'dark' });
    const oldId = 'plugin:winter-themes:polar-night';
    expect(JSON.stringify(await invoke('dispatcher', oldId))).toContain('Needs you');
    expect(getSettings()).toMatchObject({ themeId: 'seattle', paired: { pairId: 'daffodil' } });
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    expect((await invoke('dispatcher', oldId)).isError).toBeFalsy();
    expect(getSettings()).toMatchObject({ themeId: 'polar-night', paired: { pairId: 'frost', appearance: 'dark' } });
    expect(data.annexBroadcast).toHaveBeenCalledOnce();
    await changeSelection({ pairedThemes: false });
    expect(getSettings()).toEqual({ themeId: 'daffodil' });
  });

  it('preserves Match my computer for an approved pair_id and returns a concrete theme ID', async () => {
    await changeSelection({ pairedThemes: true });
    await changeSelection({ appearance: 'system' });
    const invokePair = () => callTool('dispatcher', 'set_theme', { pair_id: 'graphite' });
    expect(JSON.stringify(await invokePair())).toContain('Needs you');
    expect(getSettings().paired?.pairId).toBe('catppuccin');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    expect(JSON.stringify(await invokePair())).toContain('redmond');
    expect(getSettings()).toMatchObject({ themeId: 'redmond', paired: { pairId: 'graphite', appearance: 'system' } });
  });

  it('reports a known refusal when Paired themes is disabled ahead of an approved pair write', async () => {
    await changeSelection({ pairedThemes: true });
    const invokePair = () => callTool('dispatcher', 'set_theme', { pair_id: 'graphite' });
    expect(asksPerson(await invokePair())).toBe(true);
    takeGrantRequest(listGrantRequests()[0].requestId, true);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const disable = changeSelection({ pairedThemes: false }, { prepare: () => gate, check: () => undefined });
    const enqueue = vi.spyOn(themeService, 'changeSelection');
    try {
      const call = invokePair();
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledWith({ pairId: 'graphite' }, expect.anything()));
      release();
      await disable;
      const refused = await call;
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain('Paired themes are disabled');
      expect(JSON.stringify(refused)).toContain('Preview');
      expect(JSON.stringify(refused)).not.toContain('may or may not');
      expect(getSettings()).toEqual({ themeId: 'catppuccin-mocha' });
      expect(onDisk()).toBe('catppuccin-mocha');
      expect(broadcasts()).toBe(0);
      expect(asksPerson(await invokePair())).toBe(false);

      await changeSelection({ pairedThemes: true });
      expect(asksPerson(await invokePair())).toBe(true);
    } finally {
      release();
      enqueue.mockRestore();
    }
  });

  it('still reports uncertainty when storage fails during an approved pair write', async () => {
    await changeSelection({ pairedThemes: true });
    const invokePair = () => callTool('dispatcher', 'set_theme', { pair_id: 'graphite' });
    expect(asksPerson(await invokePair())).toBe(true);
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('write failed'));
    try {
      const result = await invokePair();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('may or may not have been saved');
      expect(broadcasts()).toBe(0);
    } finally {
      rename.mockRestore();
    }
  });

  it('refuses missing, unknown and combined operands without consuming an exact approval', async () => {
    await changeSelection({ pairedThemes: true });
    expect(JSON.stringify(await invoke())).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    for (const args of [
      {},
      { theme_id: 'nord', extra: true },
      { pair_id: 'graphite', extra: true },
      { theme_id: 'nord', pair_id: 'graphite' },
    ]) {
      const result = await callTool('dispatcher', 'set_theme', args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('Needs you');
    }
    expect(listGrantRequests()).toEqual([]);
    expect(data.annexBroadcast).not.toHaveBeenCalled();
    expect(getSettings().themeId).toBe('catppuccin-mocha');
    expect((await invoke()).isError).toBeFalsy();
    expect(getSettings().themeId).toBe('nord');
  });

  it('rejects unknown ids before asking, listing built-in, plugin and custom ids', async () => {
    const result = await invoke('dispatcher', 'missing');
    expect(result.isError).toBe(true);
    for (const id of ['nord', 'plugin:test:ocean', 'custom:mine']) expect(JSON.stringify(result)).toContain(id);
    expect(JSON.stringify(result)).not.toContain('Valid pair_ids');
    await changeSelection({ pairedThemes: true });
    const paired = JSON.stringify(await callTool('dispatcher', 'set_theme', { pair_id: 'missing' }));
    expect(paired).toContain('Valid pair_ids: catppuccin');
    expect(paired).toContain('horizon, frost');
    expect(paired).toContain('graphite');
    expect(listGrantRequests()).toEqual([]);
    expect(getSettings().themeId).toBe('catppuccin-mocha');
  });

  it('hides and refuses the tool without a grant, and accepts installed plugin and custom themes with Allow', async () => {
    expect(getScopedToolList('plain').map((tool) => tool.name)).not.toContain('set_theme');
    expect((await invoke('plain')).isError).toBe(true);
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }] }));
    expect(getScopedToolList('plain').map((tool) => tool.name)).toContain('set_theme');
    for (const id of ['plugin:test:ocean', 'custom:mine']) {
      expect((await invoke('plain', id)).isError).toBeFalsy();
      expect(getSettings().themeId).toBe(id);
    }
    expect(listGrantRequests()).toEqual([]);
    await updateAgentGrantChanges('plain', () => undefined);
  });

  it('refuses a theme removed while its approval waits', async () => {
    await invoke('dispatcher', 'plugin:test:ocean');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    syncPluginThemes([]);
    expect((await invoke('dispatcher', 'plugin:test:ocean')).isError).toBe(true);
    expect(getSettings().themeId).toBe('catppuccin-mocha');
  });
});

describe('set_theme with an old pack id (#2755)', () => {
  it('saves and reports the built-in', async () => {
    await updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }] }));
    const result = await invoke('plain', 'plugin:neon-themes:cyberpunk');
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).toContain('neon-cyberpunk');
    expect(getSettings().themeId).toBe('neon-cyberpunk');
  });
});

const setWrite = (mode: 'allow' | 'ask' | 'off') => updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode }] }));
const onDisk = () => JSON.parse(fs.readFileSync(path.join(data.dir, 'theme-settings.json'), 'utf-8')).themeId as string;
const asksPerson = (result: unknown) => JSON.stringify(result).includes('Needs you');
const broadcasts = () => data.annexBroadcast.mock.calls.length;

/** Hold the settings write queue behind another save, queue set_theme behind it, change the grant, then release. */
async function behindHeldSave(change: () => Promise<unknown> | void, agent = 'plain', theme = 'nord') {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const blocker = saveSettings({ themeId: 'dracula' }, { prepare: () => gate, check: () => undefined });
  const enqueue = vi.spyOn(themeService, 'saveSettings');
  try {
    const call = invoke(agent, theme);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledWith({ themeId: theme }, expect.anything()));
    expect(getSettings().themeId).not.toBe(theme);
    await change();
    release();
    await blocker;
    return await call;
  } finally {
    release();
    enqueue.mockRestore();
  }
}

async function approveWaiting(agent = 'plain', theme = 'nord') {
  expect(asksPerson(await invoke(agent, theme))).toBe(true);
  const request = listGrantRequests().find((r) => r.agentId === agent && r.argumentsText === JSON.stringify({ theme_id: theme }, null, 2))!;
  takeGrantRequest(request.requestId, true);
}

describe('set_theme when the grant changes while the save waits', () => {
  it('refuses a pair_id queued before the agent’s write grant is revoked', async () => {
    await changeSelection({ pairedThemes: true });
    await setWrite('allow');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const blocker = saveSettings({ themeId: 'dracula' }, { prepare: () => gate, check: () => undefined });
    const enqueue = vi.spyOn(themeService, 'changeSelection');
    try {
      const call = callTool('plain', 'set_theme', { pair_id: 'frost' });
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledWith({ pairId: 'frost' }, expect.anything()));
      await setWrite('off');
      release();
      await blocker;
      expect((await call).isError).toBe(true);
      expect(onDisk()).toBe('dracula');
      expect(getSettings().paired?.pairId).toBe('dracula');
      expect(broadcasts()).toBe(0);
    } finally {
      release();
      enqueue.mockRestore();
    }
  });

  it('Allow then Ask first: writes nothing and asks in Needs you', async () => {
    await setWrite('allow');
    const result = await behindHeldSave(() => setWrite('ask'));
    expect(asksPerson(result)).toBe(true);
    expect(onDisk()).toBe('dracula');
    expect(getSettings().themeId).toBe('dracula');
    expect(broadcasts()).toBe(0);
    expect(listGrantRequests()).toMatchObject([{ toolName: 'set_theme', agentId: 'plain', argumentsText: JSON.stringify({ theme_id: 'nord' }, null, 2) }]);
  });

  it('Allow then Ask first, then approved: the same call writes exactly once', async () => {
    await setWrite('allow');
    await behindHeldSave(() => setWrite('ask'));
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    expect((await invoke('plain')).isError).toBeFalsy();
    expect(onDisk()).toBe('nord');
    expect(broadcasts()).toBe(1);
    expect(asksPerson(await invoke('plain'))).toBe(true);
    expect(broadcasts()).toBe(1);
  });

  it('Allow then Ask first, then declined: nothing written', async () => {
    await setWrite('allow');
    await behindHeldSave(() => setWrite('ask'));
    takeGrantRequest(listGrantRequests()[0].requestId, false);
    expect(asksPerson(await invoke('plain'))).toBe(true);
    expect(onDisk()).toBe('dracula');
    expect(broadcasts()).toBe(0);
  });

  it('Allow then Deny: refused, nothing written, nothing asked', async () => {
    await setWrite('allow');
    const result = await behindHeldSave(() => setWrite('off'));
    expect(result.isError).toBe(true);
    expect(onDisk()).toBe('dracula');
    expect(listGrantRequests()).toEqual([]);
    expect(broadcasts()).toBe(0);
  });

  it('Allow then revoked: refused, nothing written, nothing asked', async () => {
    await setWrite('allow');
    const result = await behindHeldSave(() => updateAgentGrantChanges('plain', () => undefined));
    expect(result.isError).toBe(true);
    expect(onDisk()).toBe('dracula');
    expect(listGrantRequests()).toEqual([]);
  });

  it('an approval this call holds still writes when the grant stays Ask first', async () => {
    await setWrite('ask');
    await approveWaiting();
    const result = await behindHeldSave(() => undefined);
    expect(result.isError).toBeFalsy();
    expect(onDisk()).toBe('nord');
    expect(broadcasts()).toBe(1);
  });

  it('an approval this call holds does not survive a permission change while it waits', async () => {
    await setWrite('ask');
    await approveWaiting();
    expect(asksPerson(await behindHeldSave(() => setWrite('ask')))).toBe(true);
    expect(onDisk()).toBe('dracula');
    await approveWaiting();
    expect(asksPerson(await behindHeldSave(() => dropCallApprovalsFor('plain')))).toBe(true);
    expect(onDisk()).toBe('dracula');
    expect(broadcasts()).toBe(0);
  });
  it('asks again in Needs you, and writes nothing, when the permission changes again after a second-round approval', async () => {
    await setWrite('allow');
    const hold = () => { let release: () => void = () => undefined; const gate = new Promise<void>((resolve) => { release = resolve; }); return { gate, release: () => release() }; };
    const first = hold(), second = hold();
    const blocker1 = saveSettings({ themeId: 'dracula' }, { prepare: () => first.gate, check: () => undefined });
    const enqueue = vi.spyOn(themeService, 'saveSettings');
    const attempts = () => enqueue.mock.calls.filter(([settings]) => settings.themeId === 'nord').length;
    const call = invoke('plain');
    try {
      await vi.waitFor(() => expect(attempts()).toBe(1));
      // A second held save, so the call's retry waits behind it.
      const blocker2 = saveSettings({ themeId: 'dracula' }, { prepare: () => second.gate, check: () => undefined });
      await setWrite('ask');
      // The person approves this exact call while the first attempt waits.
      expect(asksPerson(await invoke('plain'))).toBe(true);
      takeGrantRequest(listGrantRequests()[0].requestId, true);
      first.release();
      await blocker1;
      await vi.waitFor(() => expect(attempts()).toBe(2));
      expect(hasCallApproval(callKey('plain', 'set_theme', { theme_id: 'nord' }))).toBe(false);
      // The permission changes again before the retry writes.
      await setWrite('ask');
      second.release();
      await blocker2;
    } finally {
      first.release();
      second.release();
      enqueue.mockRestore();
    }
    const result = await call;
    expect(asksPerson(result)).toBe(true);
    expect(onDisk()).toBe('dracula');
    expect(getSettings().themeId).toBe('dracula');
    expect(broadcasts()).toBe(0);
    expect(listGrantRequests()).toMatchObject([{ toolName: 'set_theme', agentId: 'plain', argumentsText: JSON.stringify({ theme_id: 'nord' }, null, 2) }]);
    // Asking created no approval: only the person's answer can.
    expect(hasCallApproval(callKey('plain', 'set_theme', { theme_id: 'nord' }))).toBe(false);
  });
});

describe('set_theme approvals', () => {
  it('an unanswered request does not let the call write', async () => {
    await setWrite('ask');
    expect(asksPerson(await invoke('plain'))).toBe(true);
    expect(asksPerson(await invoke('plain'))).toBe(true);
    expect(listGrantRequests()).toHaveLength(1);
    expect(getSettings().themeId).toBe('catppuccin-mocha');
  });

  it('an expired approval does not count', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await setWrite('ask');
    await approveWaiting();
    vi.setSystemTime(Date.now() + GRANT_REQUEST_TTL_MS + 1000);
    expect(asksPerson(await invoke('plain'))).toBe(true);
    expect(getSettings().themeId).toBe('catppuccin-mocha');
    expect(broadcasts()).toBe(0);
  });

  it('an approval for another call or another agent does not count', async () => {
    await setWrite('ask');
    await approveWaiting('plain', 'dracula');
    expect(asksPerson(await invoke('plain', 'nord'))).toBe(true);
    await approveWaiting('dispatcher', 'nord');
    expect(asksPerson(await invoke('plain', 'nord'))).toBe(true);
    expect(getSettings().themeId).toBe('catppuccin-mocha');
    expect(broadcasts()).toBe(0);
  });

  it('one approval lets only one of two identical calls write', async () => {
    await setWrite('ask');
    await approveWaiting();
    const results = await Promise.all([invoke('plain'), invoke('plain')]);
    expect(results.filter((r) => !r.isError && !asksPerson(r))).toHaveLength(1);
    expect(results.filter(asksPerson)).toHaveLength(1);
    expect(onDisk()).toBe('nord');
    expect(broadcasts()).toBe(1);
  });

  it('reports a saved theme as saved when notifying windows fails afterwards', async () => {
    await setWrite('allow');
    data.annexBroadcast.mockImplementationOnce(() => { throw new Error('annex down'); });
    const result = await invoke('plain');
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ theme_id: 'nord', saved: true });
    expect(onDisk()).toBe('nord');
  });
});
