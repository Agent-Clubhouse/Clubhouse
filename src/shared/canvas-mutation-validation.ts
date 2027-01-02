import { isRecord } from './records';
import type { CanvasMutation } from './types';

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasSafeKeys(value: Record<string, unknown>): boolean {
  return Object.keys(value).every((key) => !FORBIDDEN_RECORD_KEYS.has(key));
}

function isPosition(value: unknown): value is { x: number; y: number } {
  return isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

function isSize(value: unknown): value is { width: number; height: number } {
  return isRecord(value)
    && isFiniteNumber(value.width) && value.width > 0
    && isFiniteNumber(value.height) && value.height > 0;
}

function isViewport(value: unknown): value is { panX: number; panY: number; zoom: number } {
  return isRecord(value)
    && isFiniteNumber(value.panX)
    && isFiniteNumber(value.panY)
    && isFiniteNumber(value.zoom) && value.zoom > 0;
}

function isPositionsMap(value: unknown): value is Record<string, { x: number; y: number }> {
  if (!isRecord(value) || !hasSafeKeys(value)) return false;
  return Object.entries(value).every(([id, pos]) => id.length > 0 && isPosition(pos));
}

/**
 * Runtime boundary validator for inbound Annex `canvas:mutation` payloads (#4479).
 * Confirms every variant matches `CanvasMutation` before it can reach saved canvas
 * storage or be forwarded to renderer stores.
 */
export function isValidCanvasMutation(value: unknown): value is CanvasMutation {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  switch (value.type) {
    case 'addView':
      return isNonEmptyString(value.viewType) && isPosition(value.position);
    case 'addPluginView':
      return isNonEmptyString(value.pluginId)
        && isNonEmptyString(value.qualifiedType)
        && typeof value.label === 'string'
        && isPosition(value.position)
        && (value.defaultSize === undefined || isSize(value.defaultSize));
    case 'removeView':
    case 'focusView':
      return isNonEmptyString(value.viewId);
    case 'moveView':
      return isNonEmptyString(value.viewId) && isPosition(value.position);
    case 'moveViews':
      return isPositionsMap(value.positions);
    case 'resizeView':
      return isNonEmptyString(value.viewId) && isSize(value.size);
    case 'updateView':
      return isNonEmptyString(value.viewId) && isRecord(value.updates) && hasSafeKeys(value.updates);
    case 'setViewport':
      return isViewport(value.viewport);
    case 'zoomView':
    case 'selectView':
      return value.viewId === null || isNonEmptyString(value.viewId);
    case 'addCanvas':
      return true;
    case 'removeCanvas':
    case 'setActiveCanvas':
      return isNonEmptyString(value.canvasId);
    case 'renameCanvas':
      return isNonEmptyString(value.canvasId) && typeof value.name === 'string';
    case 'removeZone':
      return isNonEmptyString(value.zoneId) && typeof value.removeContents === 'boolean';
    case 'updateZoneTheme':
      return isNonEmptyString(value.zoneId) && typeof value.themeId === 'string';
    default:
      return false;
  }
}
