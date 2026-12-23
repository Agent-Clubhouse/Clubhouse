/** What a plugin registers, with the real plugin API and registries, while its starts come and go. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetActiveContexts, activatePlugin, deactivatePlugin, stopPlugin } from './plugin-loader';
import { usePluginStore } from './plugin-store';
import { pluginCommandRegistry } from './plugin-commands';
import { pluginHotkeyRegistry } from './plugin-hotkeys';
import { _resetRegistryForTesting, getRegisteredWidgetType } from './canvas-widget-registry';
import type { PluginAPI, PluginContext, PluginManifest, PluginModule } from '../../shared/plugin-types';

vi.mock('./renderer-logger', () => ({ rendererLog: vi.fn() }));

const manifest: PluginManifest = {
  id: 'many',
  name: 'Many',
  version: '1.0.0',
  engine: { api: 0.9 },
  scope: 'dual',
  permissions: ['commands', 'canvas'],
  contributes: { help: {}, canvasWidgets: [{ id: 'card', label: 'Card', icon: '+', metadataKeys: [] }] },
};

/** Registers a command, a command with a hotkey and a widget, which all tell which start they belong to. */
function registerAll(api: PluginAPI, ran: string[], name: string): void {
  api.commands.register('plain', () => { ran.push(`${name} command`); });
  api.commands.registerWithHotkey('bound', name, () => { ran.push(`${name} hotkey`); }, 'Meta+Shift+9');
  api.canvas.registerWidgetType({ id: 'card', component: () => null, generateDisplayName: () => name });
}

/** Which start each registration belongs to now. */
async function current(ran: string[]) {
  ran.length = 0;
  await pluginCommandRegistry.execute('many:plain');
  await pluginHotkeyRegistry.findByBinding('Meta+Shift+9')?.handler();
  return [...ran, `${getRegisteredWidgetType('plugin:many:card')?.descriptor.generateDisplayName?.({})} widget`];
}
const allOf = (name: string) => [`${name} command`, `${name} hotkey`, `${name} widget`];

describe('what a plugin registers', () => {
  const ran: string[] = [];

  /** A built-in that is on in the app and in project A. */
  function register(activate: PluginModule['activate']): void {
    const store = usePluginStore.getState();
    store.registerPlugin(manifest, 'builtin', '', 'registered');
    store.setPluginModule('many', { activate });
    store.enableApp('many');
    store.enableForProject('a', 'many');
  }

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    usePluginStore.setState({ plugins: {}, modules: {}, appEnabled: [], projectEnabled: {}, pluginSettings: {} });
    _resetActiveContexts();
    _resetRegistryForTesting();
    pluginCommandRegistry.clear();
    pluginHotkeyRegistry.clear();
  });

  it('goes back to what it registered app-wide when it stops in a project', async () => {
    register((_ctx, api) => registerAll(api, ran, api.context.projectId ?? 'app'));
    await activatePlugin('many');
    await activatePlugin('many', 'a', '/a');
    expect(await current(ran)).toEqual(allOf('a'));

    await deactivatePlugin('many', 'a');
    expect(await current(ran)).toEqual(allOf('app'));

    await stopPlugin('many');
    expect(pluginCommandRegistry.has('many:plain')).toBe(false);
    expect(pluginHotkeyRegistry.getAll()).toEqual([]);
    expect(getRegisteredWidgetType('plugin:many:card')).toBeUndefined();
  });

  it('keeps what a new start registered when the one before registers late', async () => {
    let wake!: () => void;
    let late: string[] | undefined;
    const activate = vi.fn()
      .mockImplementationOnce(async (_ctx: PluginContext, api: PluginAPI) => {
        await new Promise<void>((resolve) => { wake = resolve; });
        registerAll(api, ran, 'old');
        // Right away, before anything of it is cleaned up.
        late = await current(ran);
      })
      .mockImplementationOnce((_ctx: PluginContext, api: PluginAPI) => registerAll(api, ran, 'new'));
    register(activate);
    const old = activatePlugin('many');
    await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce());
    usePluginStore.getState().disableApp('many');
    await stopPlugin('many');
    usePluginStore.getState().enableApp('many');
    await activatePlugin('many');

    wake();
    await old;

    expect(late).toEqual(allOf('new'));
    expect(await current(ran)).toEqual(allOf('new'));
  });
});
