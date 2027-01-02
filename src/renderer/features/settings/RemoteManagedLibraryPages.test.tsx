import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_LIBRARY_LIMITS,
  type ManagedLibraryKind,
  type ManagedLibraryPage,
  type ManagedLibraryRow,
} from '../../../shared/remote-managed-library';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { remoteChannelReason } from './remoteCapabilityReasons';
import { RemoteManagedPartLibraryView, RemoteTemplatesSettingsView } from './RemoteManagedLibraryPages';
import type { RemotePageProps } from './remotePageParts';

const templatesLifecycle = vi.hoisted(() => ({
  mounts: vi.fn(),
  unmounts: vi.fn(),
}));

vi.mock('./RemoteManagedTemplates', async () => {
  const { useEffect } = await import('react');
  return {
    ManagedTemplatesField: ({ host, name }: { host: string; name: string }) => {
      useEffect(() => {
        templatesLifecycle.mounts(host, name);
        return () => {
          templatesLifecycle.unmounts(host, name);
        };
      }, [host, name]);
      return <div data-testid="managed-templates-field-stub">{host}:{name}</div>;
    },
  };
});

const SELECTION_A = 'a'.repeat(64);
const SELECTION_B = 'b'.repeat(64);

function makePageProps(overrides: Partial<RemotePageProps> = {}): RemotePageProps {
  return {
    satelliteId: 'sat-mini',
    fingerprint: 'fp-mini',
    hostName: 'Mac Mini',
    connected: true,
    generation: 1,
    ...overrides,
  };
}

function makeRow(
  kind: Exclude<ManagedLibraryKind, 'template'>,
  id: string,
  overrides: Partial<ManagedLibraryRow> = {},
): ManagedLibraryRow {
  return {
    id,
    kind,
    name: `Entry ${id}`,
    description: null,
    revision: 1,
    builtin: false,
    source: 'user',
    ...overrides,
  };
}

function makeRecordedPage(
  kind: Exclude<ManagedLibraryKind, 'template'>,
  rows: ManagedLibraryRow[],
  overrides: Partial<Extract<ManagedLibraryPage, { state: 'recorded' }>> = {},
): Extract<ManagedLibraryPage, { state: 'recorded' }> {
  const offset = overrides.offset ?? 0;
  const total = overrides.total ?? offset + rows.length;
  const next = offset + rows.length < total ? offset + MANAGED_LIBRARY_LIMITS.pageSize : null;
  return {
    version: 1,
    state: 'recorded',
    kind,
    offset,
    selection: SELECTION_A,
    total,
    next,
    rows,
    payloadsVerified: false,
    ...overrides,
  };
}

beforeEach(() => {
  templatesLifecycle.mounts.mockReset();
  templatesLifecycle.unmounts.mockReset();
  useAnnexClientStore.setState({
    satellites: [{
      id: 'sat-mini',
      alias: 'Mac Mini',
      fingerprint: 'fp-mini',
      state: 'connected',
      connectionGeneration: 1,
      needsPairing: false,
      snapshot: null,
      host: '127.0.0.1',
      mainPort: 7432,
      pairingPort: 7433,
      icon: '',
      color: 'blue',
      lastError: null,
    }],
  });
});

afterEach(() => {
  cleanup();
  useAnnexClientStore.setState({ satellites: [] });
  vi.restoreAllMocks();
});

describe('RemoteTemplatesSettingsView', () => {
  it('mounts ManagedTemplatesField when connected and renders read-only template deletion notice', () => {
    render(<RemoteTemplatesSettingsView {...makePageProps()} />);

    const page = screen.getByTestId('remote-templates-settings');
    expect(within(page).getByRole('heading', { name: 'Templates' })).toBeInTheDocument();
    expect(page).toHaveTextContent('Create, edit, copy and push managed agent templates on Mac Mini.');
    expect(screen.getByTestId('managed-templates-field-stub')).toHaveTextContent('fp-mini:Mac Mini');
    expect(templatesLifecycle.mounts).toHaveBeenCalledTimes(1);
    expect(templatesLifecycle.mounts).toHaveBeenCalledWith('fp-mini', 'Mac Mini');

    expect(screen.getByRole('heading', { name: 'Deleting templates' })).toBeInTheDocument();
    expect(screen.getByText('Delete template')).toBeInTheDocument();
    expect(screen.getByText(remoteChannelReason('managed:delete-template', 'Mac Mini'))).toBeInTheDocument();
  });

  it('shows reconnect status and omits ManagedTemplatesField when disconnected', () => {
    render(<RemoteTemplatesSettingsView {...makePageProps({ connected: false })} />);

    expect(screen.queryByTestId('managed-templates-field-stub')).toBeNull();
    expect(templatesLifecycle.mounts).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to Mac Mini to manage its templates.');
    expect(screen.getByText(remoteChannelReason('managed:delete-template', 'Mac Mini'))).toBeInTheDocument();
  });

  it('remounts ManagedTemplatesField when generation, fingerprint, or satellite lifetime changes', () => {
    const { rerender } = render(<RemoteTemplatesSettingsView {...makePageProps()} />);
    expect(templatesLifecycle.mounts).toHaveBeenCalledTimes(1);
    expect(templatesLifecycle.unmounts).toHaveBeenCalledTimes(0);

    // Changing generation remounts via key.
    rerender(<RemoteTemplatesSettingsView {...makePageProps({ generation: 2 })} />);
    expect(templatesLifecycle.unmounts).toHaveBeenCalledTimes(1);
    expect(templatesLifecycle.mounts).toHaveBeenCalledTimes(2);

    // Changing satellite connectionGeneration in store updates useRemoteHumanLifetime and remounts.
    act(() => {
      useAnnexClientStore.setState((state) => ({
        satellites: state.satellites.map((sat) => ({ ...sat, connectionGeneration: 2 })),
      }));
    });
    expect(templatesLifecycle.unmounts).toHaveBeenCalledTimes(2);
    expect(templatesLifecycle.mounts).toHaveBeenCalledTimes(3);

    // Switching to another computer fingerprint remounts with the new host props.
    rerender(<RemoteTemplatesSettingsView {...makePageProps({ fingerprint: 'fp-studio', hostName: 'Mac Studio', generation: 1 })} />);
    expect(templatesLifecycle.unmounts).toHaveBeenCalledTimes(3);
    expect(templatesLifecycle.mounts).toHaveBeenLastCalledWith('fp-studio', 'Mac Studio');
  });
});

describe('RemoteManagedPartLibraryView', () => {
  it.each([
    { kind: 'block' as const, title: 'Instruction blocks', description: 'Recorded instruction block metadata from this computer.', testId: 'remote-managed-block-settings' },
    { kind: 'skill' as const, title: 'Skills', description: 'Recorded skill metadata from this computer.', testId: 'remote-managed-skill-settings' },
    { kind: 'mcp' as const, title: 'MCP servers', description: 'Recorded MCP server metadata from this computer.', testId: 'remote-managed-mcp-settings' },
  ])('renders $kind page metadata, recorded entries, and read-only editing reasons', async ({ kind, title, description, testId }) => {
    const rows = [
      makeRow(kind, 'builtin-one', { name: 'Built-in Item', revision: 3, builtin: true, source: 'builtin', description: 'Shipped guidance' }),
      makeRow(kind, 'custom-two', { name: 'Team Item', revision: 7, builtin: false, source: 'project', description: null }),
    ];
    window.clubhouse.annexClient.getManagedLibrary = vi.fn(async () => makeRecordedPage(kind, rows));

    render(<RemoteManagedPartLibraryView kind={kind} {...makePageProps()} />);

    const page = screen.getByTestId(testId);
    expect(within(page).getByRole('heading', { name: title })).toBeInTheDocument();
    expect(page).toHaveTextContent(description);

    await screen.findByText('Showing entries 1 to 2 of 2.');
    expect(window.clubhouse.annexClient.getManagedLibrary).toHaveBeenCalledWith('fp-mini', { kind });

    expect(screen.getByText('Built-in Item')).toBeInTheDocument();
    expect(screen.getByText('builtin-one, revision 3, built-in')).toBeInTheDocument();
    expect(screen.getByText('Shipped guidance')).toBeInTheDocument();

    expect(screen.getByText('Team Item')).toBeInTheDocument();
    expect(screen.getByText('custom-two, revision 7, project')).toBeInTheDocument();

    // No pagination controls when all entries fit on one page.
    expect(screen.queryByRole('button', { name: 'Previous page' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();

    // Read-only capability gating section is always rendered.
    expect(screen.getByRole('heading', { name: 'Editing library parts' })).toBeInTheDocument();
    expect(screen.getByText(remoteChannelReason('managed:update-part', 'Mac Mini'))).toBeInTheDocument();
    expect(screen.getByText(remoteChannelReason('managed:delete-part', 'Mac Mini'))).toBeInTheDocument();
  });

  it('shows empty-category copy when recorded page has zero entries', async () => {
    window.clubhouse.annexClient.getManagedLibrary = vi.fn(async () => makeRecordedPage('skill', []));

    render(<RemoteManagedPartLibraryView kind="skill" {...makePageProps()} />);

    await screen.findByText('No recorded entries in this category.');
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Previous page' })).toBeNull();
  });

  it('disables Refresh and does not call IPC when disconnected', () => {
    const spy = vi.fn();
    window.clubhouse.annexClient.getManagedLibrary = spy;

    render(<RemoteManagedPartLibraryView kind="mcp" {...makePageProps({ connected: false })} />);

    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to Mac Mini to read its library.');
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows loading state until the library read resolves', async () => {
    let resolveRead!: (page: ManagedLibraryPage) => void;
    window.clubhouse.annexClient.getManagedLibrary = vi.fn(
      () => new Promise<ManagedLibraryPage>((resolve) => { resolveRead = resolve; }),
    );

    render(<RemoteManagedPartLibraryView kind="block" {...makePageProps()} />);

    expect(screen.getByRole('status')).toHaveTextContent('Reading library from Mac Mini…');

    await act(async () => {
      resolveRead(makeRecordedPage('block', [makeRow('block', 'b-1', { name: 'Style Guide' })]));
    });
    expect(await screen.findByText('Style Guide')).toBeInTheDocument();
    expect(screen.queryByText('Reading library from Mac Mini…')).toBeNull();
  });

  it('paginates forward and backward with selection pinning, and resets to page 1 on Refresh', async () => {
    const page1Rows = Array.from({ length: MANAGED_LIBRARY_LIMITS.pageSize }, (_, i) =>
      makeRow('skill', `skill-${i}`, { name: `Skill ${i + 1}` }),
    );
    const page2Rows = Array.from({ length: 5 }, (_, i) =>
      makeRow('skill', `skill-${MANAGED_LIBRARY_LIMITS.pageSize + i}`, { name: `Skill ${MANAGED_LIBRARY_LIMITS.pageSize + i + 1}` }),
    );
    const getManagedLibrary = vi.fn(async (_host: string, query: { kind: ManagedLibraryKind; offset?: number; selection?: string }) => {
      if ((query.offset ?? 0) === 0) {
        return makeRecordedPage('skill', page1Rows, { offset: 0, total: 30, next: 25, selection: SELECTION_A });
      }
      return makeRecordedPage('skill', page2Rows, { offset: 25, total: 30, next: null, selection: SELECTION_A });
    });
    window.clubhouse.annexClient.getManagedLibrary = getManagedLibrary;

    render(<RemoteManagedPartLibraryView kind="skill" {...makePageProps()} />);

    await screen.findByText('Showing entries 1 to 25 of 30.');
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Showing entries 26 to 30 of 30.');
    expect(getManagedLibrary).toHaveBeenLastCalledWith('fp-mini', { kind: 'skill', offset: 25, selection: SELECTION_A });
    expect(screen.getByText('Skill 26')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

    // Refresh from a non-initial page resets the query back to { kind }.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Showing entries 1 to 25 of 30.');
    expect(getManagedLibrary).toHaveBeenLastCalledWith('fp-mini', { kind: 'skill' });

    // Navigate to page 2 and back to page 1 via Previous page (passes offset: 0 and selection).
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Showing entries 26 to 30 of 30.');
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await screen.findByText('Showing entries 1 to 25 of 30.');
    expect(getManagedLibrary).toHaveBeenLastCalledWith('fp-mini', { kind: 'skill', offset: 0, selection: SELECTION_A });
  });

  it('shows unavailable metadata status and recovers on Refresh', async () => {
    const getManagedLibrary = vi.fn<typeof window.clubhouse.annexClient.getManagedLibrary>()
      .mockResolvedValueOnce({ version: 1, state: 'unavailable', reason: 'unreadable' })
      .mockResolvedValueOnce(makeRecordedPage('mcp', [makeRow('mcp', 'github', { name: 'GitHub MCP' })]));
    window.clubhouse.annexClient.getManagedLibrary = getManagedLibrary;

    render(<RemoteManagedPartLibraryView kind="mcp" {...makePageProps()} />);

    await screen.findByText('Library metadata on Mac Mini is unavailable (unreadable). Reload to try again.');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('GitHub MCP')).toBeInTheDocument();
    expect(getManagedLibrary).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'rejected IPC call', reply: () => Promise.reject(new Error('transport failed')) },
    { label: 'wrong library kind', reply: () => Promise.resolve(makeRecordedPage('block', [makeRow('block', 'b-1')])) },
    { label: 'wrong offset', reply: () => Promise.resolve(makeRecordedPage('skill', [makeRow('skill', 's-1')], { offset: 25, total: 26, next: null })) },
    { label: 'malformed contract payload', reply: () => Promise.resolve({ version: 1, state: 'recorded', rows: [] } as unknown as ManagedLibraryPage) },
  ])('shows error status for $label and recovers on Refresh', async ({ reply }) => {
    const getManagedLibrary = vi.fn<typeof window.clubhouse.annexClient.getManagedLibrary>()
      .mockImplementationOnce(reply)
      .mockResolvedValueOnce(makeRecordedPage('skill', [makeRow('skill', 'recovered', { name: 'Recovered Skill' })]));
    window.clubhouse.annexClient.getManagedLibrary = getManagedLibrary;

    render(<RemoteManagedPartLibraryView kind="skill" {...makePageProps()} />);

    await screen.findByText('Could not read the library on Mac Mini. It may be offline or need a newer Clubhouse.');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Recovered Skill')).toBeInTheDocument();
  });

  it('rejects a paginated response whose selection mismatches the requested selection', async () => {
    const page1Rows = Array.from({ length: MANAGED_LIBRARY_LIMITS.pageSize }, (_, i) => makeRow('block', `b-${i}`));
    const page2Rows = [makeRow('block', 'b-25')];
    const getManagedLibrary = vi.fn<typeof window.clubhouse.annexClient.getManagedLibrary>()
      .mockResolvedValueOnce(makeRecordedPage('block', page1Rows, { offset: 0, total: 26, next: 25, selection: SELECTION_A }))
      .mockResolvedValueOnce(makeRecordedPage('block', page2Rows, { offset: 25, total: 26, next: null, selection: SELECTION_B }));
    window.clubhouse.annexClient.getManagedLibrary = getManagedLibrary;

    render(<RemoteManagedPartLibraryView kind="block" {...makePageProps()} />);
    await screen.findByText('Showing entries 1 to 25 of 26.');

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Could not read the library on Mac Mini. It may be offline or need a newer Clubhouse.');
  });

  it('clears stale entries and drops late answers when connection generation changes', async () => {
    let resolveStale!: (page: ManagedLibraryPage) => void;
    const getManagedLibrary = vi.fn<typeof window.clubhouse.annexClient.getManagedLibrary>()
      .mockImplementationOnce(() => new Promise<ManagedLibraryPage>((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce(makeRecordedPage('mcp', [makeRow('mcp', 'fresh', { name: 'Fresh MCP' })]));
    window.clubhouse.annexClient.getManagedLibrary = getManagedLibrary;

    const { rerender } = render(<RemoteManagedPartLibraryView kind="mcp" {...makePageProps({ generation: 1 })} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading library from Mac Mini…');

    rerender(<RemoteManagedPartLibraryView kind="mcp" {...makePageProps({ generation: 2 })} />);
    expect(await screen.findByText('Fresh MCP')).toBeInTheDocument();

    await act(async () => {
      resolveStale(makeRecordedPage('mcp', [makeRow('mcp', 'stale', { name: 'Stale MCP' })]));
    });
    await waitFor(() => expect(screen.getByText('Fresh MCP')).toBeInTheDocument());
    expect(screen.queryByText('Stale MCP')).toBeNull();
  });
});
