/** The sidebar's way to app views: Canvas, Group Projects and plugins, as a row or as a list. */
import React from 'react';
import { useCallback, useRef, useState } from 'react';
import type { PluginRegistryEntry } from '../../shared/plugin-types';
import { Tooltip } from '../components/Tooltip';
import { TruncatedLabel } from '../components/TruncatedLabel';
import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { sanitizeSvg } from '../utils/sanitize-svg';
import { APP_ROW_ICON_BUTTON_PX, appRowShowsLabels, useChromeStore } from './chromeStore';
import { CHROME_CORE_APP_ITEMS } from './coreAppItems';
import { useLegacyPluginTabs } from './pluginTabSurfaces';
import { useClickOutside } from './sidebar/useClickOutside';

const PLUGIN_FALLBACK_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  </svg>
);

export const railIcon = (entry: PluginRegistryEntry) => {
  const icon = entry.manifest.contributes!.railItem!.icon;
  return icon ? <span className="flex items-center" dangerouslySetInnerHTML={{ __html: sanitizeSvg(icon) }} /> : PLUGIN_FALLBACK_ICON;
};

export function PluginTabRows() {
  const projectId = useProjectStore(s => s.activeProjectId);
  const explorerTab = useUIStore(s => s.explorerTab);
  const tabs = useLegacyPluginTabs(projectId).filter(tab => tab.layout === 'full');
  return <nav aria-label="Plugin views" className="px-2 text-xs">{tabs.map(tab => {
    const route = tab.mode === 'app' ? `plugin:app:${tab.id}` : `plugin:${tab.id}`;
    return <button key={tab.id} type="button" data-testid={`chrome-plugin-row-${tab.id}`} aria-pressed={explorerTab === route}
      className="w-full flex items-center gap-2 p-2 rounded hover:bg-surface-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue"
      onClick={() => useUIStore.getState().setExplorerTab(route)}>
      {tab.icon && <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: sanitizeSvg(tab.icon) }} />}{tab.label}
    </button>;
  })}</nav>;
}

/**
 * The app row: Canvas and Group Projects (core entries, never in More), then
 * More app views, the plugins' rail items (#3544). Below
 * APP_ROW_LABELS_MIN_SIDEBAR (chromeStore.ts) only the selected entry shows its
 * label and the rest are icons. A button's aria-label is always its label; a
 * tooltip shows while its label is hidden, or when a shown label is cut off.
 */
export function AppRow({ overflow, explorerTab, onOpen }: {
  overflow: PluginRegistryEntry[];
  explorerTab: string;
  onOpen: (id: string) => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setMoreOpen(false), []);
  useClickOutside(moreRef, moreOpen, close);
  const labels = appRowShowsLabels(useChromeStore((s) => s.sidebarWidth));

  // Narrow, the selected entry's label is the one that shows; with none selected they share the row as icons.
  const selectionShown = !labels && CHROME_CORE_APP_ITEMS.some((entry) => explorerTab === `plugin:app:${entry.id}`);

  const menuItems = () => Array.from(moreRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
  const focusItem = (index: number) => {
    const items = menuItems();
    items[(index + items.length) % items.length]?.focus();
  };
  const onMoreKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && moreOpen) {
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = menuItems();
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (!moreOpen) {
        setMoreOpen(true);
        // The menu mounts on the next render; its first item takes focus then.
        requestAnimationFrame(() => focusItem(event.key === 'ArrowDown' ? 0 : -1));
      } else if (at === -1) {
        focusItem(event.key === 'ArrowDown' ? 0 : -1);
      } else {
        focusItem(at + (event.key === 'ArrowDown' ? 1 : -1));
      }
    }
  };

  return (
    <nav aria-label="App views" className="flex-shrink-0 px-2 pb-2 flex items-center gap-1.5">
      {CHROME_CORE_APP_ITEMS.map((entry) => {
        const active = explorerTab === `plugin:app:${entry.id}`;
        const showLabel = labels || active;
        // With the label shown, its own tooltip opens only if it is cut off. With it hidden,
        // the tooltip always names the entry.
        return (
          <Tooltip key={entry.id} content={entry.label} disabled={showLabel}>
          <button
            type="button"
            data-testid={`app-row-${entry.id}`}
            data-active={active}
            aria-label={entry.label}
            aria-current={active ? 'page' : undefined}
            onClick={() => onOpen(entry.id)}
            style={showLabel || !selectionShown ? undefined : { width: APP_ROW_ICON_BUTTON_PX }}
            className={`min-w-0 h-[30px] rounded-md border flex items-center text-[13px] font-medium cursor-pointer [&_svg]:w-[15px] [&_svg]:h-[15px] [&_svg]:flex-shrink-0 ${
              showLabel ? 'flex-auto px-2 gap-1.5' : selectionShown ? 'flex-none justify-center' : 'flex-1 justify-center'
            } ${
              active ? 'border-surface-2 bg-surface-0 text-ctp-text' : 'border-surface-0 text-ctp-subtext1 hover:bg-surface-0/60 hover:text-ctp-text'
            }`}
          >
            {entry.icon}
            {showLabel && <TruncatedLabel text={entry.label} />}
          </button>
          </Tooltip>
        );
      })}
      {overflow.length > 0 && (
        <div ref={moreRef} className="relative" onKeyDown={onMoreKeyDown}>
          <Tooltip content="More app views" disabled={moreOpen}>
            <button
              ref={moreButtonRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-label="More app views"
              onClick={() => setMoreOpen((o) => !o)}
              className="h-[30px] w-[30px] rounded-md border border-surface-0 flex items-center justify-center text-ctp-subtext0 hover:bg-surface-0/60 hover:text-ctp-text cursor-pointer"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
            </button>
          </Tooltip>
          {moreOpen && (
            <div role="menu" className="absolute right-0 top-9 z-dropdown min-w-[180px] py-1 rounded-lg border border-surface-1 bg-ctp-mantle shadow-xl">
              {overflow.map((entry) => (
                <button
                  key={entry.manifest.id}
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreOpen(false); onOpen(entry.manifest.id); }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-xs text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text cursor-pointer [&_svg]:w-[14px] [&_svg]:h-[14px]"
                >
                  {railIcon(entry)}
                  {entry.manifest.contributes!.railItem!.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </nav>
  );
}
