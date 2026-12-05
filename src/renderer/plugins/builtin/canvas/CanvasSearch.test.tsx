import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, beforeEach } from 'vitest';
import { CanvasSearch } from './CanvasSearch';
import type { CanvasView, AgentCanvasView, AnchorCanvasView, PluginCanvasView } from './canvas-types';

const LABELS: Record<string, string> = { darwin: 'Search views (⌘F)', win32: 'Search views (Ctrl+F)', linux: 'Search views (Ctrl+F)' };

describe('CanvasSearch shortcut label', () => {
  for (const platform of Object.keys(LABELS)) {
    describe(platform, () => {
      beforeEach(() => {
        (window as unknown as { clubhouse: Record<string, unknown> }).clubhouse = {
          ...((window as unknown as { clubhouse?: Record<string, unknown> }).clubhouse ?? {}),
          platform,
        };
      });
      it('uses the platform modifier', () => {
        render(<CanvasSearch views={[]} onSelectView={() => {}} />);
        expect(screen.getByTestId('canvas-search-toggle').getAttribute('aria-label')).toBe(LABELS[platform]);
      });
    });
  }
});

// ── Fixtures ────────────────────────────────────────────────────────────

const baseView = {
  position: { x: 0, y: 0 },
  size: { width: 480, height: 480 },
  zIndex: 0,
};

const agentView: AgentCanvasView = {
  ...baseView,
  id: 'cv_1',
  type: 'agent',
  title: 'Agent',
  displayName: 'My Agent',
  metadata: {
    agentName: 'curious-tapir',
    projectName: 'Clubhouse',
    orchestrator: 'claude-code',
    model: 'claude-sonnet-4-5-20250514',
    unusedField: null,
  },
  agentId: 'agent_123',
};

const browserPluginView: PluginCanvasView = {
  ...baseView,
  id: 'cv_2',
  type: 'plugin',
  title: 'Browser',
  displayName: 'Docs Browser',
  metadata: { url: 'https://docs.example.com' },
  pluginWidgetType: 'plugin:browser:webview',
  pluginId: 'browser',
};

const terminalPluginView: PluginCanvasView = {
  ...baseView,
  id: 'cv_3',
  type: 'plugin',
  title: 'Terminal',
  displayName: 'My Terminal',
  metadata: {},
  pluginWidgetType: 'plugin:terminal:shell',
  pluginId: 'terminal',
};

const anchorView: AnchorCanvasView = {
  ...baseView,
  id: 'cv_4',
  type: 'anchor',
  title: 'Anchor',
  displayName: 'Section Header',
  metadata: {},
  label: 'milestone-anchor',
};

const allViews: CanvasView[] = [agentView, browserPluginView, terminalPluginView, anchorView];

function openAndFilter(query: string, views: CanvasView[] = allViews): string[] {
  render(<CanvasSearch views={views} onSelectView={() => {}} />);
  fireEvent.click(screen.getByTestId('canvas-search-toggle'));
  if (query !== '') {
    fireEvent.change(screen.getByTestId('canvas-search-input'), { target: { value: query } });
  }
  const results = screen.getByTestId('canvas-search-results');
  return Array.from(results.querySelectorAll<HTMLElement>('[data-testid^="canvas-search-result-"]'))
    .map((el) => el.dataset.testid!.replace('canvas-search-result-', ''));
}

describe('CanvasSearch filtering', () => {
  it('shows all views when query is empty or whitespace-only', () => {
    expect(openAndFilter('')).toEqual(['cv_1', 'cv_2', 'cv_3', 'cv_4']);
  });

  it('treats whitespace-only query as empty', () => {
    expect(openAndFilter('   ')).toEqual(['cv_1', 'cv_2', 'cv_3', 'cv_4']);
  });

  it('filters by view type keyword and friendly type label', () => {
    expect(openAndFilter('agent')).toEqual(['cv_1']);
  });

  it('filters by displayName', () => {
    expect(openAndFilter('docs browser')).toEqual(['cv_2']);
  });

  it('filters by agent displayName', () => {
    expect(openAndFilter('my agent')).toEqual(['cv_1']);
  });

  it('filters by metadata agentName', () => {
    expect(openAndFilter('curious-tapir')).toEqual(['cv_1']);
  });

  it('filters agent by metadata projectName', () => {
    expect(openAndFilter('clubhouse')).toEqual(['cv_1']);
  });

  it('filters agent by metadata orchestrator', () => {
    expect(openAndFilter('claude-code')).toEqual(['cv_1']);
  });

  it('filters agent by full and partial metadata model name', () => {
    expect(openAndFilter('claude-sonnet-4-5-20250514')).toEqual(['cv_1']);
  });

  it('filters agent by partial model token', () => {
    expect(openAndFilter('sonnet')).toEqual(['cv_1']);
  });

  it('filters agent by agentId', () => {
    expect(openAndFilter('agent_123')).toEqual(['cv_1']);
  });

  it('filters plugin views by full pluginWidgetType', () => {
    expect(openAndFilter('plugin:terminal:shell')).toEqual(['cv_3']);
  });

  it('filters plugin views by widget type keyword', () => {
    expect(openAndFilter('terminal')).toEqual(['cv_3']);
  });

  it('filters browser plugin views by metadata URL', () => {
    expect(openAndFilter('docs.example.com')).toEqual(['cv_2']);
  });

  it('matches partial URL domain in metadata', () => {
    expect(openAndFilter('example.com')).toEqual(['cv_2']);
  });

  it('filters anchor views by anchor label', () => {
    expect(openAndFilter('milestone-anchor')).toEqual(['cv_4']);
  });

  it('matches case-insensitively', () => {
    expect(openAndFilter('BROWSER')).toEqual(['cv_2']);
  });

  it('matches partial strings', () => {
    expect(openAndFilter('brow')).toEqual(['cv_2']);
  });

  it('combines multiple space-separated terms with AND semantics', () => {
    expect(openAndFilter('clubhouse curious')).toEqual(['cv_1']);
  });

  it('requires every search term to match the same view', () => {
    expect(openAndFilter('clubhouse browser')).toEqual([]);
    expect(screen.getByText('No matching cards')).toBeInTheDocument();
  });

  it('shows empty state when nothing matches', () => {
    expect(openAndFilter('nonexistent')).toEqual([]);
    expect(screen.getByText('No matching cards')).toBeInTheDocument();
  });

  it('skips null metadata values instead of indexing them as "null"', () => {
    expect(openAndFilter('null')).toEqual([]);
    expect(screen.getByText('No matching cards')).toBeInTheDocument();
  });
});
