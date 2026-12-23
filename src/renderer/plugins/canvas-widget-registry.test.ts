import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  registerCanvasWidgetType,
  getRegisteredWidgetTypes,
  getRegisteredWidgetType,
  qualifyWidgetType,
  parsePluginWidgetType,
  onRegistryChange,
  generatePluginWidgetDisplayName,
  preRegisterFromManifest,
  isWidgetPending,
  _resetRegistryForTesting,
} from './canvas-widget-registry';
import type { PluginCanvasWidgetDeclaration, CanvasWidgetDescriptor } from '../../shared/plugin-types';
import React from 'react';

function makeDeclaration(id: string, label = 'Test Widget'): PluginCanvasWidgetDeclaration {
  return { id, label, icon: '+', metadataKeys: ['key1'] };
}

function makeDescriptor(id: string, generateDisplayName?: (m: any) => string): CanvasWidgetDescriptor {
  return {
    id,
    component: (() => React.createElement('div')) as any,
    generateDisplayName,
  };
}

describe('canvas-widget-registry', () => {
  beforeEach(() => {
    _resetRegistryForTesting();
  });

  // ── qualifyWidgetType / parsePluginWidgetType ──────────────────────

  describe('qualifyWidgetType', () => {
    it('creates a qualified type string', () => {
      expect(qualifyWidgetType('my-plugin', 'chart')).toBe('plugin:my-plugin:chart');
    });
  });

  describe('parsePluginWidgetType', () => {
    it('parses a qualified type', () => {
      expect(parsePluginWidgetType('plugin:my-plugin:chart')).toEqual({
        pluginId: 'my-plugin',
        widgetId: 'chart',
      });
    });

    it('returns null for non-plugin types', () => {
      expect(parsePluginWidgetType('agent')).toBeNull();
      expect(parsePluginWidgetType('file')).toBeNull();
    });

    it('handles colons in widget ID', () => {
      expect(parsePluginWidgetType('plugin:my-plugin:sub:thing')).toEqual({
        pluginId: 'my-plugin',
        widgetId: 'sub:thing',
      });
    });
  });

  // ── Registration ──────────────────────────────────────────────────

  describe('registerCanvasWidgetType', () => {
    it('registers a widget type and makes it retrievable', () => {
      const decl = makeDeclaration('chart');
      const desc = makeDescriptor('chart');
      registerCanvasWidgetType('my-plugin', decl, desc);

      const types = getRegisteredWidgetTypes();
      expect(types).toHaveLength(1);
      expect(types[0].qualifiedType).toBe('plugin:my-plugin:chart');
      expect(types[0].pluginId).toBe('my-plugin');
      expect(types[0].declaration).toBe(decl);
      expect(types[0].descriptor).toBe(desc);
    });

    it('returns a disposable that unregisters', () => {
      const disposable = registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      expect(getRegisteredWidgetTypes()).toHaveLength(1);

      disposable.dispose();
      expect(getRegisteredWidgetTypes()).toHaveLength(0);
    });

    it('keeps a later registration when an earlier one is disposed', () => {
      const stale = registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      const descriptor = makeDescriptor('chart');
      const current = registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), descriptor);
      const listener = vi.fn();
      onRegistryChange(listener);

      stale.dispose();
      expect(getRegisteredWidgetType('plugin:my-plugin:chart')?.descriptor).toBe(descriptor);
      expect(listener).not.toHaveBeenCalled();

      current.dispose();
      expect(getRegisteredWidgetTypes()).toHaveLength(0);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('goes back to an earlier registration when a later one is disposed', () => {
      const descriptor = makeDescriptor('chart');
      registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), descriptor);
      const later = registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      const listener = vi.fn();
      onRegistryChange(listener);

      later.dispose();

      expect(getRegisteredWidgetTypes().map((widget) => widget.descriptor)).toEqual([descriptor]);
      expect(listener).toHaveBeenCalledOnce();
    });

    it('can register multiple widget types from different plugins', () => {
      registerCanvasWidgetType('plugin-a', makeDeclaration('chart'), makeDescriptor('chart'));
      registerCanvasWidgetType('plugin-b', makeDeclaration('table'), makeDescriptor('table'));

      const types = getRegisteredWidgetTypes();
      expect(types).toHaveLength(2);
      expect(types.map((t) => t.qualifiedType)).toEqual([
        'plugin:plugin-a:chart',
        'plugin:plugin-b:table',
      ]);
    });

    it('can register multiple widget types from same plugin', () => {
      registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      registerCanvasWidgetType('my-plugin', makeDeclaration('table'), makeDescriptor('table'));

      expect(getRegisteredWidgetTypes()).toHaveLength(2);
    });
  });

  describe('getRegisteredWidgetType', () => {
    it('returns the entry for a qualified type', () => {
      registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      const entry = getRegisteredWidgetType('plugin:my-plugin:chart');
      expect(entry).toBeDefined();
      expect(entry!.pluginId).toBe('my-plugin');
    });

    it('returns undefined for unregistered types', () => {
      expect(getRegisteredWidgetType('plugin:unknown:thing')).toBeUndefined();
    });
  });

  // ── Change listeners ──────────────────────────────────────────────

  describe('onRegistryChange', () => {
    it('fires on register', () => {
      const listener = vi.fn();
      onRegistryChange(listener);
      registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('fires on dispose', () => {
      const listener = vi.fn();
      onRegistryChange(listener);
      const d = registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      listener.mockClear();
      d.dispose();
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('can be disposed', () => {
      const listener = vi.fn();
      const sub = onRegistryChange(listener);
      sub.dispose();
      registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // ── Pre-registration ──────────────────────────────────────────────

  describe('preRegisterFromManifest', () => {
    it('creates a placeholder entry with _pending flag and null component', () => {
      const decl = makeDeclaration('group-project', 'Group Project');
      preRegisterFromManifest('group-project', decl);

      const entry = getRegisteredWidgetType('plugin:group-project:group-project');
      expect(entry).toBeDefined();
      expect(entry!.pluginId).toBe('group-project');
      expect(entry!.declaration).toBe(decl);
      expect(entry!.descriptor.component).toBeNull();
      expect(isWidgetPending('plugin:group-project:group-project')).toBe(true);
    });

    it('does not overwrite an already-registered widget', () => {
      const decl = makeDeclaration('chart');
      const desc = makeDescriptor('chart');
      registerCanvasWidgetType('my-plugin', decl, desc);

      preRegisterFromManifest('my-plugin', decl);

      const entry = getRegisteredWidgetType('plugin:my-plugin:chart');
      expect(entry!.descriptor.component).not.toBeNull();
      expect(isWidgetPending('plugin:my-plugin:chart')).toBe(false);
    });

    it('placeholder is replaced when real plugin activates', () => {
      const decl = makeDeclaration('group-project', 'Group Project');
      preRegisterFromManifest('group-project', decl);

      expect(isWidgetPending('plugin:group-project:group-project')).toBe(true);

      const desc = makeDescriptor('group-project');
      registerCanvasWidgetType('group-project', decl, desc);

      expect(isWidgetPending('plugin:group-project:group-project')).toBe(false);
      const entry = getRegisteredWidgetType('plugin:group-project:group-project');
      expect(entry!.descriptor.component).not.toBeNull();
    });
  });

  it('keeps the place of a placeholder when the real widget replaces it', () => {
    for (const id of ['first', 'second', 'third']) preRegisterFromManifest('my-plugin', makeDeclaration(id));

    registerCanvasWidgetType('my-plugin', makeDeclaration('first'), makeDescriptor('first'));

    expect(getRegisteredWidgetTypes().map((widget) => widget.declaration.id)).toEqual(['first', 'second', 'third']);
    expect(isWidgetPending('plugin:my-plugin:first')).toBe(false);
  });

  it('does not go back to a placeholder', () => {
    preRegisterFromManifest('my-plugin', makeDeclaration('chart'));
    registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart')).dispose();

    expect(getRegisteredWidgetType('plugin:my-plugin:chart')).toBeUndefined();
  });

  describe('isWidgetPending', () => {
    it('returns false for unregistered types', () => {
      expect(isWidgetPending('plugin:unknown:thing')).toBe(false);
    });

    it('returns false for normally registered types', () => {
      registerCanvasWidgetType('my-plugin', makeDeclaration('chart'), makeDescriptor('chart'));
      expect(isWidgetPending('plugin:my-plugin:chart')).toBe(false);
    });

    it('returns true for pre-registered placeholders', () => {
      preRegisterFromManifest('my-plugin', makeDeclaration('chart'));
      expect(isWidgetPending('plugin:my-plugin:chart')).toBe(true);
    });
  });

  // ── Display name generation ───────────────────────────────────────

  describe('generatePluginWidgetDisplayName', () => {
    it('uses descriptor callback if provided', () => {
      const decl = makeDeclaration('chart', 'Chart');
      const desc = makeDescriptor('chart', (meta) => `Chart: ${meta.title}`);
      const d = registerCanvasWidgetType('my-plugin', decl, desc);
      const entry = getRegisteredWidgetType('plugin:my-plugin:chart')!;

      expect(generatePluginWidgetDisplayName(entry, { title: 'Sales' })).toBe('Chart: Sales');
      d.dispose();
    });

    it('falls back to manifest label when callback is not provided', () => {
      const decl = makeDeclaration('chart', 'My Chart');
      const desc = makeDescriptor('chart');
      const d = registerCanvasWidgetType('my-plugin', decl, desc);
      const entry = getRegisteredWidgetType('plugin:my-plugin:chart')!;

      expect(generatePluginWidgetDisplayName(entry, {})).toBe('My Chart');
      d.dispose();
    });

    it('falls back to manifest label when callback throws', () => {
      const decl = makeDeclaration('chart', 'Fallback Label');
      const desc = makeDescriptor('chart', () => { throw new Error('boom'); });
      const d = registerCanvasWidgetType('my-plugin', decl, desc);
      const entry = getRegisteredWidgetType('plugin:my-plugin:chart')!;

      expect(generatePluginWidgetDisplayName(entry, {})).toBe('Fallback Label');
      d.dispose();
    });
  });
});
