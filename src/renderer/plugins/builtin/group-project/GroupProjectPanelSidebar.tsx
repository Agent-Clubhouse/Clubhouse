import React, { useState, useCallback, useEffect, useRef } from 'react';
import { ResizeDivider } from '../../../components/ResizeDivider';
import { Tooltip } from '../../../components/Tooltip';
import { useRailHover } from '../../../hooks/useRailHover';
import { useWheelContainment } from '../../../hooks/useWheelContainment';

/* ---------- Constants ---------- */

export const PANEL_RAIL_WIDTH = 28;

export const TOPICS_DEFAULT_WIDTH = 144;
export const TOPICS_MIN_WIDTH = 80;
export const TOPICS_MAX_WIDTH = 280;

export const MESSAGES_DEFAULT_WIDTH = 192;
export const MESSAGES_MIN_WIDTH = 100;
export const MESSAGES_MAX_WIDTH = 400;

const PANEL_STORAGE_KEY = 'clubhouse_group_project_panel_layout';

/* ---------- Layout State ---------- */

interface GroupProjectPanelLayoutState {
  topicsWidth: number;
  topicsCollapsed: boolean;
  messagesWidth: number;
  messagesCollapsed: boolean;
}

const DEFAULT_LAYOUT: GroupProjectPanelLayoutState = {
  topicsWidth: TOPICS_DEFAULT_WIDTH,
  topicsCollapsed: false,
  messagesWidth: MESSAGES_DEFAULT_WIDTH,
  messagesCollapsed: false,
};

export function loadPanelLayout(): GroupProjectPanelLayoutState {
  try {
    const raw = localStorage.getItem(PANEL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GroupProjectPanelLayoutState>;
      return {
        topicsWidth: parsed.topicsWidth ?? TOPICS_DEFAULT_WIDTH,
        topicsCollapsed: parsed.topicsCollapsed ?? false,
        messagesWidth: parsed.messagesWidth ?? MESSAGES_DEFAULT_WIDTH,
        messagesCollapsed: parsed.messagesCollapsed ?? false,
      };
    }
  } catch { /* telemetry-exempt: unreadable saved layout falls back to the default layout. */ }
  return { ...DEFAULT_LAYOUT };
}

export function savePanelLayout(layout: GroupProjectPanelLayoutState): void {
  try {
    localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(layout));
  } catch { /* telemetry-exempt: best-effort layout save to localStorage. */ }
}

/* ---------- Adapting to the space ---------- */

/** Narrower than this, the board shows one pane at a time: topics, messages, then the message. */
export const BOARD_LIST_DETAIL_BELOW = 560;
/** Narrower than this, the messages take the preview's space until one is open. */
export const BOARD_MEDIUM_BELOW = 860;
/** What the open message keeps, however wide the columns were dragged. */
export const BOARD_DETAIL_MIN = 260;

export interface BoardColumns {
  mode: 'narrow' | 'medium' | 'wide';
  topics: number;
  messages: number;
}

/** Column widths for `available` pixels (0: not measured, so the saved widths as they are). A width the person set is kept while it fits. */
export function boardColumns(available: number, layout: Pick<GroupProjectPanelLayoutState, 'topicsWidth' | 'topicsCollapsed' | 'messagesWidth' | 'messagesCollapsed'>): BoardColumns {
  const { topicsWidth, messagesWidth } = layout;
  if (available <= 0) return { mode: 'wide', topics: topicsWidth, messages: messagesWidth };
  if (available < BOARD_LIST_DETAIL_BELOW) return { mode: 'narrow', topics: available, messages: available };
  const mode = available < BOARD_MEDIUM_BELOW ? 'medium' : 'wide';
  const fit = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(n, max)));
  // Untouched columns grow with the board, so senders and previews aren't cut short beside empty space.
  const wantTopics = topicsWidth === TOPICS_DEFAULT_WIDTH ? fit(available * 0.18, TOPICS_DEFAULT_WIDTH, 200) : topicsWidth;
  const topics = fit(wantTopics, TOPICS_MIN_WIDTH, available * 0.3);
  const wantMessages = messagesWidth === MESSAGES_DEFAULT_WIDTH ? fit(available * 0.32, MESSAGES_DEFAULT_WIDTH, 360) : messagesWidth;
  const left = available - (layout.topicsCollapsed ? PANEL_RAIL_WIDTH : topics) - BOARD_DETAIL_MIN;
  return { mode, topics, messages: fit(wantMessages, MESSAGES_MIN_WIDTH, Math.max(MESSAGES_MIN_WIDTH, left)) };
}

/* ---------- Hook ---------- */

export function useGroupProjectPanelLayout() {
  const [layout, setLayout] = useState<GroupProjectPanelLayoutState>(loadPanelLayout);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => savePanelLayout(layout), 300);
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [layout]);

  /** `from`: the width on screen, when it isn't the saved one. */
  const resizeTopics = useCallback((delta: number, from?: number) => {
    setLayout((l) => ({
      ...l,
      topicsWidth: Math.min(TOPICS_MAX_WIDTH, Math.max(TOPICS_MIN_WIDTH, (from ?? l.topicsWidth) + delta)),
    }));
  }, []);

  const toggleTopicsCollapse = useCallback(() => {
    setLayout((l) => ({ ...l, topicsCollapsed: !l.topicsCollapsed }));
  }, []);

  const resizeMessages = useCallback((delta: number, from?: number) => {
    setLayout((l) => ({
      ...l,
      messagesWidth: Math.min(MESSAGES_MAX_WIDTH, Math.max(MESSAGES_MIN_WIDTH, (from ?? l.messagesWidth) + delta)),
    }));
  }, []);

  const toggleMessagesCollapse = useCallback(() => {
    setLayout((l) => ({ ...l, messagesCollapsed: !l.messagesCollapsed }));
  }, []);

  return {
    ...layout,
    resizeTopics,
    toggleTopicsCollapse,
    resizeMessages,
    toggleMessagesCollapse,
  };
}

/* ---------- Component ---------- */

interface GroupProjectPanelSidebarProps {
  width: number;
  /** Takes the rest of the row instead of `width`, with nothing beside it to resize against. */
  fill?: boolean;
  collapsed: boolean;
  onResize: (delta: number) => void;
  onToggleCollapse: () => void;
  children: React.ReactNode;
}

/**
 * A controlled resizable+collapsible sidebar panel for the group project expanded view.
 * When collapsed, shows a narrow rail that reveals a floating overlay on hover.
 */
export function GroupProjectPanelSidebar({
  width,
  fill = false,
  collapsed,
  onResize,
  onToggleCollapse,
  children,
}: GroupProjectPanelSidebarProps) {
  const { hovered, onEnter, onLeave } = useRailHover();
  // #1545: plain wheel scrolling stays in the panel instead of panning the canvas underneath.
  // Ctrl/Cmd+wheel, the canvas zoom, still bubbles so zoom keeps working while hovering the panel.
  const handleWheelContainment = useWheelContainment();

  if (fill) {
    return (
      <div className="flex-1 min-w-0 overflow-y-auto" onWheel={handleWheelContainment} data-testid="group-project-panel-sidebar">
        {children}
      </div>
    );
  }

  if (collapsed) {
    return (
      <div
        className="relative flex-shrink-0"
        style={{ width: PANEL_RAIL_WIDTH }}
        data-testid="group-project-panel-rail"
      >
        {/* Collapsed rail strip */}
        {/* No tooltip while the slide-out shows: it would sit on top of the panel. */}
        <Tooltip content="Expand panel" side="right" disabled={hovered}>
          <button
            type="button"
            className="h-full w-full border-r border-surface-0 bg-ctp-mantle flex items-center justify-center text-ctp-overlay1 hover:bg-surface-0 hover:text-ctp-text focus-ring"
            onMouseEnter={onEnter}
            onMouseLeave={onLeave}
            onClick={onToggleCollapse}
            aria-label="Expand panel"
            data-testid="panel-rail-toggle"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-testid="panel-rail-icon">
              <path d="M9 6l6 6-6 6" />
            </svg>
          </button>
        </Tooltip>

        {/* Hover overlay — floats over the content area */}
        {hovered && (
          <div
            className="absolute top-0 left-0 z-10 h-full shadow-xl border-r border-surface-0 bg-ctp-mantle overflow-y-auto"
            style={{ width }}
            onMouseEnter={onEnter}
            onMouseLeave={onLeave}
            onWheel={handleWheelContainment}
            data-testid="panel-rail-overlay"
          >
            {children}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div
        className="flex-shrink-0 overflow-y-auto"
        style={{ width }}
        onWheel={handleWheelContainment}
        data-testid="group-project-panel-sidebar"
      >
        {children}
      </div>
      <ResizeDivider
        onResize={onResize}
        onToggleCollapse={onToggleCollapse}
        collapsed={false}
      />
    </>
  );
}
