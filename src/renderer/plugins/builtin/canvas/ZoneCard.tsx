/**
 * ZoneCard — the small control card rendered at the top-left of a zone.
 * Shows zone name, theme color dot (opens picker), and delete button.
 */

import React, { createContext, useContext, useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import type { ZoneCanvasView } from './canvas-types';
import { ZONE_CARD_HEIGHT, ZONE_CARD_WIDTH } from './canvas-types';
import { InlineRename } from './InlineRename';
import { getAllThemeIds, getTheme } from '../../../themes';
import { useZoneTheme } from './ZoneThemeProvider';
import { useThemeAppearanceSide } from '../../../themes/use-theme-appearance';
import { canvasPairSelection, originalThemePair, THEME_PAIRS, themePairStandIn, themeSidePalette } from '../../../../shared/theme-pairs';
import { resolveThemeReplacement } from '../../../../shared/theme-replacements';
import { CANVAS_Z } from './canvas-chrome';
import { WireIcon } from './canvas-buttons';
import { Tooltip } from '../../../components/Tooltip';

/**
 * Changes whenever the canvas moves zone cards on screen without rendering them.
 * Only an open theme picker reads it, so closed cards stay memoized.
 */
export const ZoneCardGeometryContext = createContext<unknown>(null);

interface ZoneCardProps {
  zone: ZoneCanvasView;
  /** Offset to apply during drag. */
  dragOffset?: { dx: number; dy: number };
  onRename: (name: string) => void;
  onThemeChange: (themeId: string) => void;
  onDelete: () => void;
  onDragStart: (e: React.MouseEvent) => void;
  onStartWireDrag: () => void;
}

export const ZoneCard = React.memo(function ZoneCard({ zone, dragOffset, onRename, onThemeChange, onDelete, onDragStart, onStartWireDrag }: ZoneCardProps) {
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const currentTheme = useZoneTheme(zone.themeId);

  // Close theme picker on outside click
  useEffect(() => {
    if (!themePickerOpen) return;
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (!buttonRef.current || !buttonRef.current.contains(target)) &&
        (!pickerRef.current || !pickerRef.current.contains(target))
      ) {
        setThemePickerOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClick);
    return () => window.removeEventListener('mousedown', handleClick);
  }, [themePickerOpen]);

  const handleDeleteClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onDelete();
  }, [onDelete]);

  return (
    <div
      className="absolute flex items-center bg-ctp-mantle/90 border border-surface-0 rounded-lg select-none backdrop-blur-sm group/titlebar"
      style={{
        left: zone.position.x,
        top: zone.position.y,
        width: ZONE_CARD_WIDTH,
        height: ZONE_CARD_HEIGHT,
        zIndex: zone.zIndex + 1,
        transition: 'box-shadow 0.15s ease',
        ...(dragOffset && {
          transform: `translate(${dragOffset.dx}px, ${dragOffset.dy}px)`,
          willChange: 'transform',
          boxShadow: 'var(--shadow-elevation), 0 0 0 2px rgb(var(--ctp-accent))',
        }),
      }}
      data-testid={`zone-card-${zone.id}`}
    >
      {/* Zone icon — drag handle */}
      <div
        className="w-[50px] h-[50px] flex items-center justify-center flex-shrink-0 cursor-grab active:cursor-grabbing text-ctp-overlay0"
        onMouseDown={onDragStart}
        data-testid={`zone-drag-handle-${zone.id}`}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="4 2">
          <rect x="3" y="3" width="18" height="18" rx="2" />
        </svg>
      </div>

      {/* Zone name */}
      <div className="flex-1 min-w-0 mr-1">
        <InlineRename value={zone.displayName} onCommit={onRename} />
      </div>

      {/* Theme color dot */}
      <Tooltip content="Zone theme">
        <button
          ref={buttonRef}
          className="w-7 h-7 flex items-center justify-center rounded-md flex-shrink-0 hover:bg-surface-0"
          onClick={(e) => { e.stopPropagation(); setThemePickerOpen(!themePickerOpen); }}
          onMouseDown={(e) => e.stopPropagation()}
          aria-label="Zone theme"
          aria-expanded={themePickerOpen}
        >
          <span
            className="w-4 h-4 rounded-full border border-surface-2"
            style={{ backgroundColor: currentTheme?.colors.accent ?? 'rgb(var(--ctp-accent))' }}
            aria-hidden="true"
          />
        </button>
      </Tooltip>
      {themePickerOpen && createPortal(
        <ZoneThemePicker
          pickerRef={pickerRef}
          currentThemeId={zone.themeId}
          onSelect={(id) => { onThemeChange(id); setThemePickerOpen(false); }}
          anchorRef={buttonRef}
        />,
        document.body,
      )}

      {/* Wire handle */}
      <Tooltip content="Connect zone">
      <button
        className="w-7 h-7 flex items-center justify-center rounded-md text-ctp-overlay1 hover:bg-surface-0 hover:text-ctp-text flex-shrink-0"
        onClick={(e) => { e.stopPropagation(); onStartWireDrag(); }}
        onMouseDown={(e) => e.stopPropagation()}
        aria-label="Connect zone"
      >
        <WireIcon size={14} />
      </button>
      </Tooltip>

      {/* Delete button */}
      <Tooltip content="Delete zone">
      <button
        className="w-7 h-7 flex items-center justify-center rounded-md text-ctp-overlay1 hover:bg-surface-0 hover:text-ctp-error mr-1 flex-shrink-0"
        onClick={handleDeleteClick}
        onMouseDown={(e) => e.stopPropagation()}
        aria-label="Delete zone"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
      </Tooltip>
    </div>
  );
});

// ── Theme Picker Dropdown ──────────────────────────────────────────

interface ZoneThemePickerProps {
  currentThemeId: string;
  onSelect: (themeId: string) => void;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  pickerRef: React.RefObject<HTMLDivElement | null>;
}

function ZoneThemePicker({ currentThemeId, onSelect, anchorRef, pickerRef }: ZoneThemePickerProps) {
  const side = useThemeAppearanceSide();
  const themeIds = getAllThemeIds();
  const singles = side ? themeIds.filter((id) => !originalThemePair(id)) : themeIds;
  const choices = [...(side ? THEME_PAIRS.map((pair) => {
    const source = getTheme(pair[side].id);
    const borrowed = themePairStandIn(pair);
    const standIn = borrowed && getTheme(borrowed.id);
    return {
      key: `pair:${pair.id}`, id: canvasPairSelection(pair, side), theme: source && themeSidePalette(pair[side], source),
      name: pair.name,
      detail: borrowed && standIn ? `${borrowed.side === 'light' ? 'Light' : 'Dark'} stand-in: ${standIn.name}` : undefined,
      selected: originalThemePair(currentThemeId)?.pairId === pair.id,
    };
  }) : []), ...singles.map((id) => ({
    key: id, id, theme: getTheme(id), name: getTheme(id)?.name, detail: undefined as string | undefined, selected: id === resolveThemeReplacement(currentThemeId),
  }))];
  useContext(ZoneCardGeometryContext);
  // Position after every commit: during render the button is still at its old place.
  useLayoutEffect(() => {
    const picker = pickerRef.current;
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!picker || !rect) return;
    picker.style.top = `${rect.bottom + 8}px`;
    picker.style.left = `${rect.left + rect.width / 2}px`;
  });

  return (
    <div
      ref={pickerRef}
      className="fixed bg-ctp-mantle border border-surface-1 rounded-lg shadow-xl p-2 min-w-[200px]"
      style={{
        transform: 'translateX(-50%)',
        zIndex: CANVAS_Z.zonePopover,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      data-testid="zone-theme-picker"
    >
      <div className="grid grid-cols-2 gap-1.5 max-h-[300px] overflow-y-auto">
        {choices.map(({ key, id, theme, name, detail, selected }) => {
          if (!theme) return null;
          return (
            <button
              key={key}
              onClick={(e) => { e.stopPropagation(); onSelect(id); }}
              className={`flex min-w-0 flex-col rounded-md border-2 p-2 transition-all cursor-pointer ${
                selected
                  ? 'border-ctp-accent'
                  : 'border-transparent hover:border-surface-2'
              }`}
              style={{ backgroundColor: theme.colors.base }}
              aria-pressed={selected}
              title={detail}
              aria-label={detail ? `${name}. ${detail}` : undefined}
            >
              <div className="flex gap-1 mb-1">
                <div className="w-3 h-3 rounded-full" style={{ backgroundColor: theme.colors.mantle }} />
                <div className="w-3 h-3 rounded-full" style={{ backgroundColor: theme.colors.text }} />
                <div className="w-3 h-3 rounded-full" style={{ backgroundColor: theme.colors.accent }} />
              </div>
              <span className="text-xs font-medium text-left truncate w-full" style={{ color: theme.colors.text }}>
                {name}
              </span>
              {detail && (
                <span className="text-xs text-left wrap-anywhere" style={{ color: theme.colors.text }}>
                  {detail}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
