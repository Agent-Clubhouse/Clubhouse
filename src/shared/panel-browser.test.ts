import { describe, expect, it } from 'vitest';
import { panelBrowserOwner, panelBrowserTargetId } from './panel-browser';

describe('panel Browser identity', () => {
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
