import { describe, it, expect, vi } from 'vitest';

vi.mock('./MermaidDiagram', () => ({ MermaidDiagram: () => null }));
vi.mock('./MonacoEditor', () => ({ MonacoEditor: () => null, disposeIdleModels: vi.fn() }));

import * as filesModule from './main';
import { manifest } from './manifest';
import { validateBuiltinPlugin } from '../builtin-plugin-testing';
import { createMockAPI, createMockContext } from '../../testing';
import type { CanvasWidgetDescriptor } from '../../../../shared/plugin-types';

function activate() {
  const registerWidgetType = vi.fn((_descriptor: CanvasWidgetDescriptor) => ({ dispose: vi.fn() }));
  const ctx = createMockContext({ pluginId: 'files' });
  filesModule.activate(ctx, createMockAPI({ canvas: { registerWidgetType, queryWidgets: () => [] } }));
  return { ctx, registerWidgetType };
}

describe('files plugin module', () => {
  it('passes validateBuiltinPlugin', () => {
    expect(validateBuiltinPlugin({ manifest, module: filesModule })).toEqual({ valid: true, errors: [] });
  });

  it('registers the file-viewer canvas widget and no panels', () => {
    const { ctx, registerWidgetType } = activate();
    expect(registerWidgetType).toHaveBeenCalledTimes(1);
    expect(registerWidgetType.mock.calls[0][0].id).toBe('file-viewer');
    expect(ctx.subscriptions).toHaveLength(1);
    expect(filesModule).not.toHaveProperty('MainPanel');
    expect(filesModule).not.toHaveProperty('SidebarPanel');
  });

  it.each([
    [{ filePath: 'src/app.ts' }, 'app.ts'],
    [{}, 'File Viewer'],
  ])('names the card for %j', (metadata, name) => {
    const { registerWidgetType } = activate();
    expect(registerWidgetType.mock.calls[0][0].generateDisplayName!(metadata)).toBe(name);
  });
});
