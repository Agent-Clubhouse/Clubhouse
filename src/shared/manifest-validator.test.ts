import { describe, it, expect } from 'vitest';
import { validateManifest, validateBuiltinManifest, isValidPluginId, RESERVED_BUILTIN_PLUGIN_IDS } from './manifest-validator';

/** Minimal valid manifest for API 0.9 */
function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'test-plugin',
    name: 'Test Plugin',
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'project',
    permissions: ['files'],
    contributes: {
      help: { topics: [{ id: 'intro', title: 'Intro', content: 'Help text' }] },
      tab: { title: 'Test' },
    },
    ...overrides,
  };
}

describe('isValidPluginId', () => {
  it.each(['my-plugin', 'abc', 'plugin-2', '0'])('accepts %j', (id) => {
    expect(isValidPluginId(id)).toBe(true);
  });

  it.each(['', '.', '..', '../x', 'a/b', 'a\\b', '/abs', 'C:\\abs', 'Upper', 'dot.id', ' space', 'x\0y', 123, null, undefined])(
    'rejects %j',
    (id) => {
      expect(isValidPluginId(id)).toBe(false);
    },
  );
});

describe('validateManifest', () => {
  // --- Core validation ---

  it('accepts a minimal valid manifest', () => {
    const result = validateManifest(validManifest());
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects non-object input', () => {
    expect(validateManifest(null).valid).toBe(false);
    expect(validateManifest('string').valid).toBe(false);
    expect(validateManifest(42).valid).toBe(false);
    expect(validateManifest(undefined).valid).toBe(false);
  });

  // --- Required fields ---

  it('requires id as non-empty string', () => {
    const r = validateManifest(validManifest({ id: '' }));
    expect(r.valid).toBe(false);
    expect(r.errors).toContainEqual(expect.stringContaining('id'));
  });

  it('reserves the id of the app\'s own Group Projects view', () => {
    const result = validateManifest(validManifest({ id: 'group-projects' }));
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('reserved for a built-in app view');
    // The built-in Canvas widget plugin is a different id and stays valid for the app's own manifest.
    expect(validateBuiltinManifest(validManifest({ id: 'group-project' })).valid).toBe(true);
  });

  it.each([...RESERVED_BUILTIN_PLUGIN_IDS])('reserves built-in plugin id %j for the app\'s own manifest', (id) => {
    const external = validateManifest(validManifest({ id }));
    expect(external.valid).toBe(false);
    expect(external.manifest).toBeUndefined();
    expect(external.errors).toEqual([`Plugin id "${id}" is reserved for a built-in plugin`]);
    expect(validateBuiltinManifest(validManifest({ id })).valid).toBe(true);
  });

  it.each(['terminal-tools', 'my-files', 'github', 'review'])('accepts external id %j, which no built-in plugin uses', (id) => {
    expect(validateManifest(validManifest({ id })).valid).toBe(true);
  });

  it('applies every other rule to a built-in manifest', () => {
    expect(validateBuiltinManifest(validManifest({ id: 'canvas-hub' })).valid).toBe(false);
    expect(validateBuiltinManifest(validManifest({ id: 'files', name: '' })).valid).toBe(false);
  });

  it('reserves the Canvas Hub route while keeping the Canvas plugin id valid', () => {
    const result = validateManifest(validManifest({ id: 'canvas-hub' }));
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('reserved for a built-in app view');
    expect(validateBuiltinManifest(validManifest({ id: 'canvas' })).valid).toBe(true);
  });

  it('rejects invalid id format', () => {
    const r = validateManifest(validManifest({ id: 'UPPER_CASE' }));
    expect(r.valid).toBe(false);
    expect(r.errors).toContainEqual(expect.stringContaining('must match'));
  });

  it('requires name', () => {
    const r = validateManifest(validManifest({ name: '' }));
    expect(r.errors).toContainEqual(expect.stringContaining('name'));
  });

  it('requires version', () => {
    const r = validateManifest(validManifest({ version: '' }));
    expect(r.errors).toContainEqual(expect.stringContaining('version'));
  });

  // --- Engine / API version ---

  it('requires engine object', () => {
    const r = validateManifest(validManifest({ engine: undefined }));
    expect(r.errors).toContainEqual(expect.stringContaining('engine'));
  });

  it('requires engine.api to be a number', () => {
    const r = validateManifest(validManifest({ engine: { api: 'bad' } }));
    expect(r.errors).toContainEqual(expect.stringContaining('engine.api must be a number'));
  });

  it('rejects an unknown API version with one message that names it', () => {
    const r = validateManifest(validManifest({ engine: { api: 99.9 } }));
    expect(r.valid).toBe(false);
    expect(r.errors).toEqual(["This plugin uses plugin API 99.9, which this version of Clubhouse can't load. Clubhouse loads plugins built for API 0.7, 0.8 or 0.9."]);
  });

  it.each([0.5, 0.6])('refuses removed API %s with one message that names it and the supported versions (#2757)', (api) => {
    // Other problems in the manifest are not reported: the version alone decides.
    const r = validateManifest(validManifest({ engine: { api }, permissions: ['not-a-permission'] }));
    expect(r.valid).toBe(false);
    expect(r.errors).toEqual([
      `This plugin uses plugin API ${api}, which was removed in Clubhouse 1.0. Clubhouse loads plugins built for API 0.7, 0.8 or 0.9. Install an update built for one of those, or ask the plugin's author for one.`,
    ]);
  });

  it.each([0.7, 0.8, 0.9])('still loads API %s', (api) => {
    // No tab title: that is an 0.8 feature, and its gate still holds for 0.7.
    const r = validateManifest(validManifest({ engine: { api }, contributes: { help: { topics: [{ id: 'a', title: 'A', content: 'c' }] }, tab: {} } }));
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
  });

  it('a pack on API 0.7, the oldest that loads, is accepted', () => {
    const r = validateManifest(validManifest({ kind: 'pack', scope: 'app', engine: { api: 0.7 }, permissions: undefined, contributes: { themes: [{ id: 't', name: 'T', type: 'dark', colors: {} }] } }));
    expect(r.errors.filter((e) => e.includes('API'))).toEqual([]);
  });

  // --- Scope ---

  it('rejects invalid scope', () => {
    const r = validateManifest(validManifest({ scope: 'invalid' }));
    expect(r.errors).toContainEqual(expect.stringContaining('Invalid scope'));
  });

  it('rejects project-scoped plugin with railItem', () => {
    const m = validManifest({ scope: 'project', contributes: { help: { topics: [{ id: 'a', title: 'A', content: 'c' }] }, railItem: {} } });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('Project-scoped plugins cannot contribute railItem'));
  });

  it('rejects app-scoped plugin with tab', () => {
    const m = validManifest({ scope: 'app', contributes: { help: { topics: [{ id: 'a', title: 'A', content: 'c' }] }, tab: {} } });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('App-scoped plugins cannot contribute tab'));
  });

  // --- Kind: pack ---

  it('rejects pack with main entry', () => {
    const m = validManifest({ kind: 'pack', main: 'index.js', scope: 'app', contributes: { themes: [{}] } });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('must not specify a "main"'));
  });

  it('rejects pack with settingsPanel', () => {
    const m = validManifest({ kind: 'pack', settingsPanel: true, scope: 'app', contributes: { themes: [{}] } });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('must not specify a "settingsPanel"'));
  });

  it('rejects pack with tab/railItem/globalDialog', () => {
    const m = validManifest({ kind: 'pack', scope: 'app', contributes: { themes: [{}], tab: {} } });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('Pack plugins cannot contribute a tab'));
  });

  it('requires pack to have at least one pack contribution', () => {
    const m = validManifest({ kind: 'pack', scope: 'app', contributes: {} });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('must contribute at least one of'));
  });

  // --- Removed in Clubhouse 1.0: companion agents, the workspace kind, mcp.tools ---

  it('loads a workspace plugin with companion and mcp.tools as a normal plugin, with one warning', () => {
    const m = validManifest({
      kind: 'workspace', engine: { api: 0.9 },
      permissions: ['files', 'companion', 'mcp.tools'],
      companion: { enabled: true, defaultModel: 'opus' },
    });
    const r = validateManifest(m);
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.manifest!.kind).toBe('plugin');
    expect(r.manifest!.permissions).toEqual(['files']);
    expect('companion' in r.manifest!).toBe(false);
    expect(r.warnings).toEqual([
      'This plugin declares the "companion" permission, the "mcp.tools" permission, the "workspace" plugin kind, companion config, which are no longer supported (removed in Clubhouse 1.0) and are ignored.',
    ]);
    // The input is left as it was.
    expect(m.permissions).toEqual(['files', 'companion', 'mcp.tools']);
  });

  it('loads a plugin on API 0.7 or 0.8 that declares mcp.tools, without it', () => {
    for (const api of [0.7, 0.8]) {
      const r = validateManifest(validManifest({ engine: { api }, permissions: ['files', 'mcp.tools'], contributes: { help: {} } }));
      expect(r.valid).toBe(true);
      expect(r.manifest!.permissions).toEqual(['files']);
      expect(r.warnings).toEqual([expect.stringContaining('the "mcp.tools" permission, which is no longer supported')]);
    }
  });

  it('gives no warning when nothing removed is declared', () => {
    expect(validateManifest(validManifest()).warnings).toEqual([]);
  });

  it('still rejects an unknown kind', () => {
    const r = validateManifest(validManifest({ kind: 'robot' }));
    expect(r.errors).toContainEqual('Invalid kind: "robot". Must be "plugin" or "pack"');
  });

  // --- Help topics ---

  it('requires help for non-pack plugins', () => {
    const m = validManifest({ contributes: {} });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('must include contributes.help'));
  });

  it('validates help topic fields', () => {
    const m = validManifest({
      contributes: {
        help: { topics: [{ id: '', title: '', content: '' }] },
        tab: {},
      },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('topics[0].id must be a non-empty string'));
    expect(r.errors).toContainEqual(expect.stringContaining('topics[0].title must be a non-empty string'));
    expect(r.errors).toContainEqual(expect.stringContaining('topics[0].content must be a non-empty string'));
  });

  // --- Permissions ---

  it('requires permissions array for non-pack plugins', () => {
    const m = validManifest({ permissions: undefined });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('must include a permissions array'));
  });

  it('rejects unknown permissions', () => {
    const m = validManifest({ permissions: ['files', 'unknown-perm'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('unknown permission'));
  });

  it('rejects duplicate permissions', () => {
    const m = validManifest({ permissions: ['files', 'files'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('duplicate permission'));
  });

  it('requires parent permission when child is present', () => {
    const m = validManifest({ permissions: ['files.external'], externalRoots: [{ settingKey: 'k', root: '/r' }] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('requires the base "files" permission'));
  });

  // --- ExternalRoots / files.external ---

  it('requires files.external permission for externalRoots', () => {
    const m = validManifest({ permissions: ['files'], externalRoots: [{ settingKey: 'k', root: '/r' }] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('requires the "files.external" permission'));
  });

  it('requires externalRoots when files.external is set', () => {
    const m = validManifest({ permissions: ['files', 'files.external'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('requires at least one externalRoots entry'));
  });

  it('validates externalRoots entries', () => {
    const m = validManifest({
      permissions: ['files', 'files.external'],
      externalRoots: [{ settingKey: '', root: '' }],
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('settingKey must be a non-empty string'));
    expect(r.errors).toContainEqual(expect.stringContaining('root must be a non-empty string'));
  });

  // --- AllowedCommands / process ---

  it('requires allowedCommands when process permission is set', () => {
    const m = validManifest({ permissions: ['files', 'process'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('"process" permission requires'));
  });

  it('rejects commands with path separators', () => {
    const m = validManifest({ permissions: ['files', 'process'], allowedCommands: ['/usr/bin/git'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('must not contain path separators'));
  });

  // --- API-gated permissions ---

  it('rejects canvas permission below API 0.8', () => {
    const m = validManifest({ engine: { api: 0.7 }, permissions: ['files', 'canvas'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('Canvas permission requires API >= 0.8'));
  });

  it('rejects annex permission below API 0.8', () => {
    const m = validManifest({ engine: { api: 0.7 }, permissions: ['files', 'annex'] });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('Annex permission requires API >= 0.8'));
  });

  // --- Commands ---

  it('rejects non-boolean global in commands', () => {
    const m = validManifest({
      contributes: {
        help: { topics: [{ id: 'a', title: 'A', content: 'c' }] },
        commands: [{ id: 'cmd', global: 'yes' }],
        tab: {},
      },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('global must be a boolean'));
  });

  // --- Themes ---

  it('validates theme required fields', () => {
    const m = validManifest({
      contributes: {
        help: { topics: [{ id: 'a', title: 'A', content: 'c' }] },
        themes: [{ id: '', name: '', type: 'invalid' }],
        tab: {},
      },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('themes[0].id must be a non-empty string'));
    expect(r.errors).toContainEqual(expect.stringContaining('themes[0].name must be a non-empty string'));
    expect(r.errors).toContainEqual(expect.stringContaining('themes[0].type must be "dark" or "light"'));
  });

  // --- GlobalDialog ---

  it('requires globalDialog label', () => {
    const m = validManifest({
      contributes: {
        help: { topics: [{ id: 'a', title: 'A', content: 'c' }] },
        globalDialog: { label: '' },
        tab: {},
      },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('globalDialog.label must be a non-empty string'));
  });

  // --- CanvasWidgets (v0.8+) ---

  it('rejects canvasWidgets below API 0.8', () => {
    const m = validManifest({ engine: { api: 0.7 }, contributes: { help: { topics: [{ id: 'a', title: 'A', content: 'c' }] }, canvasWidgets: [], tab: {} } });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('contributes.canvasWidgets requires API >= 0.8'));
  });

  it('rejects duplicate canvasWidget ids', () => {
    const m = validManifest({
      permissions: ['files', 'canvas'],
      contributes: {
        help: { topics: [{ id: 'a', title: 'A', content: 'c' }] },
        canvasWidgets: [
          { id: 'w1', label: 'W1' },
          { id: 'w1', label: 'W1 dup' },
        ],
        tab: {},
      },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('duplicate'));
  });

  it('requires canvas permission for canvasWidgets', () => {
    const m = validManifest({
      permissions: ['files'],
      contributes: {
        help: { topics: [{ id: 'a', title: 'A', content: 'c' }] },
        canvasWidgets: [{ id: 'w1', label: 'W1' }],
        tab: {},
      },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('requires the "canvas" permission'));
  });

  // --- Tab/RailItem title (v0.8+) ---

  it('rejects tab.title below API 0.8', () => {
    const m = validManifest({
      engine: { api: 0.7 },
      contributes: { help: { topics: [{ id: 'a', title: 'A', content: 'c' }] }, tab: { title: 'T' } },
    });
    const r = validateManifest(m);
    expect(r.errors).toContainEqual(expect.stringContaining('contributes.tab.title requires API >= 0.8'));
  });
});

describe('exact errors of each manifest section, in order', () => {
  const errorsOf = (overrides: Record<string, unknown>) => validateManifest(validManifest(overrides)).errors;
  const contributing = (contributes: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
    errorsOf({ contributes: { help: {}, ...contributes }, ...overrides });
  const at = (path: string, errors: string[]) => errors.map((error) => `${path}${error}`);

  it('help topics', () => {
    expect(contributing({ help: { topics: {} } })).toEqual(['contributes.help.topics must be an array']);
    expect(contributing({ help: { topics: null } })).toEqual(['contributes.help.topics must be an array']);
    expect(contributing({ help: { topics: [null, 'x', { id: 1, content: '' }] } })).toEqual(at('contributes.help.topics', [
      '[0] must be an object',
      '[1] must be an object',
      '[2].id must be a non-empty string',
      '[2].title must be a non-empty string',
      '[2].content must be a non-empty string',
    ]));
    const withoutHelp: unknown[] = [undefined, null, 'x', {}, { help: null }, { help: 'x' }];
    for (const contributes of withoutHelp) {
      expect(errorsOf({ contributes })).toEqual(['Plugins must include contributes.help']);
    }
  });

  it('externalRoots', () => {
    const permissions = ['files', 'files.external'];
    expect(errorsOf({ permissions, externalRoots: [null, 3, { root: '' }, { settingKey: 1, root: 'r' }] })).toEqual(at('externalRoots', [
      '[0] must be an object',
      '[1] must be an object',
      '[2].settingKey must be a non-empty string',
      '[2].root must be a non-empty string',
      '[3].settingKey must be a non-empty string',
    ]));
    // A value that isn't an array counts as no roots, and says only that.
    expect(errorsOf({ permissions, externalRoots: 'x' })).toEqual(['"files.external" permission requires at least one externalRoots entry']);
    expect(errorsOf({ externalRoots: 'x' })).toEqual([]);
  });

  it('commands', () => {
    expect(contributing({ commands: 'x' })).toEqual([]);
    expect(contributing({ commands: [null, 'x', { defaultBinding: null, global: null }, { defaultBinding: '', global: false }] })).toEqual([
      'contributes.commands[2].defaultBinding must be a string',
      'contributes.commands[2].global must be a boolean',
    ]);
  });

  it('themes', () => {
    expect(contributing({ themes: null })).toEqual(['contributes.themes must be an array']);
    const good = { id: 't', name: 'T', type: 'dark', colors: {}, hljs: {}, terminal: {} };
    expect(contributing({
      themes: [
        null,
        { fonts: null, gradients: 'x' },
        { ...good, fonts: { ui: 1, mono: null }, gradients: { background: 1, surface: 2, accent: null } },
        { ...good, type: 'light', fonts: { ui: '' }, gradients: {} },
      ],
    })).toEqual(at('contributes.themes', [
      '[0] must be an object',
      '[1].id must be a non-empty string',
      '[1].name must be a non-empty string',
      '[1].type must be "dark" or "light"',
      '[1].colors must be an object',
      '[1].hljs must be an object',
      '[1].terminal must be an object',
      '[1].fonts must be an object',
      '[1].gradients must be an object',
      '[2].fonts.ui must be a string',
      '[2].fonts.mono must be a string',
      '[2].gradients.background must be a string',
      '[2].gradients.surface must be a string',
      '[2].gradients.accent must be a string',
    ]));
  });

  it('agentConfig and globalDialog', () => {
    expect(contributing({ agentConfig: null, globalDialog: 'x' })).toEqual([
      'contributes.agentConfig must be an object',
      'contributes.globalDialog must be an object',
    ]);
    expect(contributing({
      agentConfig: { skills: null, mcpServers: 'x', agentTemplates: 1 },
      globalDialog: { icon: 1, defaultBinding: null, commandId: {} },
    })).toEqual([
      'contributes.agentConfig.skills must be an object',
      'contributes.agentConfig.mcpServers must be an object',
      'contributes.agentConfig.agentTemplates must be an object',
      'contributes.globalDialog.label must be a non-empty string',
      'contributes.globalDialog.icon must be a string',
      'contributes.globalDialog.defaultBinding must be a string',
      'contributes.globalDialog.commandId must be a string',
    ]);
  });

  it('tab and railItem titles', () => {
    const contributes: Record<string, unknown> = { tab: { title: '' }, railItem: { title: null } };
    expect(contributing(contributes, { scope: 'dual' })).toEqual([
      'contributes.tab.title must be a non-empty string',
      'contributes.railItem.title must be a non-empty string',
    ]);
    expect(contributing(contributes, { scope: 'dual', engine: { api: 0.7 } })).toEqual([
      'contributes.tab.title requires API >= 0.8',
      'contributes.railItem.title requires API >= 0.8',
    ]);
  });

  it('canvasWidgets', () => {
    const permissions = ['canvas'];
    expect(contributing({ canvasWidgets: null })).toEqual([
      'contributes.canvasWidgets must be an array',
      'contributes.canvasWidgets requires the "canvas" permission',
    ]);
    const canvasWidgets: unknown[] = [
      null,
      { icon: 1, defaultSize: null, metadataKeys: 'x', pinnableToControls: 1 },
      { id: 'w', label: 'W', defaultSize: { width: 0, height: '1' }, metadataKeys: ['a', 2, null] },
      { id: 'w', pinnableToControls: true },
    ];
    const errors = at('contributes.canvasWidgets', [
      '[0] must be an object',
      '[1].id must be a non-empty string',
      '[1].label must be a non-empty string',
      '[1].icon must be a string',
      '[1].defaultSize must be an object',
      '[1].metadataKeys must be an array',
      '[1].pinnableToControls must be a boolean',
      '[2].defaultSize.width must be a positive number',
      '[2].defaultSize.height must be a positive number',
      '[2].metadataKeys[1] must be a string',
      '[2].metadataKeys[2] must be a string',
      '[3].id "w" is a duplicate',
      '[3].label must be a non-empty string',
    ]);
    expect(contributing({ canvasWidgets }, { permissions })).toEqual(errors);
    expect(contributing({ canvasWidgets }, { permissions, engine: { api: 0.8 } })).toEqual([
      ...errors,
      'contributes.canvasWidgets[3].pinnableToControls requires API >= 0.9',
    ]);
  });

  it('several sections at once, in the order they are checked', () => {
    expect(contributing({
      help: { topics: 1 }, canvasWidgets: 1, tab: { title: 1 }, globalDialog: 1, agentConfig: 1, themes: 1, commands: [{ global: 1 }],
    }, { permissions: ['files', 'files.external', 'canvas'], externalRoots: [1] })).toEqual([
      'contributes.help.topics must be an array',
      'externalRoots[0] must be an object',
      'contributes.commands[0].global must be a boolean',
      'contributes.themes must be an array',
      'contributes.agentConfig must be an object',
      'contributes.globalDialog must be an object',
      'contributes.tab.title must be a non-empty string',
      'contributes.canvasWidgets must be an array',
    ]);
  });
});
