import { describe, it, expect, vi } from 'vitest';
import * as gitModule from './main';
import { manifest } from './manifest';
import { validateBuiltinPlugin } from '../builtin-plugin-testing';
import { createMockAPI, createMockContext } from '../../testing';
import type { CanvasWidgetDescriptor } from '../../../../shared/plugin-types';

function activate() {
  const registerWidgetType = vi.fn((_descriptor: CanvasWidgetDescriptor) => ({ dispose: vi.fn() }));
  const ctx = createMockContext({ pluginId: 'git' });
  gitModule.activate(ctx, createMockAPI({ canvas: { registerWidgetType, queryWidgets: () => [] } }));
  return { ctx, registerWidgetType };
}

describe('git plugin module', () => {
  it('passes validateBuiltinPlugin', () => {
    expect(validateBuiltinPlugin({ manifest, module: gitModule })).toEqual({ valid: true, errors: [] });
  });

  it('registers the git-status canvas widget and no panels', () => {
    const { ctx, registerWidgetType } = activate();
    expect(registerWidgetType).toHaveBeenCalledTimes(1);
    expect(registerWidgetType.mock.calls[0][0].id).toBe('git-status');
    expect(ctx.subscriptions).toHaveLength(1);
    expect(gitModule).not.toHaveProperty('MainPanel');
    expect(gitModule).not.toHaveProperty('SidebarPanel');
  });

  it.each([
    [{ worktreePath: '/repo/worktree/' }, 'worktree'],
    [{}, 'Git Status'],
  ])('names the card for %j', (metadata, name) => {
    const { registerWidgetType } = activate();
    expect(registerWidgetType.mock.calls[0][0].generateDisplayName!(metadata)).toBe(name);
  });
});
