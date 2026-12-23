import { describe, it, expect, vi } from 'vitest';
import * as browserModule from './main';
import { manifest } from './manifest';
import { validateBuiltinPlugin } from '../builtin-plugin-testing';
import { createMockAPI, createMockContext } from '../../testing';
import type { CanvasWidgetDescriptor } from '../../../../shared/plugin-types';

function activate() {
  const registerWidgetType = vi.fn((_descriptor: CanvasWidgetDescriptor) => ({ dispose: vi.fn() }));
  const ctx = createMockContext({ pluginId: 'browser' });
  browserModule.activate(ctx, createMockAPI({ canvas: { registerWidgetType, queryWidgets: () => [] } }));
  return { ctx, registerWidgetType };
}

describe('browser plugin module', () => {
  it('passes validateBuiltinPlugin', () => {
    expect(validateBuiltinPlugin({ manifest, module: browserModule })).toEqual({ valid: true, errors: [] });
  });

  it('registers the webview canvas widget and no panels', () => {
    const { ctx, registerWidgetType } = activate();
    expect(registerWidgetType).toHaveBeenCalledTimes(1);
    expect(registerWidgetType.mock.calls[0][0].id).toBe('webview');
    expect(ctx.subscriptions).toHaveLength(1);
    expect(browserModule).not.toHaveProperty('MainPanel');
    expect(browserModule).not.toHaveProperty('SidebarPanel');
  });

  it.each([
    [{ url: 'https://example.com/path' }, 'example.com'],
    [{}, 'Browser'],
    [{ url: 'not-a-url' }, 'Browser'],
  ])('names the card for %j', (metadata, name) => {
    const { registerWidgetType } = activate();
    expect(registerWidgetType.mock.calls[0][0].generateDisplayName!(metadata)).toBe(name);
  });
});
