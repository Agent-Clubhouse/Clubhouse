import { describe, it, expect, vi } from 'vitest';
import * as terminalModule from './main';
import { manifest } from './manifest';
import { validateBuiltinPlugin } from '../builtin-plugin-testing';
import { createMockAPI, createMockContext } from '../../testing';
import type { CanvasWidgetDescriptor } from '../../../../shared/plugin-types';

function activate() {
  const registerWidgetType = vi.fn((_descriptor: CanvasWidgetDescriptor) => ({ dispose: vi.fn() }));
  const ctx = createMockContext({ pluginId: 'terminal' });
  terminalModule.activate(ctx, createMockAPI({ canvas: { registerWidgetType, queryWidgets: () => [] } }));
  return { ctx, registerWidgetType };
}

describe('terminal plugin module', () => {
  it('passes validateBuiltinPlugin', () => {
    expect(validateBuiltinPlugin({ manifest, module: terminalModule })).toEqual({ valid: true, errors: [] });
  });

  it('registers the shell canvas widget and no panels', () => {
    const { ctx, registerWidgetType } = activate();
    expect(registerWidgetType).toHaveBeenCalledTimes(1);
    expect(registerWidgetType.mock.calls[0][0].id).toBe('shell');
    expect(ctx.subscriptions).toHaveLength(1);
    expect(terminalModule).not.toHaveProperty('MainPanel');
    expect(terminalModule).not.toHaveProperty('SidebarPanel');
  });

  it.each([
    [{ cwd: '/repo/worktree/' }, 'worktree'],
    [{}, 'Terminal'],
  ])('names the card for %j', (metadata, name) => {
    const { registerWidgetType } = activate();
    expect(registerWidgetType.mock.calls[0][0].generateDisplayName!(metadata)).toBe(name);
  });
});
