import { describe, expect, it } from 'vitest';
import { isValidCanvasMutation } from './canvas-mutation-validation';
import type { CanvasMutation } from './types';

describe('isValidCanvasMutation', () => {
  const validCases: Array<[string, CanvasMutation]> = [
    ['addView', { type: 'addView', viewType: 'agent', position: { x: 10, y: -20 } }],
    ['addPluginView without defaultSize', { type: 'addPluginView', pluginId: 'p1', qualifiedType: 'p1:widget', label: 'Widget', position: { x: 0, y: 0 } }],
    ['addPluginView with defaultSize', { type: 'addPluginView', pluginId: 'p1', qualifiedType: 'p1:widget', label: '', position: { x: 5, y: 5 }, defaultSize: { width: 320, height: 240 } }],
    ['removeView', { type: 'removeView', viewId: 'v1' }],
    ['moveView', { type: 'moveView', viewId: 'v1', position: { x: 100.5, y: 200.25 } }],
    ['moveViews', { type: 'moveViews', positions: { v1: { x: 1, y: 2 }, v2: { x: -3, y: 4 } } }],
    ['moveViews empty map', { type: 'moveViews', positions: {} }],
    ['resizeView', { type: 'resizeView', viewId: 'v1', size: { width: 400, height: 300 } }],
    ['focusView', { type: 'focusView', viewId: 'v1' }],
    ['updateView', { type: 'updateView', viewId: 'v1', updates: { title: 'Agent', metadata: { a: 1 } } }],
    ['setViewport', { type: 'setViewport', viewport: { panX: -50, panY: 25, zoom: 1.5 } }],
    ['zoomView string', { type: 'zoomView', viewId: 'v1' }],
    ['zoomView null', { type: 'zoomView', viewId: null }],
    ['selectView string', { type: 'selectView', viewId: 'v1' }],
    ['selectView null', { type: 'selectView', viewId: null }],
    ['addCanvas', { type: 'addCanvas' }],
    ['removeCanvas', { type: 'removeCanvas', canvasId: 'c1' }],
    ['renameCanvas', { type: 'renameCanvas', canvasId: 'c1', name: 'Renamed' }],
    ['setActiveCanvas', { type: 'setActiveCanvas', canvasId: 'c1' }],
    ['removeZone', { type: 'removeZone', zoneId: 'z1', removeContents: true }],
    ['updateZoneTheme', { type: 'updateZoneTheme', zoneId: 'z1', themeId: 'nord' }],
  ];

  it.each(validCases)('accepts valid %s mutation', (_label, mutation) => {
    expect(isValidCanvasMutation(mutation)).toBe(true);
  });

  const invalidCases: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['primitive', 'addCanvas'],
    ['array', [{ type: 'addCanvas' }]],
    ['missing type', {}],
    ['unknown type', { type: 'noop' }],
    ['addView missing position', { type: 'addView', viewType: 'agent' }],
    ['addView non-numeric position', { type: 'addView', viewType: 'agent', position: { x: '10', y: 20 } }],
    ['addView NaN position', { type: 'addView', viewType: 'agent', position: { x: Number.NaN, y: 0 } }],
    ['addView empty viewType', { type: 'addView', viewType: '', position: { x: 0, y: 0 } }],
    ['addPluginView invalid defaultSize', { type: 'addPluginView', pluginId: 'p1', qualifiedType: 'p1:w', label: 'W', position: { x: 0, y: 0 }, defaultSize: { width: 0, height: 100 } }],
    ['removeView empty viewId', { type: 'removeView', viewId: '' }],
    ['moveView Infinity position', { type: 'moveView', viewId: 'v1', position: { x: Number.POSITIVE_INFINITY, y: 1 } }],
    ['moveViews non-object positions', { type: 'moveViews', positions: null }],
    ['moveViews malformed entry', { type: 'moveViews', positions: { v1: { x: 1, y: 'bad' } } }],
    ['moveViews empty viewId key', { type: 'moveViews', positions: { '': { x: 1, y: 2 } } }],
    ['moveViews forbidden key', { type: 'moveViews', positions: JSON.parse('{"__proto__":{"x":1,"y":2}}') }],
    ['resizeView non-positive height', { type: 'resizeView', viewId: 'v1', size: { width: 100, height: -5 } }],
    ['focusView non-string viewId', { type: 'focusView', viewId: 123 }],
    ['updateView array updates', { type: 'updateView', viewId: 'v1', updates: [] }],
    ['updateView forbidden key', { type: 'updateView', viewId: 'v1', updates: JSON.parse('{"__proto__":{"polluted":true}}') }],
    ['setViewport zero zoom', { type: 'setViewport', viewport: { panX: 0, panY: 0, zoom: 0 } }],
    ['setViewport missing panY', { type: 'setViewport', viewport: { panX: 0, zoom: 1 } }],
    ['zoomView empty viewId', { type: 'zoomView', viewId: '' }],
    ['selectView numeric viewId', { type: 'selectView', viewId: 42 }],
    ['removeCanvas missing canvasId', { type: 'removeCanvas' }],
    ['renameCanvas non-string name', { type: 'renameCanvas', canvasId: 'c1', name: 7 }],
    ['setActiveCanvas empty canvasId', { type: 'setActiveCanvas', canvasId: '' }],
    ['removeZone non-boolean removeContents', { type: 'removeZone', zoneId: 'z1', removeContents: 'yes' }],
    ['updateZoneTheme missing themeId', { type: 'updateZoneTheme', zoneId: 'z1' }],
  ];

  it.each(invalidCases)('rejects invalid %s', (_label, mutation) => {
    expect(isValidCanvasMutation(mutation)).toBe(false);
  });
});
