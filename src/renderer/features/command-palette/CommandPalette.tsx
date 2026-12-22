import React, { useMemo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useCommandPaletteStore } from '../../stores/commandPaletteStore';
import { useUIStore } from '../../stores/uiStore';
import { CommandPaletteInput } from './CommandPaletteInput';
import { CommandPaletteList, optionId } from './CommandPaletteList';
import { useCommandSource } from './use-command-source';
import { fuzzyFilter, FuzzyFilterItem } from './fuzzy-match';
import { CATEGORY, CommandItem } from './command-registry';
import type { HelpSection } from '../help/help-content';
import { rendererLog } from '../../plugins/renderer-logger';
import { searchHelpTopics } from '../help/help-search';
import { pushModal, removeModal } from '../../components/layers';

const LISTBOX_ID = 'command-palette-results';
/** Help answers the same question as the palette, so a few topics join the results. */
const HELP_RESULTS = 3;

const MODE_HINTS: { prefix: string; label: string }[] = [
  { prefix: '>', label: 'commands' },
  { prefix: '@', label: 'agents' },
  { prefix: '/', label: 'projects' },
  { prefix: '#', label: 'canvases' },
];

function stripPrefix(query: string): string {
  if (query.startsWith('>') || query.startsWith('@') || query.startsWith('#') || query.startsWith('/')) {
    return query.slice(1);
  }
  return query;
}

function helpItems(sections: HelpSection[], query: string): FuzzyFilterItem<CommandItem>[] {
  return searchHelpTopics(sections, query).slice(0, HELP_RESULTS).map((r) => ({
    item: {
      id: `help:${r.sectionId}:${r.topic.id}`,
      label: r.topic.title,
      category: CATEGORY.help,
      icon: 'help',
      detail: r.sectionTitle,
      execute: () => {
        const ui = useUIStore.getState();
        if (ui.explorerTab !== 'help') ui.toggleHelp();
        ui.setHelpSection(r.sectionId);
        // setHelpSection clears the topic, so set it after.
        ui.setHelpTopic(r.topic.id);
      },
    },
    score: r.score,
    matches: [] as number[],
  }));
}

/**
 * The command palette (spec #2024): centered over the window in the chrome menu
 * style, with dialog semantics. Prefix modes (> @ / #) narrow the list, with
 * their hints in the footer.
 */
export function CommandPalette() {
  const isOpen = useCommandPaletteStore((s) => s.isOpen);
  // The body builds a row for every agent, project and canvas, and rebuilds them
  // as agents change, so it exists only while the palette is open.
  return isOpen ? <OpenCommandPalette /> : null;
}

function OpenCommandPalette() {
  const query = useCommandPaletteStore((s) => s.query);
  const mode = useCommandPaletteStore((s) => s.mode);
  const close = useCommandPaletteStore((s) => s.close);
  const moveSelection = useCommandPaletteStore((s) => s.moveSelection);
  const syncSelectedIndex = useCommandPaletteStore((s) => s.syncSelectedIndex);
  const selectedIndex = useCommandPaletteStore((s) => s.selectedIndex);
  const recordRecent = useCommandPaletteStore((s) => s.recordRecent);
  const isRecent = useCommandPaletteStore((s) => s.isRecent);
  const allCommands = useCommandSource();
  const dialogRef = useRef<HTMLDivElement>(null);

  // Remember the opener in a layout effect: those all run before the search
  // field's useEffect takes focus. StrictMode replays this on every open, after
  // the field has focus, so never record anything inside the palette.
  const openerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!dialogRef.current?.contains(active)) openerRef.current = active;
  }, []);

  // Focus goes back where it was when the palette closes. While open the
  // palette is the top layer, so a Modal under it leaves Tab and Esc alone (layers.ts).
  useEffect(() => {
    const token = Symbol('command-palette');
    pushModal(token);
    return () => {
      removeModal(token);
      const previous = openerRef.current;
      if (previous?.isConnected && (document.activeElement === document.body || dialogRef.current?.contains(document.activeElement))) {
        previous.focus();
      }
    };
  }, []);

  // Help's text loads when the palette opens, not at launch (#4515).
  const [helpSections, setHelpSections] = useState<HelpSection[]>([]);
  useEffect(() => {
    if (helpSections.length > 0) return;
    let live = true;
    import('../help/help-content').then(
      ({ HELP_SECTIONS }) => { if (live) setHelpSections(HELP_SECTIONS); },
      (err: unknown) => rendererLog('core:renderer', 'warn', 'Could not load Help for the command palette', { meta: { error: err instanceof Error ? err.message : String(err) } }),
    );
    return () => { live = false; };
  }, [helpSections]);

  // Filter by mode
  const modeFiltered = useMemo(() => {
    if (mode === 'commands') return allCommands.filter((c) => c.category === CATEGORY.commands || c.category === CATEGORY.settings);
    if (mode === 'agents') return allCommands.filter((c) => c.category === CATEGORY.agents);
    if (mode === 'projects') return allCommands.filter((c) => c.category === CATEGORY.projects);
    if (mode === 'canvases') return allCommands.filter((c) => c.category === CATEGORY.canvases);
    return allCommands;
  }, [allCommands, mode]);

  // Fuzzy filter
  const filteredItems: FuzzyFilterItem<CommandItem>[] = useMemo(() => {
    const searchQuery = stripPrefix(query).trim();
    const filtered = fuzzyFilter(
      searchQuery ? modeFiltered : modeFiltered.filter((c) => !c.searchOnly),
      searchQuery,
      (item) => item.label,
      (item) => item.keywords || [],
    );

    // Promote recent commands: show in "Recent" group when no query,
    // boost score when query is active so recents rank higher among matches
    const recents: FuzzyFilterItem<CommandItem>[] = [];
    const rest: FuzzyFilterItem<CommandItem>[] = [];
    for (const item of filtered) {
      if (isRecent(item.item.id)) {
        if (!searchQuery) {
          recents.push({ ...item, item: { ...item.item, category: CATEGORY.recent } });
        } else {
          recents.push({ ...item, score: item.score + 20 });
        }
      } else {
        rest.push(item);
      }
    }

    if (!searchQuery) {
      return [...recents, ...rest];
    }

    // Re-sort with boosted scores
    const ranked = [...recents, ...rest].sort((a, b) => b.score - a.score);
    return mode === 'all' ? [...ranked, ...helpItems(helpSections, searchQuery)] : ranked;
  }, [modeFiltered, query, mode, isRecent, helpSections]);

  // Keep the highlighted item anchored when async sources (settings flags,
  // cross-project canvases, live agents) add or remove rows while the palette
  // is open, without overriding explicit query resets.
  const selectedItemIdRef = useRef<string | null>(null);
  const prevQueryRef = useRef(query);
  const prevItemsRef = useRef(filteredItems);
  const prevIndexRef = useRef(selectedIndex);

  useLayoutEffect(() => {
    const queryChanged = prevQueryRef.current !== query;
    const itemsChanged = prevItemsRef.current !== filteredItems;
    const indexChanged = prevIndexRef.current !== selectedIndex;
    prevQueryRef.current = query;
    prevItemsRef.current = filteredItems;
    prevIndexRef.current = selectedIndex;

    if (queryChanged) {
      selectedItemIdRef.current = filteredItems[selectedIndex]?.item.id ?? null;
      return;
    }

    if (itemsChanged) {
      const targetId = selectedItemIdRef.current;
      if (targetId && filteredItems.length > 0) {
        const nextIndex = filteredItems.findIndex((entry) => entry.item.id === targetId);
        if (nextIndex !== -1) {
          if (nextIndex !== selectedIndex) {
            prevIndexRef.current = nextIndex;
            syncSelectedIndex(nextIndex);
          }
          return;
        }
      }
      const clamped = filteredItems.length > 0 ? Math.min(selectedIndex, filteredItems.length - 1) : 0;
      if (clamped !== selectedIndex) {
        prevIndexRef.current = clamped;
        syncSelectedIndex(clamped);
      }
      selectedItemIdRef.current = filteredItems[clamped]?.item.id ?? null;
      return;
    }

    if (indexChanged || selectedItemIdRef.current === null) {
      selectedItemIdRef.current = filteredItems[selectedIndex]?.item.id ?? null;
    }
  }, [filteredItems, selectedIndex, query, syncSelectedIndex]);

  const executeItem = useCallback((item: CommandItem) => {
    recordRecent(item.id);
    close();
    item.execute();
  }, [recordRecent, close]);

  const handleHover = useCallback((_index: number, item: CommandItem) => {
    selectedItemIdRef.current = item.id;
  }, []);

  // Keyboard handler — uses React onKeyDown on the overlay div so events
  // are caught during DOM bubbling, avoiding ordering issues with other
  // window-level listeners (e.g. the global shortcut dispatcher in App).
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // A menu over the palette handled this Esc (layers.ts): one press, one layer.
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      // The search field is the dialog's only stop; rows are reached with the arrows.
      e.preventDefault();
      e.stopPropagation();
      dialogRef.current?.querySelector('input')?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSelection(1, filteredItems.length - 1);
      const nextIndex = useCommandPaletteStore.getState().selectedIndex;
      selectedItemIdRef.current = filteredItems[nextIndex]?.item.id ?? null;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSelection(-1, filteredItems.length - 1);
      const nextIndex = useCommandPaletteStore.getState().selectedIndex;
      selectedItemIdRef.current = filteredItems[nextIndex]?.item.id ?? null;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const selected = filteredItems[selectedIndex];
      if (selected) executeItem(selected.item);
    }
  }, [close, moveSelection, filteredItems, selectedIndex, executeItem]);

  const activeOptionId = filteredItems[selectedIndex] ? optionId(LISTBOX_ID, selectedIndex) : undefined;

  return (
    // eslint-disable-next-line no-restricted-syntax -- The command palette retains its top-aligned overlay and keyboard-driven listbox.
    <div className="fixed inset-0 z-modal" data-testid="command-palette-overlay" onKeyDown={handleKeyDown}>
      <div className="absolute inset-0 bg-ctp-crust/40" onClick={close} />
      <div className="relative flex justify-center pt-[12vh] px-4 pointer-events-none">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Command palette"
          className="pointer-events-auto w-[560px] max-w-full bg-ctp-mantle border border-surface-1 rounded-lg shadow-xl overflow-hidden"
        >
          <CommandPaletteInput listboxId={LISTBOX_ID} activeOptionId={activeOptionId} />
          <CommandPaletteList id={LISTBOX_ID} items={filteredItems} onExecute={executeItem} onHover={handleHover} />
          <div className="h-[30px] flex items-center gap-3 px-3 border-t border-surface-0 text-xs text-ctp-overlay1">
            <span className="flex gap-3" data-testid="command-palette-hints">
              {MODE_HINTS.map((hint) => (
                <span key={hint.prefix} className="flex items-center gap-1">
                  <span className="font-mono text-ctp-subtext1">{hint.prefix}</span>
                  {hint.label}
                </span>
              ))}
            </span>
            <span className="ml-auto flex gap-2.5">
              <span>↵ open</span>
              <span>↑↓ move</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
