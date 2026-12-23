import { describe, it, expect } from 'vitest';
import { getBuiltinPlugins } from './index';
import { CHROME_SHORTCUTS } from '../../stores/keyboardShortcutsStore';
import { getCommandActions } from '../../features/command-palette/command-actions';
import { EDITING_KEYS, KEY_PLATFORMS, type KeyPlatform } from '../../editing-keys';

/**
 * The chord a user presses for a binding on a platform: `Meta` in a binding is
 * Cmd on macOS and Ctrl elsewhere.
 */
function bindingChord(binding: string, platform: KeyPlatform): string {
  const parts = binding.split('+');
  const key = parts.pop()!;
  const mods = new Set(parts);
  const out: string[] = [];
  if (mods.has('Meta') && platform === 'darwin') out.push('Meta');
  if (mods.has('Meta') && platform !== 'darwin') out.push('Ctrl');
  if (mods.has('Alt')) out.push('Alt');
  if (mods.has('Shift')) out.push('Shift');
  out.push(key);
  return out.join('+');
}

/** True when pressing this binding on the platform would be an editing key. */
function bindingClaimsEditingKey(binding: string, platform: KeyPlatform): boolean {
  return !!binding && EDITING_KEYS[platform].has(bindingChord(binding, platform));
}

// plugin-hotkeys drops a plugin binding that collides with an app shortcut or
// another plugin's, so a colliding default ships as a silently dead shortcut.
describe('built-in plugin default shortcuts', () => {
  const bindings = getBuiltinPlugins().flatMap(({ manifest }) =>
    (manifest.contributes?.commands ?? [])
      .filter((c) => c.defaultBinding)
      .map((c) => ({ id: `${manifest.id}:${c.id}`, binding: c.defaultBinding! })));

  it('do not collide with app shortcuts', () => {
    const app = new Map(CHROME_SHORTCUTS.map((s) => [s.defaultBinding, s.id]));
    const collisions = bindings.filter((b) => app.has(b.binding)).map((b) => `${b.id} vs ${app.get(b.binding)}`);
    expect(collisions).toEqual([]);
  });

  it('do not collide with each other', () => {
    const seen = new Map<string, string>();
    const collisions: string[] = [];
    for (const b of bindings) {
      const owner = seen.get(b.binding);
      if (owner) collisions.push(`${b.id} vs ${owner}`);
      else seen.set(b.binding, b.id);
    }
    expect(collisions).toEqual([]);
  });
});

// A global binding fires while focus is in a text input, so one on an editing
// key would take that key from every input (#2314: Review had Cmd+Left/Right).
describe('global default shortcuts and editing keys', () => {
  const globalActionIds = new Set(getCommandActions().filter((a) => a.global).map((a) => a.id));
  const globals = [
    ...CHROME_SHORTCUTS
      .filter((s) => globalActionIds.has(s.id))
      .map((s) => ({ id: s.id, binding: s.defaultBinding })),
    ...getBuiltinPlugins().flatMap(({ manifest }) =>
      (manifest.contributes?.commands ?? [])
        .filter((c) => c.global && c.defaultBinding)
        .map((c) => ({ id: `${manifest.id}:${c.id}`, binding: c.defaultBinding! }))),
  ];

  it('include the app globals', () => {
    expect(globals.map((g) => g.id)).toEqual(expect.arrayContaining(['command-palette']));
  });

  it.each(KEY_PLATFORMS)('claim no editing key on %s', (platform) => {
    const claims = globals
      .filter((g) => bindingClaimsEditingKey(g.binding, platform))
      .map((g) => `${g.id} (${bindingChord(g.binding, platform)})`);
    expect(claims).toEqual([]);
  });

  it('catches the binding #2314 shipped', () => {
    expect(bindingClaimsEditingKey('Meta+ArrowLeft', 'darwin')).toBe(true);
    expect(bindingClaimsEditingKey('Meta+ArrowLeft', 'win32')).toBe(true);
    expect(bindingClaimsEditingKey('Meta+ArrowLeft', 'linux')).toBe(true);
  });
});

describe('bindingChord', () => {
  it('maps Meta to Cmd on macOS and Ctrl elsewhere', () => {
    expect(bindingChord('Meta+Shift+ArrowLeft', 'darwin')).toBe('Meta+Shift+ArrowLeft');
    expect(bindingChord('Meta+Shift+ArrowLeft', 'win32')).toBe('Ctrl+Shift+ArrowLeft');
    expect(bindingChord('Meta+Alt+R', 'linux')).toBe('Ctrl+Alt+R');
  });
});
