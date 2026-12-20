import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { handleShortcutKeydown } from '../shortcut-dispatch';
import { buildShortcuts, CHROME_SHORTCUTS, LEGACY_SHORTCUTS, useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
import { useCommandPaletteStore } from '../stores/commandPaletteStore';
import { useQuickPromptStore } from './quickPromptStore';
import { useChromeFlagStore } from './chromeFlag';
import { panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { isTopModal, pushModal, removeModal } from '../components/layers';
const scope = { hostId: 'local', projectId: 'p', agentId: 'a' };
const previous = useKeyboardShortcutsStore.getState();
beforeEach(() => {
  useChromeFlagStore.setState({ enabled: true });
  useKeyboardShortcutsStore.setState({ shortcuts: buildShortcuts(CHROME_SHORTCUTS, {}, { resolveCollisions: true }), editingId: null });
  useAgentPanelStore.setState({ panels: {}, activeScope: scope });
  useCommandPaletteStore.setState({ isOpen: false });
  useQuickPromptStore.setState({ open: false });
});
afterEach(() => { useKeyboardShortcutsStore.setState(previous); useChromeFlagStore.setState({ enabled: false }); });
const press = (key: string, shiftKey = false) => {
  const event = new KeyboardEvent('keydown', { key, metaKey: true, shiftKey, cancelable: true });
  handleShortcutKeydown(event);
  return event;
};
describe('panel shortcuts through the configurable dispatcher', () => {
  it('routes fixed Browser/Artifacts slots and toggle, using customized bindings', () => {
    press('4');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'browser' });
    press('5');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'artifacts' });
    press('\\');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].open).toBe(false);
    useKeyboardShortcutsStore.setState({ shortcuts: buildShortcuts(CHROME_SHORTCUTS, { 'panel-surface-1': 'Meta+Shift+P' }, { resolveCollisions: true }) });
    expect(press('1').defaultPrevented).toBe(false);
    press('p', true);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'files' });
  });
  it('leaves panel actions unavailable off an agent, while recording, or under Quick Prompt', () => {
    useAgentPanelStore.getState().setActiveScope(null);
    expect(press('1').defaultPrevented).toBe(false);
    useAgentPanelStore.getState().setActiveScope(scope);
    useKeyboardShortcutsStore.setState({ editingId: 'panel-surface-1' });
    expect(press('1').defaultPrevented).toBe(false);
    useKeyboardShortcutsStore.setState({ editingId: null });
    useQuickPromptStore.setState({ open: true });
    expect(press('1').defaultPrevented).toBe(false);
    expect(useAgentPanelStore.getState().panels).toEqual({});
  });
  it('never opens behind a nested dialog or changes Classic mappings and Quick Agent bindings', () => {
    const dialog = Symbol('dialog'); pushModal(dialog);
    try { expect(isTopModal(dialog)).toBe(true); press('2'); expect(useAgentPanelStore.getState().panels).toEqual({}); }
    finally { removeModal(dialog); }
    const legacy = buildShortcuts(LEGACY_SHORTCUTS, {});
    expect(legacy['switch-agent-1'].currentBinding).toBe('Meta+1');
    expect(legacy['switch-project-1'].currentBinding).toBe('Meta+Alt+1');
    expect(legacy['new-quick-agent'].currentBinding).toBe('Meta+Shift+N');
    expect(legacy['panel-surface-1']).toBeUndefined();
    const chrome = useKeyboardShortcutsStore.getState().shortcuts;
    expect(chrome['switch-agent-1'].currentBinding).toBe('Meta+Alt+1');
    expect(chrome['open-quick-agent'].currentBinding).toBe('Meta+N');
    expect(chrome['new-quick-agent'].currentBinding).toBe('Meta+Shift+N');
  });
});
