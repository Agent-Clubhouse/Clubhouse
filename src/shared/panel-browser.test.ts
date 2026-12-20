import { describe, expect, it } from 'vitest';
import { panelBrowserOwner, panelBrowserTargetId, isReservedPanelBrowserTargetId, parsePanelBrowserTargetId } from './panel-browser';

describe('panel Browser identity', () => {
  it.each(['panel-browser:', 'panel-browser:A:T:extra', 'panel-browser:A:T'])('reserves the whole panel namespace %s', id => {
    expect(isReservedPanelBrowserTargetId(id)).toBe(true);
  });
  it('parses only fully valid panel identities', () => {
    expect(parsePanelBrowserTargetId('panel-browser:A:T')).toEqual({ agentId: 'A', tabId: 'T' });
    expect(parsePanelBrowserTargetId('panel-browser:A:T:extra')).toBeNull();
    expect(parsePanelBrowserTargetId('panel-browser:')).toBeNull();
    expect(isReservedPanelBrowserTargetId('widget-1')).toBe(false);
  });
  it('encodes ownership in a deterministic reserved namespace', () => {
    const target = panelBrowserTargetId('agent-1', 'tab_2');
    expect(target).toBe('panel-browser:agent-1:tab_2');
    expect(panelBrowserOwner(target)).toBe('agent-1');
    expect(panelBrowserOwner('canvas-widget-123')).toBeUndefined();
  });
  it.each(['', 'a:b', 'a/b', 'a b', 'é', 'x'.repeat(129)])('refuses ambiguous or oversized components %j', id => {
    expect(() => panelBrowserTargetId(id, 'tab')).toThrow();
    expect(() => panelBrowserTargetId('agent', id)).toThrow();
  });
  it('does not accept appended ownership components', () => {
    expect(panelBrowserOwner('panel-browser:agent:tab:other')).toBeUndefined();
  });
});
