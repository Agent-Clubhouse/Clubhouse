import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  useKeyboardShortcutsStore,
  formatBinding,
  eventToBinding,
  ShortcutDefinition,
} from '../../stores/keyboardShortcutsStore';
import { pluginHotkeyRegistry, PluginShortcut } from '../../plugins/plugin-hotkeys';
import { usePluginStore } from '../../plugins/plugin-store';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';
import { SettingsPage, SettingsSection, SettingsToggleField } from './SettingsLayout';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';

const ROW = 'flex items-center gap-3 min-h-[30px] py-1 border-t border-surface-0';
const KBD = `inline-flex items-center px-1.5 h-5 rounded border border-surface-1 ${textRole.caption} font-mono`;
const KBD_BUTTON = `${KBD} cursor-pointer hover:bg-surface-0 hover:text-ctp-text transition-colors focus-ring`;
const RECORDING = `inline-flex items-center px-1.5 h-5 rounded border border-ctp-accent ${textRole.compact} text-ctp-accent animate-pulse`;

function ResetIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

/** A binding you click to record a new one, with a reset once it differs from the default. */
function BindingControl({ actionName, binding, isModified, isEditing, onEdit, onStop, onRecord, onReset }: {
  actionName: string;
  binding: string;
  isModified: boolean;
  isEditing: boolean;
  onEdit: () => void;
  onStop: () => void;
  onRecord: (binding: string) => void;
  onReset: () => void;
}) {
  const bindingRef = useRef<HTMLButtonElement>(null);
  const text = isEditing ? 'Press a key combo…' : binding ? formatBinding(binding) : 'Unbound';
  useEffect(() => {
    if (!isEditing) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        onStop();
        return;
      }
      const recorded = eventToBinding(e);
      if (recorded) onRecord(recorded);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isEditing, onStop, onRecord]);

  return (
    <div className="flex-shrink-0 flex items-center gap-1.5">
      {isModified && !isEditing && (
        <Button
          kind="quiet"
          icon={<ResetIcon />}
          iconSize={16}
          onClick={() => { bindingRef.current?.focus(); onReset(); }}
          title="Reset to default"
          aria-label={`Reset ${actionName} to default`}
        />
      )}
      <button
        ref={bindingRef}
        type="button"
        aria-label={`Edit shortcut for ${actionName}, ${text}`}
        aria-live="polite"
        aria-disabled={isEditing || undefined}
        onClick={isEditing ? undefined : onEdit}
        className={isEditing ? RECORDING : KBD_BUTTON}
      >
        {text}
      </button>
    </div>
  );
}

function ShortcutRow({ shortcut }: { shortcut: ShortcutDefinition }) {
  const editingId = useKeyboardShortcutsStore((s) => s.editingId);
  const startEditing = useKeyboardShortcutsStore((s) => s.startEditing);
  const stopEditing = useKeyboardShortcutsStore((s) => s.stopEditing);
  const setBinding = useKeyboardShortcutsStore((s) => s.setBinding);
  const resetBinding = useKeyboardShortcutsStore((s) => s.resetBinding);

  const conflictLabel = useKeyboardShortcutsStore((s) => (shortcut.conflictWith ? s.shortcuts[shortcut.conflictWith]?.label : undefined));

  return (
    <div className={ROW} data-testid={`shortcut-row-${shortcut.id}`}>
      <span className="flex-1 min-w-0 flex flex-col">
        <span className={textRole.label}>{shortcut.label}</span>
        {shortcut.conflictWith && (
          <span className={`${textRole.compact} text-ctp-warning`}>
            Unbound because {formatBinding(shortcut.defaultBinding)} is set for {conflictLabel ?? shortcut.conflictWith}
          </span>
        )}
      </span>
      <BindingControl
        actionName={shortcut.label}
        binding={shortcut.currentBinding}
        // An action left unbound by a conflict is not "modified"; there is nothing of its own to reset.
        isModified={!shortcut.conflictWith && shortcut.currentBinding !== shortcut.defaultBinding}
        isEditing={editingId === shortcut.id}
        onEdit={() => startEditing(shortcut.id)}
        onStop={stopEditing}
        onRecord={(binding) => setBinding(shortcut.id, binding)}
        onReset={() => resetBinding(shortcut.id)}
      />
    </div>
  );
}

function PluginShortcutRow({ shortcut }: { shortcut: PluginShortcut }) {
  const [isEditing, setIsEditing] = useState(false);
  return (
    <div className={ROW}>
      <span className={`flex-1 min-w-0 ${textRole.label}`}>{shortcut.title}</span>
      <BindingControl
        actionName={shortcut.title}
        binding={shortcut.currentBinding}
        isModified={shortcut.currentBinding !== shortcut.defaultBinding}
        isEditing={isEditing}
        onEdit={() => setIsEditing(true)}
        onStop={() => setIsEditing(false)}
        onRecord={(binding) => {
          pluginHotkeyRegistry.setBinding(shortcut.fullCommandId, binding);
          setIsEditing(false);
        }}
        onReset={() => pluginHotkeyRegistry.resetBinding(shortcut.fullCommandId)}
      />
    </div>
  );
}

function usePluginShortcuts(): PluginShortcut[] {
  return useSyncExternalStore(
    (cb) => pluginHotkeyRegistry.onChange(cb).dispose,
    () => pluginHotkeyRegistry.getAll(),
  );
}

export function KeyboardShortcutsSettingsView() {
  const shortcuts = useKeyboardShortcutsStore((s) => s.shortcuts);
  const resetAll = useKeyboardShortcutsStore((s) => s.resetAll);
  const pluginShortcuts = usePluginShortcuts();
  const pluginsMap = usePluginStore((s) => s.plugins);
  const clipboardCompat = useClipboardSettingsStore((s) => s.clipboardCompat);
  const loadClipboard = useClipboardSettingsStore((s) => s.loadSettings);
  const saveClipboard = useClipboardSettingsStore((s) => s.saveSettings);

  useEffect(() => { loadClipboard(); }, [loadClipboard]);

  // Group system shortcuts by category
  const grouped: Record<string, ShortcutDefinition[]> = {};
  for (const shortcut of Object.values(shortcuts)) {
    if (!grouped[shortcut.category]) grouped[shortcut.category] = [];
    grouped[shortcut.category].push(shortcut);
  }

  // Group plugin shortcuts by plugin name
  const pluginGrouped: Record<string, PluginShortcut[]> = {};
  for (const ps of pluginShortcuts) {
    const pluginName = pluginsMap[ps.pluginId]?.manifest.name ?? ps.pluginId;
    if (!pluginGrouped[pluginName]) pluginGrouped[pluginName] = [];
    pluginGrouped[pluginName].push(ps);
  }

  const hasAnyOverride = Object.values(shortcuts).some(
    (s) => s.currentBinding !== s.defaultBinding,
  );

  return (
    <SettingsPage
      title="Keyboard shortcuts"
      description="Click a binding to record a new one. Panel shortcuts apply while an agent panel rail is visible."
      actions={hasAnyOverride ? (
        <Button onClick={resetAll} kind="ghost">
          Reset all to defaults
        </Button>
      ) : undefined}
    >
      <SettingsSection title="Compatibility">
        <SettingsToggleField
          label="Clipboard compatibility"
          help="Use explicit clipboard handling for terminal paste. Turn this on if paste does not work on your platform."
          checked={clipboardCompat}
          onChange={(v) => saveClipboard(v)}
        />
      </SettingsSection>

      {Object.entries(grouped).map(([category, items]) => (
        <SettingsSection key={category} title={category}>
          {items.map((shortcut) => (
            <ShortcutRow key={shortcut.id} shortcut={shortcut} />
          ))}
        </SettingsSection>
      ))}

      {Object.keys(pluginGrouped).length > 0 && (
        <SettingsSection title="Plugins">
          {Object.entries(pluginGrouped).map(([pluginName, items]) => (
            <div key={pluginName}>
              <div className={`${textRole.help} pt-2.5 pb-1 border-t border-surface-0`}>{pluginName}</div>
              {items.map((ps) => (
                <PluginShortcutRow key={ps.fullCommandId} shortcut={ps} />
              ))}
            </div>
          ))}
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
