/** The sidebar's own controls: its menus, its filter and the button that opens the command palette. */
import React from 'react';
import { useCallback, useRef, useState } from 'react';
import { formatShortcut, Tooltip } from '../components/Tooltip';
import { useCommandPaletteStore } from '../stores/commandPaletteStore';
import { useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
import { useClickOutside } from './sidebar/useClickOutside';

export function MenuButton({ label, testId, children, items, disabled }: {
  label: string;
  testId: string;
  children: React.ReactNode;
  items: Array<{ label: string; shortcut?: string; onSelect: () => void }>;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useClickOutside(ref, open, close);
  return (
    <div ref={ref} className="relative">
      <Tooltip content={label} disabled={open}>
        <button
          type="button"
          data-testid={testId}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={label}
          disabled={disabled}
          onClick={() => setOpen((o) => !o)}
          className="h-7 px-2.5 rounded-md flex items-center gap-1.5 text-xs font-medium text-ctp-accent bg-ctp-accent/15 hover:bg-ctp-accent/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {children}
        </button>
      </Tooltip>
      {open && (
        <div role="menu" className="absolute right-0 top-8 z-dropdown min-w-[180px] py-1 rounded-lg border border-surface-1 bg-ctp-mantle shadow-xl">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => { setOpen(false); item.onSelect(); }}
              className="w-full px-3 py-1.5 flex items-center gap-4 text-left text-xs text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer"
            >
              {item.label}
              {item.shortcut && <kbd className="ml-auto font-sans text-ctp-overlay1">{item.shortcut}</kbd>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const FunnelIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 5h16l-6 7.5V18l-4 2v-7.5z" />
  </svg>
);

/**
 * The filter field (#2031): a real text field that narrows the project tree in
 * place. Esc clears it, Down moves into the results, Enter opens the first one.
 */
export function SidebarFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const results = () => e.currentTarget.closest('aside')?.querySelectorAll<HTMLElement>('[data-testid="filter-results"] [role="treeitem"]');
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (value) onChange('');
      else e.currentTarget.blur();
    } else if (e.key === 'ArrowDown' && value) {
      const first = results()?.[0];
      if (first) { e.preventDefault(); first.focus(); }
    } else if (e.key === 'Enter' && value) {
      e.preventDefault();
      // The first agent if there is one, else the first project.
      const items = [...(results() ?? [])];
      (items.find((el) => el.dataset.treeKey?.startsWith('agent:')) ?? items[0])?.click();
    }
  };
  return (
    <div className="relative flex-1 min-w-0">
      <span className="absolute left-2 top-1/2 -translate-y-1/2 flex text-ctp-overlay1 pointer-events-none">{FunnelIcon}</span>
      <input
        ref={inputRef}
        type="text"
        data-testid="chrome-filter"
        aria-label="Filter projects and agents"
        placeholder="Filter"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        spellCheck={false}
        autoComplete="off"
        className={`w-full h-7 pl-[26px] ${value ? 'pr-7' : 'pr-2'} rounded-md border border-surface-1 bg-ctp-crust text-[12.5px] text-ctp-text placeholder:text-ctp-placeholder focus-ring`}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear filter"
          title="Clear filter"
          onClick={() => { onChange(''); inputRef.current?.focus(); }}
          className="absolute right-1 top-1/2 -translate-y-1/2 w-5 h-5 rounded flex items-center justify-center text-ctp-overlay1 hover:text-ctp-text cursor-pointer focus-ring"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12" /></svg>
        </button>
      )}
    </div>
  );
}

const CommandGlyph = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z" />
  </svg>
);

/**
 * The bordered command palette button (#2031): the ⌘ glyph on macOS, a Ctrl K
 * keycap elsewhere, where ⌘ means nothing. Pressed while the palette is open.
 */
export function PaletteButton({ onOpen }: { onOpen: () => void }) {
  const isOpen = useCommandPaletteStore((s) => s.isOpen);
  const binding = useKeyboardShortcutsStore((s) => s.shortcuts['command-palette']?.currentBinding);
  const mac = window.clubhouse.platform === 'darwin';
  // ⌘K on macOS, Ctrl+K elsewhere; the keycap spells it "Ctrl K".
  const shortcut = binding ? formatShortcut(binding) : '';
  return (
    <Tooltip content="Command palette" shortcutAction="command-palette">
    <button
      type="button"
      data-testid="chrome-palette-button"
      aria-label="Command palette"
      aria-keyshortcuts={binding ? binding.replace('Meta', mac ? 'Meta' : 'Control') : undefined}
      aria-pressed={isOpen}
      onClick={onOpen}
      className={`flex-shrink-0 h-7 rounded-md border flex items-center justify-center cursor-pointer focus-ring ${
        mac || !shortcut ? 'w-7' : 'px-2 text-xs font-medium whitespace-nowrap'
      } ${isOpen ? 'border-surface-2 bg-surface-0 text-ctp-text' : 'border-surface-1 text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text'}`}
    >
      {mac || !shortcut ? CommandGlyph : shortcut.replace(/\+/g, ' ')}
    </button>
    </Tooltip>
  );
}
