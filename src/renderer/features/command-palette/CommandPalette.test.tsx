import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act, createEvent, waitFor } from '@testing-library/react';
import { Modal } from '../../components/Modal';
import { CommandPalette } from './CommandPalette';
import { useCommandPaletteStore } from '../../stores/commandPaletteStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';

// Ensure platform is available
if (!(window as any).clubhouse) (window as any).clubhouse = {};
(window as any).clubhouse.platform = 'darwin';

describe('CommandPalette', () => {
  beforeEach(() => {
    useCommandPaletteStore.setState({
      isOpen: false,
      query: '',
      mode: 'all',
      selectedIndex: 0,
      recentCommands: [],
    });
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'my-project', path: '/home/user/my-project' },
        { id: 'p2', name: 'another-proj', path: '/home/user/another-proj', displayName: 'Another Project' },
      ],
      activeProjectId: 'p1',
    });
    useAgentStore.setState({
      agents: {
        'agent-1': {
          name: 'curious-tapir',
          projectId: 'p1',
          status: 'running',
          kind: 'durable',
        } as any,
      },
    });
  });

  it('renders nothing when closed', () => {
    render(<CommandPalette />);
    expect(screen.queryByTestId('command-palette-overlay')).toBeNull();
  });

  it('builds no list and reads no canvases until it opens, and stops when it closes', async () => {
    const storageRead = vi.fn().mockResolvedValue(null);
    window.clubhouse.plugin.storageRead = storageRead;
    // The list reads every agent, so each build counts here.
    let builds = 0;
    const agents = { get 'agent-1'() { builds++; return { name: 'curious-tapir', projectId: 'p1', status: 'running', kind: 'durable' } as any; } };
    useAgentStore.setState({ agents });

    render(<CommandPalette />);
    act(() => { useProjectStore.setState((s) => ({ projects: [...s.projects] })); });
    expect(builds).toBe(0);
    expect(storageRead).not.toHaveBeenCalled();

    await act(async () => { useCommandPaletteStore.getState().open(); });
    expect(screen.getByText('curious-tapir')).toBeInTheDocument();
    expect(storageRead).toHaveBeenCalledWith(expect.objectContaining({ projectPath: '/home/user/another-proj', key: 'canvas-instances' }));

    await act(async () => { useCommandPaletteStore.getState().close(); });
    builds = 0;
    act(() => { useProjectStore.setState((s) => ({ projects: [...s.projects] })); });
    expect(builds).toBe(0);
  });

  it('renders overlay when open', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    expect(screen.getByTestId('command-palette-overlay')).toBeInTheDocument();
  });

  it('shows projects and agents in results when open', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    expect(screen.getAllByText('my-project').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Another Project')).toBeInTheDocument();
    expect(screen.getByText('curious-tapir')).toBeInTheDocument();
  });

  it('filters results based on query', () => {
    useCommandPaletteStore.setState({ isOpen: true, query: 'tapir', mode: 'all' });
    render(<CommandPalette />);
    // Agent name is highlighted so text is split across spans - check the option exists
    const options = screen.getAllByRole('option');
    const agentOption = options.find((el) => el.textContent?.includes('curious-tapir'));
    expect(agentOption).toBeDefined();
  });

  it('shows no results message for unmatched query', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const status = screen.getByRole('status');
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'xyznonexistent'.repeat(10) } });
    expect(status).toHaveTextContent(/No results for/);
    expect(status).toHaveClass('wrap-anywhere');
    expect(input).not.toHaveAttribute('aria-activedescendant');
    fireEvent.change(input, { target: { value: '' } });
    expect(status).toBeEmptyDOMElement();
  });

  it('leaves candidate selection, confirmation and cancellation to the IME', () => {
    useCommandPaletteStore.setState({ isOpen: true, query: '@', mode: 'agents' });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox');
    for (const key of ['ArrowDown', 'ArrowUp', 'Escape', 'Enter']) {
      expect(fireEvent.keyDown(input, { key, isComposing: true })).toBe(true);
    }
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(input).toHaveFocus();
    expect(useCommandPaletteStore.getState().recentCommands).toEqual([]);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
  });

  it('closes on backdrop click', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const backdrop = screen.getByTestId('command-palette-overlay').firstChild as HTMLElement;
    fireEvent.click(backdrop);
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
  });

  it('closes on Escape key via overlay onKeyDown', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const overlay = screen.getByTestId('command-palette-overlay');
    fireEvent.keyDown(overlay, { key: 'Escape' });
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
  });

  it('closes on Escape when fired from input (bubbles to overlay)', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(useCommandPaletteStore.getState().isOpen).toBe(false);
  });

  it('navigates selection with arrow keys', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const overlay = screen.getByTestId('command-palette-overlay');
    expect(useCommandPaletteStore.getState().selectedIndex).toBe(0);
    fireEvent.keyDown(overlay, { key: 'ArrowDown' });
    expect(useCommandPaletteStore.getState().selectedIndex).toBe(1);
    fireEvent.keyDown(overlay, { key: 'ArrowUp' });
    expect(useCommandPaletteStore.getState().selectedIndex).toBe(0);
  });

  it('is a modal dialog with the search field as a combobox over the results', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const dialog = screen.getByRole('dialog', { name: 'Command palette' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const input = screen.getByRole('combobox');
    expect(input).toHaveFocus();
    const active = input.getAttribute('aria-activedescendant');
    expect(active && document.getElementById(active)).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps Tab inside the dialog', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input).toHaveFocus();
  });

  it('keeps Tab in the palette when it is open over a Modal', () => {
    render(
      <>
        <Modal open onClose={() => {}} title="Under"><button type="button">Inside modal</button></Modal>
        <CommandPalette />
      </>,
    );
    act(() => useCommandPaletteStore.setState({ isOpen: true }));
    const input = screen.getByRole('combobox');
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(screen.getByText('Inside modal')).not.toHaveFocus();
  });

  describe('returns focus on close', () => {
    function openFromComposer(strict = false) {
      const view = render(
        <>
          <textarea aria-label="Composer" />
          <input aria-label="Elsewhere" />
          <CommandPalette />
        </>,
        { reactStrictMode: strict },
      );
      const composer = screen.getByRole('textbox', { name: 'Composer' });
      composer.focus();
      act(() => useCommandPaletteStore.getState().open());
      expect(screen.getByRole('combobox')).toHaveFocus();
      return { ...view, composer };
    }

    it('on Esc', () => {
      const { composer } = openFromComposer();
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
      expect(composer).toHaveFocus();
    });

    it('on a backdrop click', () => {
      const { composer } = openFromComposer();
      fireEvent.click(screen.getByTestId('command-palette-overlay').firstChild as HTMLElement);
      expect(composer).toHaveFocus();
    });

    it('on close from the store, each time it is reopened', () => {
      const { composer } = openFromComposer();
      act(() => useCommandPaletteStore.getState().close());
      expect(composer).toHaveFocus();
      const elsewhere = screen.getByRole('textbox', { name: 'Elsewhere' });
      elsewhere.focus();
      act(() => useCommandPaletteStore.getState().open());
      act(() => useCommandPaletteStore.getState().close());
      expect(elsewhere).toHaveFocus();
    });

    it('but not over focus that a command moved elsewhere', () => {
      openFromComposer();
      const elsewhere = screen.getByRole('textbox', { name: 'Elsewhere' });
      // The order executeItem uses: close, then run the command.
      act(() => {
        useCommandPaletteStore.getState().close();
        elsewhere.focus();
      });
      expect(elsewhere).toHaveFocus();
    });

    it('unless that element has been removed', () => {
      const { composer, container } = openFromComposer();
      composer.remove();
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.body).toHaveFocus();
      // Put it back so React can unmount the tree it rendered.
      container.prepend(composer);
    });

    it('under StrictMode', () => {
      const { composer } = openFromComposer(true);
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
      expect(composer).toHaveFocus();
    });

    it('under StrictMode when the app mounts with the palette already open', () => {
      const opener = document.body.appendChild(document.createElement('button'));
      opener.focus();
      useCommandPaletteStore.setState({ isOpen: true });
      render(<StrictMode><CommandPalette /></StrictMode>);
      expect(screen.getByRole('combobox')).toHaveFocus();
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
      expect(opener).toHaveFocus();
      opener.remove();
    });
  });

  it('leaves an Esc that a menu above already handled', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox');
    const event = createEvent.keyDown(input, { key: 'Escape' });
    event.preventDefault();
    fireEvent(input, event);
    expect(useCommandPaletteStore.getState().isOpen).toBe(true);
  });

  it('groups in sentence case, with prefix hints in the footer', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);
    const groups = screen.getAllByTestId('command-palette-group').map((g) => g.textContent);
    expect(groups).toContain('Agents');
    expect(groups).not.toContain('Spaces');
    for (const g of screen.getAllByTestId('command-palette-group')) expect(g.className).not.toMatch(/uppercase/);
    expect(screen.getByTestId('command-palette-hints').textContent).toContain('#canvases');
  });

  it('adds matching help topics as a small group', async () => {
    useCommandPaletteStore.setState({ isOpen: true, query: 'keyboard', mode: 'all' });
    render(<CommandPalette />);
    await waitFor(() => expect(screen.getAllByTestId('command-palette-group').map((g) => g.textContent)).toContain('Help'));
  });

  it('finds no Clubhouse Mode or persona article (#2901)', async () => {
    const titles = () => screen.queryAllByRole('option').map((o) => o.textContent ?? '');
    // Wait for Help's text first: before it loads, finding no article proves nothing.
    useCommandPaletteStore.setState({ isOpen: true, query: 'keyboard', mode: 'all' });
    render(<CommandPalette />);
    await waitFor(() => expect(screen.getAllByTestId('command-palette-group').map((g) => g.textContent)).toContain('Help'));
    act(() => { useCommandPaletteStore.setState({ query: 'clubhouse mode' }); });
    expect(titles().some((t) => t.includes('Clubhouse Mode'))).toBe(false);
    act(() => { useCommandPaletteStore.setState({ query: 'researcher' }); });
    expect(titles().some((t) => t.includes('Agent Personas'))).toBe(false);
  });

  it('shows the mode as a label when a prefix is typed', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    useCommandPaletteStore.getState().setQuery('#');
    render(<CommandPalette />);
    expect(screen.getByTestId('command-palette-mode').textContent).toBe('Canvases');
  });

  it('sets mode to agents with @ prefix', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    useCommandPaletteStore.getState().setQuery('@tap');
    expect(useCommandPaletteStore.getState().mode).toBe('agents');
  });

  it('sets mode to canvases with # prefix', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    useCommandPaletteStore.getState().setQuery('#hub');
    expect(useCommandPaletteStore.getState().mode).toBe('canvases');
  });

  it('sets mode to projects with / prefix', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    useCommandPaletteStore.getState().setQuery('/proj');
    expect(useCommandPaletteStore.getState().mode).toBe('projects');
  });

  it('sets mode to commands with > prefix', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    useCommandPaletteStore.getState().setQuery('>set');
    expect(useCommandPaletteStore.getState().mode).toBe('commands');
  });

  it('keeps the selected item anchored when async settings rows arrive after ArrowUp', async () => {
    const prevIsPreviewEligible = window.clubhouse.app.isPreviewEligible;
    let resolvePreview!: (eligible: boolean) => void;
    window.clubhouse.app.isPreviewEligible = vi.fn(
      () => new Promise<boolean>((resolve) => { resolvePreview = resolve; }),
    );
    try {
      useCommandPaletteStore.setState({ isOpen: true });
      render(<CommandPalette />);

      const input = screen.getByRole('combobox');
      const beforeOptions = screen.getAllByRole('option');
      const initialLastText = beforeOptions[beforeOptions.length - 1].textContent;

      // Wrap from first item to last before isPreviewEligible resolves.
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      const wrappedOptions = screen.getAllByRole('option');
      expect(wrappedOptions[wrappedOptions.length - 1]).toHaveAttribute('aria-selected', 'true');
      expect(useCommandPaletteStore.getState().selectedIndex).toBe(beforeOptions.length - 1);

      // Resolving isPreviewEligible(true) inserts "Experimental" earlier in the list.
      await act(async () => {
        resolvePreview(true);
      });

      const afterOptions = screen.getAllByRole('option');
      expect(afterOptions.length).toBe(beforeOptions.length + 1);
      const lastAfter = afterOptions[afterOptions.length - 1];
      expect(lastAfter.textContent).toBe(initialLastText);
      expect(lastAfter).toHaveAttribute('aria-selected', 'true');
      expect(input).toHaveAttribute('aria-activedescendant', lastAfter.id);
      expect(useCommandPaletteStore.getState().lastInteraction).toBe('keyboard');
    } finally {
      window.clubhouse.app.isPreviewEligible = prevIsPreviewEligible;
    }
  });

  it('tracks the selected item when an earlier row is removed, and clamps if the selected item disappears', () => {
    useAgentStore.setState({
      agents: {
        'agent-1': { name: 'curious-tapir', projectId: 'p1', status: 'running', kind: 'durable' } as any,
        'agent-2': { name: 'quiet-otter', projectId: 'p1', status: 'running', kind: 'durable' } as any,
      },
    });
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);

    const input = screen.getByRole('combobox');
    const beforeCount = screen.getAllByRole('option').length;

    // Select the last item, then remove an earlier agent row so the list shrinks by 1.
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const wrappedBefore = screen.getAllByRole('option');
    const lastBeforeText = wrappedBefore[wrappedBefore.length - 1].textContent;

    act(() => {
      useAgentStore.setState({
        agents: {
          'agent-2': { name: 'quiet-otter', projectId: 'p1', status: 'running', kind: 'durable' } as any,
        },
      });
    });

    const afterEarlierRemoval = screen.getAllByRole('option');
    expect(afterEarlierRemoval.length).toBe(beforeCount - 1);
    const lastAfterRemoval = afterEarlierRemoval[afterEarlierRemoval.length - 1];
    expect(lastAfterRemoval.textContent).toBe(lastBeforeText);
    expect(lastAfterRemoval).toHaveAttribute('aria-selected', 'true');

    // Now narrow to Agents mode (@), select the sole agent, and add/remove a second agent
    // so removing the selected last item clamps selectedIndex into bounds.
    act(() => {
      useAgentStore.setState({
        agents: {
          'agent-1': { name: 'curious-tapir', projectId: 'p1', status: 'running', kind: 'durable' } as any,
          'agent-2': { name: 'quiet-otter', projectId: 'p1', status: 'running', kind: 'durable' } as any,
        },
      });
      useCommandPaletteStore.getState().setQuery('@');
    });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(useCommandPaletteStore.getState().selectedIndex).toBe(1);
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');

    // Remove the selected second agent: selectedIndex must clamp from 1 -> 0.
    act(() => {
      useAgentStore.setState({
        agents: {
          'agent-1': { name: 'curious-tapir', projectId: 'p1', status: 'running', kind: 'durable' } as any,
        },
      });
    });
    expect(useCommandPaletteStore.getState().selectedIndex).toBe(0);
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps a hovered item selected when a row is inserted in the same commit batch', () => {
    useCommandPaletteStore.setState({ isOpen: true });
    render(<CommandPalette />);

    const beforeOptions = screen.getAllByRole('option');
    const hoveredTarget = beforeOptions[beforeOptions.length - 1];
    const hoveredText = hoveredTarget.textContent;

    // Hover the last option and prepend a new agent in the same act() batch so
    // pointer selection and list mutation commit together.
    act(() => {
      fireEvent.mouseEnter(hoveredTarget);
      useAgentStore.setState((s) => ({
        agents: {
          ...s.agents,
          'agent-new': { name: 'bright-fox', projectId: 'p1', status: 'running', kind: 'durable' } as any,
        },
      }));
    });

    const afterOptions = screen.getAllByRole('option');
    expect(afterOptions.length).toBe(beforeOptions.length + 1);
    const lastAfter = afterOptions[afterOptions.length - 1];
    expect(lastAfter.textContent).toBe(hoveredText);
    expect(lastAfter).toHaveAttribute('aria-selected', 'true');
    expect(useCommandPaletteStore.getState().lastInteraction).toBe('pointer');
  });
});
