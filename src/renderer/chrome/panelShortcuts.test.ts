import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { handleShortcutKeydown } from '../shortcut-dispatch';
import { buildShortcuts, CHROME_SHORTCUTS, LEGACY_SHORTCUTS, useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
import { useCommandPaletteStore } from '../stores/commandPaletteStore';
import { useQuickPromptStore } from './quickPromptStore';
import { useChromeFlagStore } from './chromeFlag';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { isTopModal, pushModal, removeModal } from '../components/layers';
const scope = { hostId: 'local', projectId: 'p', agentId: 'a' };
const previous = useKeyboardShortcutsStore.getState();
beforeEach(() => {
  useChromeFlagStore.setState({ enabled: true });
  useKeyboardShortcutsStore.setState({ shortcuts: buildShortcuts(CHROME_SHORTCUTS, {
    'panel-surface-1': 'Meta+Shift+P', 'panel-surface-4': 'Meta+Shift+4', 'panel-surface-5': 'Meta+Shift+5',
  }, { resolveCollisions: true }), editingId: null });
  useProjectStore.setState({ activeProjectId: 'p' });
  useUIStore.setState({ explorerTab: 'agents' });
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
    press('4', true);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'browser' });
    press('5', true);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'artifacts' });
    press('\\');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].open).toBe(false);
    press('p', true);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'files' });
  });
  it('uses all five default number slots and closes the active surface', () => {
    useKeyboardShortcutsStore.setState({ shortcuts: buildShortcuts(CHROME_SHORTCUTS, {}, { resolveCollisions: true }) });
    for (const [index, surface] of ['files', 'changes', 'terminal', 'browser', 'artifacts'].entries()) {
      press(String(index + 1));
      expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface });
      press(String(index + 1));
      expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: false, surface });
    }
    expect(useUIStore.getState().explorerTab).toBe('agents');
    press('\\');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'artifacts' });
  });
  it('keeps Dispatcher slots fixed and makes hidden rails safe no-ops', () => {
    useKeyboardShortcutsStore.setState({ shortcuts: buildShortcuts(CHROME_SHORTCUTS, {}, { resolveCollisions: true }) });
    const dispatcher = { ...scope, allowedSurfaces: ['browser', 'artifacts'] as const };
    useAgentPanelStore.setState({ activeScope: dispatcher });
    for (const key of ['1', '2', '3']) press(key);
    expect(useAgentPanelStore.getState().panels).toEqual({});
    press('4');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'browser' });
    press('5');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'artifacts' });
    useAgentPanelStore.setState({ panels: {}, activeScope: null });
    for (const key of ['1', '2', '3', '4', '5', '\\']) press(key);
    expect(useAgentPanelStore.getState().panels).toEqual({});
  });
  it('leaves panel actions unavailable off an agent, while recording, or under Quick Prompt', () => {
    useAgentPanelStore.getState().setActiveScope(null);
    expect(press('p', true).defaultPrevented).toBe(false);
    useAgentPanelStore.getState().setActiveScope(scope);
    useKeyboardShortcutsStore.setState({ editingId: 'panel-surface-1' });
    expect(press('p', true).defaultPrevented).toBe(false);
    useKeyboardShortcutsStore.setState({ editingId: null });
    useQuickPromptStore.setState({ open: true });
    expect(press('p', true).defaultPrevented).toBe(false);
    expect(useAgentPanelStore.getState().panels).toEqual({});
  });
  it('never opens behind a nested dialog or changes Classic mappings and Quick Agent bindings', () => {
    const dialog = Symbol('dialog'); pushModal(dialog);
    try { expect(isTopModal(dialog)).toBe(true); press('p', true); expect(useAgentPanelStore.getState().panels).toEqual({}); }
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
