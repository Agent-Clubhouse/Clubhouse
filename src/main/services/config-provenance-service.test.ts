import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/test-app' },
}));

vi.mock('fs/promises', () => ({
  copyFile: vi.fn(async () => {}),
  readFile: vi.fn(() => Promise.reject(new Error('ENOENT'))),
  writeFile: vi.fn(() => Promise.resolve(undefined)),
  mkdir: vi.fn(() => Promise.resolve(undefined)),
  stat: vi.fn(async () => ({ mode: 0o600 })),
  lstat: vi.fn(() => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))),
  realpath: vi.fn(async (p: unknown) => path.resolve(String(p))),
  readdir: vi.fn(() => Promise.resolve([])),
  rm: vi.fn(() => Promise.resolve(undefined)),
  access: vi.fn(() => Promise.reject(new Error('ENOENT'))),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  promises: {
    readFile: vi.fn(() => Promise.reject(new Error('ENOENT'))),
    writeFile: vi.fn(() => Promise.resolve(undefined)),
    mkdir: vi.fn(() => Promise.resolve(undefined)),
    readdir: vi.fn(() => Promise.resolve([])),
    rm: vi.fn(() => Promise.resolve(undefined)),
    access: vi.fn(() => Promise.reject(new Error('ENOENT'))),
  },
}));

vi.mock('../util/atomic-file', async (importOriginal) => ({
  ...await importOriginal<typeof import('../util/atomic-file')>(),
  replaceFile: async (file: string, body: string, _mode?: number, precondition?: import('../util/atomic-file').CommitPrecondition) => {
    if (precondition) { await precondition.prepare(); precondition.check(); }
    const fs = await import('fs/promises');
    await fs.writeFile(file, body, 'utf-8');
  },
}));

vi.mock('./settings-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('./settings-store')>(),
  backupUnreadableFile: vi.fn(),
  replaceFile: (await import('../util/atomic-file')).replaceFile,
}));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(() => Promise.resolve(false)),
}));

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('./plugin-manifest-registry', () => ({
  registerTrustedManifest: vi.fn(),
}));

import * as fsp from 'fs/promises';
import {
  getProjectConfigBreakdown,
  removePluginInjectionItem,
  parsePluginPrefix,
  saveProjectUserDefaults,
} from './config-provenance-service';
import { updateProjectAgentDefaults } from './agent-settings-service';
import { cleanupProjectPluginInjections } from './plugin-discovery';
import { withPluginParts } from '../../shared/plugin-agent-defaults';

const PROJECT_PATH = '/project';

function makeEnoent(p = ''): NodeJS.ErrnoException {
  return Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
}

function mockSafeFsTree(dirs: string[], files: string[] = []): void {
  const dirSet = new Set(dirs.map((d) => path.resolve(d)));
  const fileSet = new Set(files.map((f) => path.resolve(f)));
  const inodes = new Map<string, bigint>();
  let nextIno = 100n;
  const inoFor = (p: string): bigint => {
    const existing = inodes.get(p);
    if (existing !== undefined) return existing;
    const assigned = nextIno++;
    inodes.set(p, assigned);
    return assigned;
  };
  vi.mocked(fsp.lstat).mockImplementation(async (p: Parameters<typeof fsp.lstat>[0]) => {
    const resolved = path.resolve(String(p));
    if (fileSet.has(resolved)) {
      return {
        dev: 1n,
        ino: inoFor(resolved),
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
      } as never;
    }
    if (dirSet.has(resolved)) {
      return {
        dev: 1n,
        ino: inoFor(resolved),
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
      } as never;
    }
    throw makeEnoent(resolved);
  });
  vi.mocked(fsp.realpath).mockImplementation(async (p: Parameters<typeof fsp.realpath>[0]) => path.resolve(String(p)));
}

function mockSettingsFile(agentDefaults: Record<string, unknown> = {}): void {
  vi.mocked(fsp.readFile).mockImplementation(async (p: unknown) => {
    const filePath = String(p);
    if (filePath.includes('settings.json')) {
      return JSON.stringify({
        defaults: {},
        quickOverrides: {},
        agentDefaults,
      });
    }
    throw makeEnoent(filePath);
  });
}

describe('config-provenance-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.readFile).mockRejectedValue(makeEnoent());
    vi.mocked(fsp.lstat).mockRejectedValue(makeEnoent());
    vi.mocked(fsp.realpath).mockImplementation(async (p: Parameters<typeof fsp.realpath>[0]) => path.resolve(String(p)));
    vi.mocked(fsp.readdir).mockResolvedValue([]);
    vi.mocked(fsp.rm).mockResolvedValue(undefined);
  });

  describe('parsePluginPrefix', () => {
    it('returns null for non-plugin-prefixed names', () => {
      expect(parsePluginPrefix('mission')).toBeNull();
      expect(parsePluginPrefix('create-pr')).toBeNull();
      expect(parsePluginPrefix('my-custom-skill')).toBeNull();
    });

    it('parses simple plugin IDs', () => {
      expect(parsePluginPrefix('plugin-hub-tools')).toBe('hub');
    });

    it('parses hyphenated plugin IDs', () => {
      // For plugin-buddy-system-mission, the first candidate is 'buddy'
      // which is correct since we try shortest first
      const result = parsePluginPrefix('plugin-buddy-system-mission');
      expect(result).toBeTruthy();
    });

    it('returns null for bare plugin- prefix without item name', () => {
      // 'plugin-' alone has nothing after it
      expect(parsePluginPrefix('plugin-')).toBeNull();
    });
  });

  describe('getProjectConfigBreakdown', () => {
    it('returns empty breakdown when no defaults', async () => {
      mockSettingsFile({});

      const bd = await getProjectConfigBreakdown(PROJECT_PATH, []);

      expect(bd.userInstructions).toBe('');
      expect(bd.pluginInstructionBlocks).toHaveLength(0);
      expect(bd.allowRules).toHaveLength(0);
      expect(bd.denyRules).toHaveLength(0);
      expect(bd.skills).toHaveLength(0);
      expect(bd.agentTemplates).toHaveLength(0);
      expect(bd.mcpServers).toHaveLength(0);
    });

    it('separates user instructions from plugin blocks', async () => {
      const instructions = [
        'You are an agent.',
        '',
        '<!-- plugin:buddy-system:start -->',
        'Join the buddy system.',
        '<!-- plugin:buddy-system:end -->',
      ].join('\n');

      mockSettingsFile({ instructions });

      const bd = await getProjectConfigBreakdown(PROJECT_PATH, ['buddy-system']);

      expect(bd.userInstructions).toBe('You are an agent.');
      expect(bd.pluginInstructionBlocks).toHaveLength(1);
      expect(bd.pluginInstructionBlocks[0].provenance).toEqual({
        source: 'plugin',
        pluginId: 'buddy-system',
      });
      expect(bd.pluginInstructionBlocks[0].value).toBe('Join the buddy system.');
    });

    it('tags permission rules with plugin provenance', async () => {
      mockSettingsFile({
        permissions: {
          allow: [
            'Read(@@Path**)',
            'Bash(read:/tmp/**) /* plugin:buddy-system */',
          ],
          deny: ['Write(../**)'],
        },
      });

      const bd = await getProjectConfigBreakdown(PROJECT_PATH, ['buddy-system']);

      expect(bd.allowRules).toHaveLength(2);
      expect(bd.allowRules[0].provenance).toEqual({ source: 'user' });
      expect(bd.allowRules[1].provenance).toEqual({
        source: 'plugin',
        pluginId: 'buddy-system',
      });
      // Plugin tag should be stripped from display label
      expect(bd.allowRules[1].label).not.toContain('/* plugin:');
      expect(bd.denyRules).toHaveLength(1);
      expect(bd.denyRules[0].provenance).toEqual({ source: 'user' });
    });

    it('tags skills with correct provenance', async () => {
      mockSettingsFile({});
      mockSafeFsTree(
        [
          PROJECT_PATH,
          path.join(PROJECT_PATH, '.clubhouse'),
          path.join(PROJECT_PATH, '.clubhouse', 'skills'),
          path.join(PROJECT_PATH, '.clubhouse', 'skills', 'mission'),
          path.join(PROJECT_PATH, '.clubhouse', 'skills', 'plugin-hub-tools'),
          path.join(PROJECT_PATH, '.clubhouse', 'skills', 'my-custom-skill'),
        ],
        [path.join(PROJECT_PATH, '.clubhouse', 'settings.json')],
      );

      // Mock source skills listing (normalize path separators for Windows)
      vi.mocked(fsp.readdir).mockImplementation(async (p: unknown) => {
        const dirPath = String(p).replace(/\\/g, '/');
        if (dirPath.includes('/skills')) {
          return [
            { name: 'mission', isDirectory: () => true, isSymbolicLink: () => false },
            { name: 'plugin-hub-tools', isDirectory: () => true, isSymbolicLink: () => false },
            { name: 'my-custom-skill', isDirectory: () => true, isSymbolicLink: () => false },
          ] as never;
        }
        return [];
      });

      const bd = await getProjectConfigBreakdown(PROJECT_PATH, ['hub']);

      expect(bd.skills).toHaveLength(3);

      const missionSkill = bd.skills.find((s) => s.label === 'mission');
      expect(missionSkill?.provenance).toEqual({ source: 'user' });

      const pluginSkill = bd.skills.find((s) => s.label === 'plugin-hub-tools');
      expect(pluginSkill?.provenance).toEqual({ source: 'plugin', pluginId: 'hub' });

      const userSkill = bd.skills.find((s) => s.label === 'my-custom-skill');
      expect(userSkill?.provenance).toEqual({ source: 'user' });
    });

    it('tags MCP servers with correct provenance', async () => {
      mockSettingsFile({
        mcpJson: JSON.stringify({
          mcpServers: {
            'my-server': { command: 'node', args: ['server.js'] },
            'plugin-hub-api': { command: 'hub-api' },
          },
        }),
      });

      const bd = await getProjectConfigBreakdown(PROJECT_PATH, ['hub']);

      expect(bd.mcpServers).toHaveLength(2);

      const userServer = bd.mcpServers.find((s) => s.label === 'my-server');
      expect(userServer?.provenance).toEqual({ source: 'user' });

      const pluginServer = bd.mcpServers.find((s) => s.label === 'plugin-hub-api');
      expect(pluginServer?.provenance).toEqual({ source: 'plugin', pluginId: 'hub' });
    });

    it('detects orphaned plugin IDs', async () => {
      const instructions = [
        'User instructions.',
        '<!-- plugin:old-plugin:start -->',
        'Old plugin stuff.',
        '<!-- plugin:old-plugin:end -->',
      ].join('\n');

      mockSettingsFile({ instructions });

      const bd = await getProjectConfigBreakdown(PROJECT_PATH, ['active-plugin']);

      expect(bd.orphanedPluginIds).toContain('old-plugin');
    });
  });

  describe('removePluginInjectionItem', () => {
    it('removes a plugin instruction block', async () => {
      const instructions = [
        'User instructions.',
        '',
        '<!-- plugin:test-plugin:start -->',
        'Plugin content.',
        '<!-- plugin:test-plugin:end -->',
      ].join('\n');

      mockSettingsFile({ instructions });

      const result = await removePluginInjectionItem(PROJECT_PATH, 'instructions:plugin:test-plugin');

      expect(result).toBe(true);

      // Verify the write call stripped the block
      const writeCall = vi.mocked(fsp.writeFile).mock.calls.find(
        (call) => (call[0] as string).endsWith('settings.json'),
      );
      expect(writeCall).toBeDefined();
      const written = JSON.parse(writeCall![1] as string);
      expect(written.agentDefaults.instructions).not.toContain('<!-- plugin:test-plugin');
      expect(written.agentDefaults.instructions).toContain('User instructions.');
    });

    it('removes a permission allow rule by index', async () => {
      mockSettingsFile({
        permissions: {
          allow: ['Read(**)', 'Bash(test) /* plugin:foo */', 'Write(**)'],
          deny: [],
        },
      });

      const result = await removePluginInjectionItem(PROJECT_PATH, 'allow-rule:1');

      expect(result).toBe(true);

      const writeCall = vi.mocked(fsp.writeFile).mock.calls.find(
        (call) => (call[0] as string).endsWith('settings.json'),
      );
      expect(writeCall).toBeDefined();
      const written = JSON.parse(writeCall![1] as string);
      expect(written.agentDefaults.permissions.allow).toEqual(['Read(**)', 'Write(**)']);
    });

    it('removes a skill', async () => {
      mockSettingsFile({});
      mockSafeFsTree(
        [
          PROJECT_PATH,
          path.join(PROJECT_PATH, '.clubhouse'),
          path.join(PROJECT_PATH, '.clubhouse', 'skills'),
          path.join(PROJECT_PATH, '.clubhouse', 'skills', 'plugin-test-tool'),
        ],
        [path.join(PROJECT_PATH, '.clubhouse', 'settings.json')],
      );

      const result = await removePluginInjectionItem(PROJECT_PATH, 'skill:plugin-test-tool');

      // The delete happens via fsp.rm
      expect(result).toBe(true);
      expect(fsp.rm).toHaveBeenCalledWith(
        path.resolve(PROJECT_PATH, '.clubhouse', 'skills', 'plugin-test-tool'),
        { recursive: true, force: true },
      );
    });

    it('removes an MCP server', async () => {
      mockSettingsFile({
        mcpJson: JSON.stringify({
          mcpServers: {
            'user-server': { command: 'test' },
            'plugin-foo-api': { command: 'foo' },
          },
        }),
      });

      const result = await removePluginInjectionItem(PROJECT_PATH, 'mcp:plugin-foo-api');

      expect(result).toBe(true);

      const writeCall = vi.mocked(fsp.writeFile).mock.calls.find(
        (call) => (call[0] as string).endsWith('settings.json'),
      );
      expect(writeCall).toBeDefined();
      const written = JSON.parse(writeCall![1] as string);
      const mcpConfig = JSON.parse(written.agentDefaults.mcpJson);
      expect(mcpConfig.mcpServers['user-server']).toBeDefined();
      expect(mcpConfig.mcpServers['plugin-foo-api']).toBeUndefined();
    });

    it('returns false for unknown item categories', async () => {
      const result = await removePluginInjectionItem(PROJECT_PATH, 'unknown:item');
      expect(result).toBe(false);
    });

    it('returns false when instruction block not found', async () => {
      mockSettingsFile({ instructions: 'Just user content.' });

      const result = await removePluginInjectionItem(PROJECT_PATH, 'instructions:plugin:nonexistent');
      expect(result).toBe(false);
    });

    it('returns false for out-of-range permission index', async () => {
      mockSettingsFile({
        permissions: { allow: ['Read(**)'], deny: [] },
      });

      const result = await removePluginInjectionItem(PROJECT_PATH, 'allow-rule:5');
      expect(result).toBe(false);
    });
  });

  describe('saveProjectUserDefaults (#3244)', () => {
    let file: Record<string, unknown>;
    function useSettingsFile(agentDefaults: Record<string, unknown>): void {
      file = { defaults: {}, quickOverrides: {}, agentDefaults };
      vi.mocked(fsp.readFile).mockImplementation(async (p: unknown) => {
        if (String(p).endsWith('settings.json')) return JSON.stringify(file);
        throw new Error('ENOENT');
      });
      vi.mocked(fsp.writeFile).mockImplementation(async (p: unknown, data: unknown) => {
        if (String(p).endsWith('settings.json')) file = JSON.parse(String(data));
      });
    }
    const saved = () => file.agentDefaults as Record<string, unknown>;

    it('keeps plugin permission rules exactly once, however often it saves', async () => {
      const tagged = 'Bash(test) /* plugin:foo */';
      useSettingsFile({ permissions: { allow: ['Read(**)', tagged], deny: ['WebFetch'] } });
      await saveProjectUserDefaults(PROJECT_PATH, { permissions: { allow: ['Read(**)', 'Edit(**)'], deny: ['WebFetch'] } });
      await saveProjectUserDefaults(PROJECT_PATH, { permissions: { allow: ['Read(**)', 'Edit(**)', tagged], deny: ['WebFetch'] } });
      expect(saved().permissions).toEqual({ allow: ['Read(**)', 'Edit(**)', tagged], deny: ['WebFetch'] });
    });

    it('keeps plugin MCP servers when the user edits theirs', async () => {
      useSettingsFile({ mcpJson: JSON.stringify({ mcpServers: { mine: { command: 'a' }, 'plugin-foo-srv': { command: 'p' } } }) });
      await saveProjectUserDefaults(PROJECT_PATH, { mcpJson: JSON.stringify({ mcpServers: { mine: { command: 'b' } } }) });
      expect(JSON.parse(saved().mcpJson as string).mcpServers).toEqual({ mine: { command: 'b' }, 'plugin-foo-srv': { command: 'p' } });
      await saveProjectUserDefaults(PROJECT_PATH, { mcpJson: null });
      expect(JSON.parse(saved().mcpJson as string).mcpServers).toEqual({ 'plugin-foo-srv': { command: 'p' } });
    });

    it('keeps the user\'s MCP text as typed when no plugin has servers', async () => {
      useSettingsFile({});
      const text = '{"mcpServers": {"mine": {"command": "a"}}}';
      await saveProjectUserDefaults(PROJECT_PATH, { mcpJson: text });
      expect(saved().mcpJson).toBe(text);
    });

    it('rejects MCP JSON that doesn\'t parse, and writes nothing', async () => {
      useSettingsFile({ mcpJson: '{"mcpServers": {}}' });
      await expect(saveProjectUserDefaults(PROJECT_PATH, { mcpJson: '{ nope' })).rejects.toThrow(/isn't valid JSON/);
      expect(saved().mcpJson).toBe('{"mcpServers": {}}');
    });

    it('keeps plugin instruction blocks once after the user\'s text', async () => {
      const block = '<!-- plugin:foo:start -->\nPlugin text\n<!-- plugin:foo:end -->';
      useSettingsFile({ instructions: `Old\n\n${block}` });
      await saveProjectUserDefaults(PROJECT_PATH, { instructions: 'New' });
      await saveProjectUserDefaults(PROJECT_PATH, { instructions: `New\n\n${block}` });
      expect(saved().instructions).toBe(`New\n\n${block}`);
    });

    it('changes only the fields in the patch, and null removes one', async () => {
      useSettingsFile({ helperAuto: 'off', persona: 'qa', buildCommand: 'make', testCommand: 'old' });
      await saveProjectUserDefaults(PROJECT_PATH, { buildCommand: 'npm run build', testCommand: null });
      expect(saved()).toEqual({ helperAuto: 'off', persona: 'qa', buildCommand: 'npm run build' });
    });

    it('refuses keys the page doesn\'t edit, and values of the wrong shape (#3262)', async () => {
      useSettingsFile({ persona: 'qa' });
      await expect(saveProjectUserDefaults(PROJECT_PATH, { persona: 'evil' } as never)).rejects.toThrow('Unknown default agent setting: persona');
      await expect(saveProjectUserDefaults(PROJECT_PATH, { helperAuto: 'on' } as never)).rejects.toThrow(/helperAuto/);
      await expect(saveProjectUserDefaults(PROJECT_PATH, { sourceControlProvider: 'gitlab' } as never)).rejects.toThrow(/sourceControlProvider/);
      await expect(saveProjectUserDefaults(PROJECT_PATH, { freeAgentMode: true } as never)).rejects.toThrow(/freeAgentMode/);
      await expect(saveProjectUserDefaults(PROJECT_PATH, { permissions: { allow: [1] } } as never)).rejects.toThrow(/permissions/);
      await expect(saveProjectUserDefaults(PROJECT_PATH, { buildCommand: 5 } as never)).rejects.toThrow(/buildCommand/);
      expect(saved()).toEqual({ persona: 'qa' });
      expect(fsp.writeFile).not.toHaveBeenCalled();
    });

    it('a plugin\'s write and a user save racing both land (#3262)', async () => {
      useSettingsFile({ permissions: { allow: ['Read(**)'] } });
      await Promise.all([
        // What the plugin API's IPC does for addPermissionAllowRules and injectMcpServers.
        updateProjectAgentDefaults(PROJECT_PATH, (d) => withPluginParts(d, 'foo', { allow: ['Bash(x)'], mcpServers: { srv: { command: 'p' } } })),
        saveProjectUserDefaults(PROJECT_PATH, { permissions: { allow: ['Read(**)', 'Edit(**)'] }, buildCommand: 'make' }),
      ]);
      expect(saved().permissions).toEqual({ allow: ['Read(**)', 'Edit(**)', 'Bash(x) /* plugin:foo */'] });
      expect(JSON.parse(saved().mcpJson as string).mcpServers).toEqual({ 'plugin-foo-srv': { command: 'p' } });
      expect(saved().buildCommand).toBe('make');
    });

    it('uninstall cleanup and a user save racing both land (#3262)', async () => {
      useSettingsFile({ permissions: { allow: ['Read(**)', 'Bash(x) /* plugin:foo */'] } });
      await Promise.all([
        cleanupProjectPluginInjections('foo', PROJECT_PATH),
        saveProjectUserDefaults(PROJECT_PATH, { buildCommand: 'make' }),
      ]);
      expect(saved()).toEqual({ permissions: { allow: ['Read(**)'] }, buildCommand: 'make' });
    });

    it('removing a plugin item and a user save racing both land (#3262)', async () => {
      useSettingsFile({ mcpJson: JSON.stringify({ mcpServers: { 'plugin-foo-srv': { command: 'p' } } }) });
      const [removed] = await Promise.all([
        removePluginInjectionItem(PROJECT_PATH, 'mcp:plugin-foo-srv'),
        saveProjectUserDefaults(PROJECT_PATH, { testCommand: 'npm test' }),
      ]);
      expect(removed).toBe(true);
      expect(JSON.parse(saved().mcpJson as string).mcpServers).toEqual({});
      expect(saved().testCommand).toBe('npm test');
    });

    it('doesn\'t lose a concurrent update to another field', async () => {
      useSettingsFile({});
      await Promise.all([
        updateProjectAgentDefaults(PROJECT_PATH, (d) => ({ ...d, helperAuto: 'off' })),
        saveProjectUserDefaults(PROJECT_PATH, { buildCommand: 'make' }),
      ]);
      expect(saved()).toEqual({ helperAuto: 'off', buildCommand: 'make' });
    });

    it('refuses stale rule index inside the write when rules shifted before removal (#4861 finding 2)', async () => {
      useSettingsFile({
        permissions: {
          allow: ['Bash(first) /* plugin:p1 */', 'Bash(second) /* plugin:p2 */'],
        },
      });
      // Attempt to remove index 0 expecting the second rule — must throw stale and leave both rules intact.
      await expect(
        removePluginInjectionItem(PROJECT_PATH, 'allow-rule:0', {
          expectedValue: 'Bash(second) /* plugin:p2 */',
          pluginOnly: true,
        }),
      ).rejects.toMatchObject({ code: 'breakdown_item_stale' });
      expect(saved().permissions).toEqual({ allow: ['Bash(first) /* plugin:p1 */', 'Bash(second) /* plugin:p2 */'] });
    });
  });
});
