import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
const calls = vi.hoisted(() => ({ getters: [] as ReturnType<typeof vi.fn>[] }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-store', async original => {
  const actual = await original<typeof import('./settings-store')>();
  return { ...actual, createSettingsStore: (...args: Parameters<typeof actual.createSettingsStore>) => {
    const store = actual.createSettingsStore(...args), get = vi.fn(store.get); calls.getters.push(get); return { ...store, get };
  } };
});
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) }; });
import { resetAllSettingsStoresForTests } from './settings-store';
import * as orchestrators from './orchestrator-settings';
import * as headless from './headless-settings';
import * as sessions from './session-settings';
import * as runtimeSettings from './chat-runtime-settings';
import { resolveLaunchRuntimePreference } from './agent-runtime/launch-runtime-preference';
import { getStoredSettings as getFlags } from './experimental-settings';
import * as accessSettings from './free-agent-settings';
import { chatIdleSettings } from './chat-idle-settings';
import { captureAgentAppDefaults } from './remote-agent-app-defaults-source';
import { AGENT_APP_DEFAULTS_LIMITS, isAgentAppDefaultsSnapshot, type AgentAppDefaultsView } from '../../shared/remote-agent-app-defaults';

const names = ['orchestrator-settings.json', 'experimental-settings.json', 'chat-runtime-settings.json', 'headless-settings.json', 'free-agent-settings.json', 'chat-idle-settings.json', 'session-settings.json'];
let root: string, actualRead: typeof fs.readSync;
const write = (name: string, value: unknown) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
const disk = () => Object.fromEntries(fs.readdirSync(root).map(name => { const file = path.join(root, name), stat = fs.lstatSync(file); return [name, { ino: stat.ino, mtime: stat.mtimeMs, bytes: stat.isFile() ? fs.readFileSync(file).toString('base64') : null }]; }));
function view(): AgentAppDefaultsView {
  const result = captureAgentAppDefaults().snapshot(); expect(isAgentAppDefaultsSnapshot(result)).toBe(true);
  if (result.state !== 'recorded') throw new Error('fixture unavailable'); return result;
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-app-defaults-')); vi.spyOn(app, 'getPath').mockImplementation(key => { if (key !== 'userData') throw new Error('unexpected path'); return root; });
  resetAllSettingsStoresForTests(); calls.getters.forEach(get => get.mockClear());
  const actual = await vi.importActual<typeof import('fs')>('fs'); actualRead = actual.readSync;
  vi.mocked(fs.openSync).mockReset().mockImplementation(actual.openSync); vi.mocked(fs.readSync).mockReset().mockImplementation(actual.readSync);
});
afterEach(() => { resetAllSettingsStoresForTests(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
describe('passive app-defaults primaries and effective evidence', () => {
  it('reports verified defaults without cold getters, detection, recovery, cache warming or writes', () => {
    fs.writeFileSync(path.join(root, '.session-settings.json.tmp-other'), 'do not sweep'); const before = disk(), result = view();
    expect(result.enabledProviders).toMatchObject({ stored: { state: 'absent', source: 'missing' }, default: ['claude-code'], resolved: { value: ['claude-code'], source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
    expect(result.quickMode).toMatchObject({ default: 'headless', resolved: { value: 'headless' } });
    expect(result.access).toMatchObject({ default: 'ask', resolved: { value: 'ask' }, effective: { state: 'unavailable' } });
    expect(result.idleMinutes).toMatchObject({ default: 30, resolved: { value: 30 }, effective: { state: 'observed', value: 30, source: 'primary' } });
    expect(result.promptForName).toMatchObject({ default: false, resolved: { value: false }, effective: { state: 'unavailable' } });
    expect(result.providers.map(p => p.hooks.resolved)).toEqual([true, false, false, false].map(value => ({ state: 'resolved', value, source: 'default' })));
    expect(result.providers.every(p => p.runtime.effective.state === 'observed' && p.runtime.effective.value === 'chat')).toBe(true);
    expect(calls.getters.every(get => get.mock.calls.length === 0)).toBe(true); expect(disk()).toEqual(before);
    expect(vi.mocked(fs.openSync).mock.calls.every(([file]) => names.includes(path.basename(String(file))) && path.dirname(String(file)) === root)).toBe(true);
  });
  it('keeps this unit aligned with ordinary local defaults and hook resolution', () => {
    const result = view();
    expect(result.enabledProviders.default).toEqual(orchestrators.getSettings().enabled);
    expect(result.quickMode.default).toBe(headless.getSpawnMode());
    expect(result.access.default).toBe(accessSettings.getDefaultAccess());
    expect(result.idleMinutes.default).toBe(chatIdleSettings.getSettings().idleTimeoutMinutes);
    expect(result.promptForName.default).toBe(sessions.getSettings().promptForName);
    for (const p of result.providers) {
      expect(p.hooks.default).toBe(orchestrators.resolveHookServerEnabled(orchestrators.getSettings(), p.id));
      expect(p.runtime.default).toBe(resolveLaunchRuntimePreference(p.id).mode);
    }
  });
  it('does not create a missing userData directory', () => {
    fs.rmdirSync(root); const result = view();
    expect(result.promptForName.stored).toEqual({ state: 'absent', source: 'missing' });
    expect(fs.existsSync(root)).toBe(false); expect(calls.getters.every(get => get.mock.calls.length === 0)).toBe(true);
  });
  it('keeps saved false, empty enabled list and Never=0 distinct from defaults, without leaking siblings', () => {
    write('orchestrator-settings.json', { enabled: [], hookServerEnabled: { 'claude-code': false, 'codex-cli': true }, autoDetected: true, secret: 'PRIVATE_TOKEN' });
    write('headless-settings.json', { defaultMode: 'interactive', enabled: true, projectOverrides: { '/PRIVATE_PROJECT': 'headless' } });
    write('session-settings.json', { promptForName: true, projectOverrides: { '/PRIVATE_PROJECT': false } });
    write('free-agent-settings.json', { defaultAccess: 'full_access', defaultMode: 'skip-all', projectOverrides: { '/PRIVATE_PROJECT': 'auto' } });
    write('chat-idle-settings.json', { idleTimeoutMinutes: 0 });
    write('chat-runtime-settings.json', { 'codex-cli': { mode: 'terminal', binary: '/PRIVATE_BINARY' } });
    const before = disk(), result = view();
    expect(result.enabledProviders).toMatchObject({ stored: { value: [] }, default: ['claude-code'], resolved: { value: [], source: 'stored' } });
    expect(result.providers[0].hooks).toMatchObject({ stored: { value: false }, default: true, resolved: { value: false } });
    expect(result.providers[1].hooks.resolved).toMatchObject({ value: true });
    expect(result.providers[1].runtime).toMatchObject({ stored: { value: 'terminal' }, default: 'chat', resolved: { value: 'terminal' }, effective: { value: 'terminal' } });
    expect(result.quickMode).toMatchObject({ stored: { value: 'interactive' }, resolved: { value: 'interactive', source: 'stored' } });
    expect(result.access).toMatchObject({ stored: { value: 'full_access' }, default: 'ask', resolved: { value: 'full_access' }, effective: { state: 'unavailable' } });
    expect(result.idleMinutes).toMatchObject({ stored: { value: 0 }, default: 30, resolved: { value: 0 }, effective: { value: 0 } });
    expect(result.promptForName.resolved).toMatchObject({ value: true });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|projectOverrides|autoDetected|skip-all|binary|secret/); expect(disk()).toEqual(before);
  });
  it.each([false, true])('resolves legacy quick enabled=%s without migrating or editing the primary', enabled => {
    write('headless-settings.json', { enabled }); const before = disk(), result = view();
    expect(result.quickMode).toMatchObject({ stored: { state: 'absent', source: 'field' }, resolved: { value: enabled ? 'headless' : 'interactive', source: 'legacy' } });
    expect(result.legacyQuickEnabled).toEqual({ state: 'stored', value: enabled }); expect(disk()).toEqual(before);
  });
  it('reports removed structured quick mode as stored legacy evidence with the local interactive resolution', () => {
    write('headless-settings.json', { defaultMode: 'structured' }); const before = disk();
    expect(view().quickMode).toMatchObject({ stored: { value: 'structured' }, resolved: { value: 'interactive', source: 'legacy' } }); expect(disk()).toEqual(before);
  });
  it('applies the Chat gate separately from saved provider modes, even when runtime metadata is broken', () => {
    write('experimental-settings.json', { chat: false }); fs.writeFileSync(path.join(root, 'chat-runtime-settings.json'), '{broken'); const result = view();
    expect(result.chatEnabled).toMatchObject({ stored: { value: false }, default: true, resolved: { value: false }, effective: { value: false } });
    for (const provider of result.providers) expect(provider.runtime).toMatchObject({ stored: { state: 'unavailable' }, resolved: { value: 'terminal', source: 'gate' }, effective: { value: 'terminal' } });
  });
  it('keeps a warm effective runtime and idle cache distinct from changed stored and next-start preferences', () => {
    write('chat-runtime-settings.json', { 'claude-code': { mode: 'terminal' } }); runtimeSettings.getSettings();
    write('chat-idle-settings.json', { idleTimeoutMinutes: 60 }); chatIdleSettings.getSettings();
    write('chat-runtime-settings.json', { 'claude-code': { mode: 'chat' } }); write('chat-idle-settings.json', { idleTimeoutMinutes: 0 });
    calls.getters.forEach(get => get.mockClear()); const result = view();
    expect(result.providers[0].runtime).toMatchObject({ stored: { value: 'chat' }, resolved: { value: 'chat' }, effective: { value: 'terminal', source: 'host-cache' } });
    expect(result.idleMinutes).toMatchObject({ stored: { value: 0 }, resolved: { value: 0 }, effective: { value: 60, source: 'host-cache' } });
    expect(calls.getters.every(get => get.mock.calls.length === 0)).toBe(true);
  });
  it('does not claim an effective value for enabled providers, hooks, quick mode, Access or name prompting with warm stores', () => {
    orchestrators.getSettings(); headless.getSettings(); accessSettings.getSettings(); sessions.getSettings();
    write('orchestrator-settings.json', { enabled: ['codex-cli'], hookServerEnabled: { 'claude-code': false } });
    write('headless-settings.json', { defaultMode: 'interactive' }); write('free-agent-settings.json', { defaultAccess: 'auto' }); write('session-settings.json', { promptForName: true });
    calls.getters.forEach(get => get.mockClear()); const result = view();
    for (const pref of [result.enabledProviders, result.providers[0].hooks, result.quickMode, result.access, result.promptForName]) expect(pref.effective).toEqual({ state: 'unavailable', reason: 'host-cache-unobserved' });
    expect(result.enabledProviders.resolved).toMatchObject({ value: ['codex-cli'] }); expect(result.access.resolved).toMatchObject({ value: 'auto' });
    expect(calls.getters.every(get => get.mock.calls.length === 0)).toBe(true);
  });
  it('keeps driver metadata private and preserves Copilot compatibility without inventing a driver receipt', () => {
    write('chat-runtime-settings.json', { 'copilot-cli': { mode: 'chat', driver: 'copilot_acp' }, 'claude-code': { mode: 'chat', driver: 'PRIVATE_UNKNOWN_DRIVER' } });
    const result = view();
    expect(result.providers[2].runtime.effective).toMatchObject({ state: 'observed', value: 'chat' });
    expect(result.providers[0].runtime).toMatchObject({ stored: { value: 'chat' }, resolved: { value: 'chat' }, effective: { state: 'unavailable' } });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|driver|copilot_acp/);
  });
  it.each(names)('keeps malformed %s unavailable and leaves all files unchanged', name => {
    for (const filename of names) write(filename, {}); fs.writeFileSync(path.join(root, name), '{PRIVATE_BROKEN'); const before = disk(), result = view();
    const selected = name === names[0] ? result.enabledProviders : name === names[1] ? result.chatEnabled : name === names[2] ? result.providers[0].runtime : name === names[3] ? result.quickMode : name === names[4] ? result.access : name === names[5] ? result.idleMinutes : result.promptForName;
    expect(selected.stored.state).toBe('unavailable'); expect(selected.resolved.state).toBe('unavailable'); expect(JSON.stringify(result)).not.toContain('PRIVATE'); expect(disk()).toEqual(before);
    if (name !== names[5]) expect(result.idleMinutes.resolved.state).toBe('resolved');
    if (name !== names[6]) expect(result.promptForName.resolved.state).toBe('resolved');
  });
  it('does not guess defaults for invalid relevant fields or leak unknown provider identifiers', () => {
    write('orchestrator-settings.json', { enabled: ['PRIVATE_PROVIDER'], hookServerEnabled: { 'claude-code': null } });
    write('headless-settings.json', { enabled: null }); write('free-agent-settings.json', { defaultAccess: 'PRIVATE_LEVEL' });
    write('chat-idle-settings.json', { idleTimeoutMinutes: -1 }); write('session-settings.json', { promptForName: 'PRIVATE_PROMPT' });
    const result = view();
    for (const pref of [result.enabledProviders, result.providers[0].hooks, result.quickMode, result.access, result.idleMinutes, result.promptForName]) expect(pref.resolved).toEqual({ state: 'unavailable', reason: 'invalid' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });
  it.each([Buffer.from('\ufeff{}'), Buffer.from([0xff, 0xfe]), Buffer.from('[]'), Buffer.from('null')])('refuses invalid object or UTF-8 metadata without treating it as missing (%#)', bytes => {
    fs.writeFileSync(path.join(root, 'session-settings.json'), bytes);
    expect(view().promptForName).toMatchObject({ stored: { state: 'unavailable', reason: 'invalid' }, resolved: { state: 'unavailable', reason: 'invalid' } });
    expect(fs.readFileSync(path.join(root, 'session-settings.json'))).toEqual(bytes);
  });
  it.each(['file', 'inode', 'root', 'effective'])('permanently retires a snapshot on %s drift', kind => {
    write('session-settings.json', { promptForName: false }); const source = captureAgentAppDefaults(); expect(source.current()).toBe(true);
    if (kind === 'file') write('session-settings.json', { promptForName: true });
    if (kind === 'inode') { write('replacement', { promptForName: false }); fs.renameSync(path.join(root, 'replacement'), path.join(root, 'session-settings.json')); }
    if (kind === 'root') vi.mocked(app.getPath).mockReturnValue(`${root}-other`);
    if (kind === 'effective') { write('chat-idle-settings.json', { idleTimeoutMinutes: 60 }); chatIdleSettings.getSettings(); fs.unlinkSync(path.join(root, 'chat-idle-settings.json')); }
    expect(source.current()).toBe(false); vi.mocked(app.getPath).mockReturnValue(root); write('session-settings.json', { promptForName: false });
    expect(source.current()).toBe(false); expect(source.snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('returns detached snapshots without allowing a consumer to mutate retained metadata', () => {
    const source = captureAgentAppDefaults(), first = source.snapshot(); if (first.state !== 'recorded') throw new Error('fixture');
    first.providers[0].hooks.default = false; first.enabledProviders.default.length = 0;
    expect(source.current()).toBe(true); expect(source.snapshot()).toMatchObject({ enabledProviders: { default: ['claude-code'] }, providers: [expect.objectContaining({ hooks: expect.objectContaining({ default: true }) }), ...first.providers.slice(1)] });
  });
  it('refuses oversized primaries before reading them and does not repair or truncate them', () => {
    fs.writeFileSync(path.join(root, 'session-settings.json'), 'x'.repeat(AGENT_APP_DEFAULTS_LIMITS.primaryBytes + 1));
    expect(view().promptForName.stored).toEqual({ state: 'unavailable', reason: 'limit' }); expect(fs.statSync(path.join(root, 'session-settings.json')).size).toBe(AGENT_APP_DEFAULTS_LIMITS.primaryBytes + 1);
    expect(fs.readSync).not.toHaveBeenCalled();
  });
  it('refuses denied reads and descriptor mutation with bounded reasons', () => {
    write('orchestrator-settings.json', { enabled: [] }); vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('PRIVATE_EACCES'); });
    // Losing the denial at final assembly is still a source change, not permission to reuse the capture.
    expect(captureAgentAppDefaults().snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
    let changed = false; vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => { const count = actualRead(...args); if (!changed) { changed = true; write('orchestrator-settings.json', {}); } return count; });
    const result = captureAgentAppDefaults().snapshot(); expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(result.state === 'unavailable' || result.enabledProviders.stored.state === 'unavailable').toBe(true);
  });
  it.skipIf(process.platform === 'win32')('rejects symlinked primaries before consulting passive effective readers', () => {
    write('elsewhere', { idleTimeoutMinutes: 999 }); fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'chat-idle-settings.json'));
    expect(view().idleMinutes).toMatchObject({ stored: { state: 'unavailable' }, resolved: { state: 'unavailable' }, effective: { state: 'unavailable' } });
    expect(vi.mocked(fs.openSync).mock.calls.some(([file]) => String(file).endsWith('chat-idle-settings.json'))).toBe(false);
  });
  it.skipIf(process.platform === 'win32')('does not follow a refused runtime primary when the warm Chat gate differs from disk', () => {
    write('experimental-settings.json', { chat: true }); getFlags(); write('experimental-settings.json', { chat: false });
    write('elsewhere', { 'claude-code': { mode: 'chat' } }); fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'chat-runtime-settings.json'));
    const result = view();
    expect(result.chatEnabled).toMatchObject({ resolved: { value: false }, effective: { value: true, source: 'host-cache' } });
    for (const provider of result.providers) expect(provider.runtime).toMatchObject({ resolved: { value: 'terminal', source: 'gate' }, effective: { state: 'unavailable' } });
    expect(vi.mocked(fs.openSync).mock.calls.some(([file]) => String(file).endsWith('chat-runtime-settings.json'))).toBe(false);
  });
});
