import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Project } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { CommandPaletteItem } from './CommandPaletteItem';
import type { CommandIcon, CommandItem } from './command-registry';

function makeItem(overrides: Partial<CommandItem> = {}): CommandItem {
  return {
    id: 'cmd-1',
    label: 'Open Settings',
    category: 'Settings',
    execute: vi.fn(),
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-1',
    projectId: 'proj-1',
    name: 'bold-falcon',
    kind: 'durable',
    status: 'running',
    color: 'teal',
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'clubhouse',
    path: '/workspace/clubhouse',
    color: 'emerald',
    ...overrides,
  };
}

describe('CommandPaletteItem', () => {
  beforeEach(() => {
    useAgentStore.setState({ agentIcons: {} });
    useRemoteProjectStore.setState({ remoteAgentIcons: {} });
  });

  it('renders option role, id, aria-selected, and active vs inactive styling', () => {
    const item = makeItem();
    const { rerender } = render(
      <CommandPaletteItem
        id="palette-opt-0"
        item={item}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    const option = screen.getByRole('option');
    expect(option).toHaveAttribute('id', 'palette-opt-0');
    expect(option).toHaveAttribute('aria-selected', 'false');
    expect(option).toHaveClass('text-ctp-subtext1');
    expect(option).not.toHaveClass('bg-surface-0');

    rerender(
      <CommandPaletteItem
        id="palette-opt-0"
        item={item}
        matchIndices={[]}
        isSelected
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(option).toHaveClass('bg-surface-0', 'text-ctp-text');
  });

  it('invokes onSelect on click and onHover on mouse enter', () => {
    const onSelect = vi.fn();
    const onHover = vi.fn();
    render(
      <CommandPaletteItem
        id="opt-click"
        item={makeItem()}
        matchIndices={[]}
        isSelected={false}
        onSelect={onSelect}
        onHover={onHover}
      />,
    );

    const option = screen.getByRole('option');
    fireEvent.mouseEnter(option);
    fireEvent.click(option);
    expect(onHover).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('renders detail and keyboard shortcut when present and omits them when missing', () => {
    const { container, rerender } = render(
      <CommandPaletteItem
        id="opt-meta"
        item={makeItem({ label: 'Toggle Sidebar', detail: 'Layout', shortcut: '⌘B' })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    expect(screen.getByText('Layout')).toHaveClass('truncate');
    const kbd = container.querySelector('kbd');
    expect(kbd).not.toBeNull();
    expect(kbd).toHaveTextContent('⌘B');

    rerender(
      <CommandPaletteItem
        id="opt-meta"
        item={makeItem({ label: 'Plain Command' })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    expect(screen.queryByText('Layout')).toBeNull();
    expect(container.querySelector('kbd')).toBeNull();
  });

  it('highlights contiguous, non-contiguous, full, and empty matchIndices without breaking label text', () => {
    const { container, rerender } = render(
      <CommandPaletteItem
        id="opt-hl"
        item={makeItem({ label: 'Settings' })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    expect(container.querySelectorAll('.font-semibold')).toHaveLength(0);
    expect(screen.getByRole('option')).toHaveTextContent('Settings');

    // Contiguous prefix [0, 1, 2] -> single highlighted span "Set"
    rerender(
      <CommandPaletteItem
        id="opt-hl"
        item={makeItem({ label: 'Settings' })}
        matchIndices={[0, 1, 2]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    const prefixMarks = Array.from(container.querySelectorAll('.font-semibold')).map((el) => el.textContent);
    expect(prefixMarks).toEqual(['Set']);
    expect(screen.getByRole('option')).toHaveTextContent('Settings');

    // Non-contiguous [1, 4, 5] -> "e" and "in"
    rerender(
      <CommandPaletteItem
        id="opt-hl"
        item={makeItem({ label: 'Settings' })}
        matchIndices={[1, 4, 5]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    const splitMarks = Array.from(container.querySelectorAll('.font-semibold')).map((el) => el.textContent);
    expect(splitMarks).toEqual(['e', 'in']);
    expect(screen.getByRole('option')).toHaveTextContent('Settings');

    // Out-of-bounds indices are ignored safely
    rerender(
      <CommandPaletteItem
        id="opt-hl"
        item={makeItem({ label: 'Go' })}
        matchIndices={[-1, 0, 1, 99]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(Array.from(container.querySelectorAll('.font-semibold')).map((el) => el.textContent)).toEqual(['Go']);
  });

  it('renders StatusDot and AgentAvatar when both agent and dot are present, and falls back to icon if dot is missing', () => {
    const agent = makeAgent({ name: 'swift-otter', emoji: '🦊' });
    const { container, rerender } = render(
      <CommandPaletteItem
        id="opt-agent"
        item={makeItem({ label: 'swift-otter', agent, dot: 'working' })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    const dot = screen.getByRole('img', { name: 'Working' });
    expect(dot).toHaveAttribute('data-dot', 'working');
    expect(screen.getByText('🦊')).toBeInTheDocument();

    // Without dot, Lead falls back to default command SVG icon
    rerender(
      <CommandPaletteItem
        id="opt-agent"
        item={makeItem({ label: 'swift-otter', agent })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(screen.queryByRole('img', { name: 'Working' })).toBeNull();
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('renders ProjectSquare for project items (initial, emoji, and icon image)', () => {
    const { container, rerender } = render(
      <CommandPaletteItem
        id="opt-proj"
        item={makeItem({ label: 'Clubhouse', project: makeProject({ displayName: 'Clubhouse' }) })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(screen.getByText('C')).toBeInTheDocument();

    rerender(
      <CommandPaletteItem
        id="opt-proj"
        item={makeItem({ label: 'Rocket', project: makeProject({ emoji: '🚀' }) })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(screen.getByText('🚀')).toBeInTheDocument();

    rerender(
      <CommandPaletteItem
        id="opt-proj"
        item={makeItem({
          label: 'Custom Icon',
          project: makeProject({ icon: 'logo.png' }),
          projectIconUrl: 'data:image/png;base64,AAA',
        })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', 'data:image/png;base64,AAA');
  });

  it.each<CommandIcon | undefined>([undefined, 'command', 'settings', 'help', 'canvas', 'host'])(
    'renders the decorative SVG glyph for icon=%s',
    (icon) => {
      const { container } = render(
        <CommandPaletteItem
          id={`opt-icon-${icon ?? 'default'}`}
          item={makeItem({ icon })}
          matchIndices={[]}
          isSelected={false}
          onSelect={vi.fn()}
          onHover={vi.fn()}
        />,
      );
      const svg = container.querySelector('svg[aria-hidden="true"]');
      expect(svg).not.toBeNull();
      expect(svg?.children.length).toBeGreaterThan(0);
    },
  );

  it('auto-scrolls into view on selection only when scrollOnSelect is enabled', () => {
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});

    const { rerender } = render(
      <CommandPaletteItem
        id="opt-scroll"
        item={makeItem()}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(scrollSpy).not.toHaveBeenCalled();

    // Selecting with scrollOnSelect=false (mouse hover) does not scroll
    rerender(
      <CommandPaletteItem
        id="opt-scroll"
        item={makeItem()}
        matchIndices={[]}
        isSelected
        scrollOnSelect={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(scrollSpy).not.toHaveBeenCalled();

    // Selecting with scrollOnSelect=true (default, keyboard nav) scrolls with block: 'nearest'
    rerender(
      <CommandPaletteItem
        id="opt-scroll"
        item={makeItem()}
        matchIndices={[]}
        isSelected
        scrollOnSelect
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('applies truncation constraints to long labels and details', () => {
    const longLabel = 'Very long command label '.repeat(10).trim();
    const longDetail = 'Very long secondary detail '.repeat(10).trim();
    render(
      <CommandPaletteItem
        id="opt-long"
        item={makeItem({ label: longLabel, detail: longDetail })}
        matchIndices={[]}
        isSelected={false}
        onSelect={vi.fn()}
        onHover={vi.fn()}
      />,
    );

    const labelSpan = screen.getByText(longLabel).closest('.truncate');
    expect(labelSpan).toHaveClass('truncate', 'max-w-[60%]');
    expect(screen.getByText(longDetail)).toHaveClass('truncate');
  });
});
