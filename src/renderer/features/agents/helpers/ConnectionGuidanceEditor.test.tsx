import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ConnectionGuidanceSnapshot } from '../../../../shared/connection-guidance';
import type { ConnectionToolCatalog, ConnectionToolCatalogEntry } from '../../../../main/services/clubhouse-mcp/types';
import { ConnectionGuidanceEditor, type GuidanceDirection } from './ConnectionGuidanceEditor';

const AB: GuidanceDirection = { from: 'a', to: 'b', label: 'Alpha to Beta' };
const BA: GuidanceDirection = { from: 'b', to: 'a', label: 'Beta to Alpha' };

function makeSnapshot(
  agentId: string,
  targetId: string,
  extra: Partial<ConnectionGuidanceSnapshot> = {},
): ConnectionGuidanceSnapshot {
  return {
    agentId,
    targetId,
    instructions: { '*': 'Default note' },
    hasOverride: false,
    sources: [],
    unreadable: [],
    conflictingSources: false,
    needsSourceConfirmation: false,
    readOnly: false,
    revision: 'rev-1',
    ...extra,
  };
}

function makeCatalog(tools: ConnectionToolCatalogEntry[] = [
  { suffix: 'send_message', description: 'Send a direct message to the target', available: true },
  { suffix: 'read_output', description: 'Inspect recent terminal output', available: true },
  { suffix: 'clear_agent', description: 'Reset the target context window', available: false },
]): ConnectionToolCatalog {
  return { state: 'available', tools };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(...args);
  });
  return view;
}

beforeEach(() => {
  window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async (from: string, to: string) =>
    makeSnapshot(from, to, { instructions: { '*': `Default for ${from}->${to}` } }),
  );
  window.clubhouse.mcpBinding.getConnectionToolCatalog = vi.fn(async () => makeCatalog());
  window.clubhouse.mcpBinding.saveConnectionGuidance = vi.fn(async (from: string, to: string, req) =>
    makeSnapshot(from, to, { instructions: { ...req.instructions }, revision: 'rev-2' }),
  );
  window.clubhouse.mcpBinding.previewConnectionGuidance = vi.fn(async () => ({
    send_message: 'Effective send_message description',
    read_output: 'Effective read_output description',
  }));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('ConnectionGuidanceEditor', () => {
  it('renders nothing when directions is empty', () => {
    const { container } = render(<ConnectionGuidanceEditor directions={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows loading state while fetching, then displays error and Retry guidance on rejection', async () => {
    const pending = deferred<ConnectionGuidanceSnapshot>();
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce(makeSnapshot('a', 'b', { instructions: { '*': 'Loaded after retry' } }));

    render(<ConnectionGuidanceEditor directions={[AB]} />);
    expect(screen.getByText('Loading guidance...')).toBeInTheDocument();

    await act(async () => {
      pending.reject(new Error('Store unreachable'));
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('Store unreachable');
    const retryBtn = screen.getByRole('button', { name: 'Retry guidance' });
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    expect(await screen.findByTestId('wire-instructions-textarea')).toHaveValue('Loaded after retry');
  });

  it('loads draft and allows editing when tool catalog fails or is unavailable', async () => {
    window.clubhouse.mcpBinding.getConnectionToolCatalog = vi.fn(async () => {
      throw new Error('MCP bridge offline');
    });

    await renderSettled(<ConnectionGuidanceEditor directions={[AB]} />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Tool catalog unavailable: MCP bridge offline. Default and saved tool guidance can still be edited.',
    );
    expect(screen.getByTestId('wire-instructions-textarea')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Preview descriptions' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reload sources and keep draft' })).toBeInTheDocument();
  });

  it('searches tools by suffix and description, keeps selected tool available, and warns on gated tools', async () => {
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async () =>
      makeSnapshot('a', 'b', {
        instructions: { '*': 'Base', legacy_tool: 'Saved legacy override' },
      }),
    );

    await renderSettled(<ConnectionGuidanceEditor directions={[AB]} />);

    const select = screen.getByTestId('wire-instructions-tool-select') as HTMLSelectElement;
    const optionTexts = () => Array.from(select.options).map((o) => o.textContent);

    expect(optionTexts()).toEqual([
      'Default for all tools',
      'send_message',
      'read_output',
      'clear_agent (unavailable now)',
      'legacy_tool (saved; unavailable)',
    ]);

    // Select a gated tool -> shows gated explanation
    fireEvent.change(select, { target: { value: 'clear_agent' } });
    expect(
      screen.getByText('This tool is currently gated by role, group or grant. Guidance cannot enable it.'),
    ).toBeInTheDocument();

    // Search by description matches read_output, while keeping * and selected clear_agent
    const search = screen.getByRole('searchbox', { name: 'Search tools' });
    fireEvent.change(search, { target: { value: 'terminal' } });
    expect(screen.getByText(/1 tools match\./)).toBeInTheDocument();
    expect(optionTexts()).toEqual([
      'Default for all tools',
      'read_output',
      'clear_agent (unavailable now)',
    ]);

    // Search with no matches
    fireEvent.change(search, { target: { value: 'zzz-nonexistent' } });
    expect(screen.getByText(/No tools match\./)).toBeInTheDocument();
    expect(optionTexts()).toEqual([
      'Default for all tools',
      'clear_agent (unavailable now)',
    ]);
  });

  it('lists configured per-tool overrides, selects them on click, and shows original source guidance', async () => {
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async () =>
      makeSnapshot('a', 'b', {
        instructions: { '*': 'Base', send_message: 'Be concise' },
        conflictingSources: true,
        sources: [
          { sourceId: 'canvas-wires', label: 'Canvas wire', storeId: 'canvas:1', instructions: { '*': 'From canvas' } },
          { sourceId: 'user-connections', instructions: {} },
        ],
      }),
    );

    await renderSettled(<ConnectionGuidanceEditor directions={[AB]} />);

    expect(screen.getByText('Configured overrides (1)')).toBeInTheDocument();
    expect(screen.getByText('Conflicting original guidance (retained)')).toBeInTheDocument();
    expect(screen.getByText('Canvas wire')).toHaveAttribute('title', 'canvas:1');
    expect(screen.getByText('No original guidance.')).toBeInTheDocument();

    const overridesList = screen.getByRole('list', { name: 'Configured tool overrides' });
    fireEvent.click(within(overridesList).getByRole('button', { name: 'send_message' }));
    expect(screen.getByTestId('wire-instructions-tool-select')).toHaveValue('send_message');
    expect(screen.getByTestId('wire-instructions-textarea')).toHaveValue('Be concise');
  });

  it('saves edited guidance, requires confirmation checkbox when needed, resets cleared unavailable tool, and preserves draft on error', async () => {
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async () =>
      makeSnapshot('a', 'b', {
        instructions: { '*': 'Initial', old_tool: 'Old text' },
        needsSourceConfirmation: true,
        revision: 'rev-7',
      }),
    );
    const saveDeferred = deferred<ConnectionGuidanceSnapshot>();
    const saveMock = vi.fn()
      .mockImplementationOnce(() => saveDeferred.promise)
      .mockRejectedValueOnce(new Error('Revision conflict'));
    window.clubhouse.mcpBinding.saveConnectionGuidance = saveMock;

    await renderSettled(<ConnectionGuidanceEditor directions={[AB]} />);

    const saveBtn = screen.getByTestId('wire-instructions-save');
    expect(saveBtn).toBeDisabled();

    // Select old_tool and clear it
    fireEvent.change(screen.getByTestId('wire-instructions-tool-select'), { target: { value: 'old_tool' } });
    fireEvent.change(screen.getByTestId('wire-instructions-textarea'), { target: { value: '' } });

    // Still disabled until confirmation checkbox is checked
    expect(saveBtn).toBeDisabled();
    const confirm = screen.getByRole('checkbox');
    fireEvent.click(confirm);
    expect(saveBtn).toBeEnabled();

    fireEvent.click(saveBtn);
    expect(saveBtn).toHaveTextContent('Saving...');
    expect(saveBtn).toBeDisabled();

    await act(async () => {
      saveDeferred.resolve(makeSnapshot('a', 'b', {
        instructions: { '*': 'Initial' },
        revision: 'rev-8',
        notice: 'Saved cleanly across sources.',
      }));
      await saveDeferred.promise;
    });

    expect(saveMock).toHaveBeenCalledWith('a', 'b', {
      instructions: { '*': 'Initial', old_tool: '' },
      revision: 'rev-7',
      replaceAcrossSources: true,
    });
    expect(screen.getByRole('status')).toHaveTextContent('Saved cleanly across sources.');
    // Cleared unavailable tool resets back to '*'
    expect(screen.getByTestId('wire-instructions-tool-select')).toHaveValue('*');

    // Second save fails -> error alert and draft is retained
    fireEvent.change(screen.getByTestId('wire-instructions-textarea'), { target: { value: 'Unsaved update' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('wire-instructions-save'));
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Revision conflict Your draft is still here.');
    expect(screen.getByTestId('wire-instructions-textarea')).toHaveValue('Unsaved update');

    // Reload sources and keep draft preserves dirty textarea value
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async () =>
      makeSnapshot('a', 'b', { instructions: { '*': 'Server updated' }, revision: 'rev-9' }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reload sources and keep draft' }));
    });
    expect(screen.getByTestId('wire-instructions-textarea')).toHaveValue('Unsaved update');
  });

  it('uses default saved notice when snapshot.notice is omitted', async () => {
    await renderSettled(<ConnectionGuidanceEditor directions={[AB]} />);
    fireEvent.change(screen.getByTestId('wire-instructions-textarea'), { target: { value: 'Updated' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('wire-instructions-save'));
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Saved: Alpha to Beta. Live tool-description refresh is not confirmed.',
    );
  });

  it('previews descriptions, clears preview on direction switch, and handles empty, missing, and error outcomes', async () => {
    const firstPreview = deferred<Record<string, string>>();
    const previewMock = vi.fn()
      .mockImplementationOnce(() => firstPreview.promise)
      .mockResolvedValueOnce({ send_message: 'Fresh send description' })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('Preview failed'));
    window.clubhouse.mcpBinding.previewConnectionGuidance = previewMock;

    await renderSettled(<ConnectionGuidanceEditor directions={[AB, BA]} />);

    // Loading state while preview is in flight, then renders returned descriptions
    fireEvent.click(screen.getByRole('button', { name: 'Preview descriptions' }));
    expect(screen.getByRole('button', { name: 'Loading preview...' })).toBeDisabled();
    expect(previewMock).toHaveBeenCalledWith('a', 'b', { '*': 'Default for a->b' });
    await act(async () => {
      firstPreview.resolve({ send_message: 'AB preview text' });
      await firstPreview.promise;
    });
    expect(screen.getByLabelText('Effective descriptions')).toHaveTextContent('AB preview text');

    // Switch to BA -> clears previous preview
    fireEvent.click(screen.getByRole('button', { name: 'Beta to Alpha' }));
    expect(screen.queryByLabelText('Effective descriptions')).not.toBeInTheDocument();

    // Select a tool missing from preview response
    fireEvent.change(screen.getByTestId('wire-instructions-tool-select'), { target: { value: 'read_output' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Preview descriptions' }));
    });
    expect(screen.getByLabelText('Effective descriptions')).toHaveTextContent(
      'No registered description is available for this tool. Its guidance is retained.',
    );

    // Empty preview response
    fireEvent.change(screen.getByTestId('wire-instructions-tool-select'), { target: { value: '*' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Preview descriptions' }));
    });
    expect(screen.getByLabelText('Effective descriptions')).toHaveTextContent(
      'No tools are registered for this target.',
    );

    // Preview error
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Preview descriptions' }));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Preview failed');
  });

  it('drops an in-flight preview response if directions change before it settles', async () => {
    const slowPreview = deferred<Record<string, string>>();
    window.clubhouse.mcpBinding.previewConnectionGuidance = vi.fn(() => slowPreview.promise);

    const { rerender } = await renderSettled(<ConnectionGuidanceEditor directions={[AB, BA]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview descriptions' }));

    // Shrink directions prop to [AB] -> bumps previewRequest and resets selected if out of bounds
    await act(async () => {
      rerender(<ConnectionGuidanceEditor directions={[AB]} />);
    });

    await act(async () => {
      slowPreview.resolve({ send_message: 'Should be ignored' });
      await slowPreview.promise;
    });

    expect(screen.queryByLabelText('Effective descriptions')).not.toBeInTheDocument();
  });

  it('copies guidance to the reverse draft, switches selection, and resets selected when directions shrink', async () => {
    const { rerender } = await renderSettled(<ConnectionGuidanceEditor directions={[AB, BA]} />);

    fireEvent.change(screen.getByTestId('wire-instructions-textarea'), { target: { value: 'Shared rule' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy guidance to reverse draft' }));

    expect(screen.getByRole('status')).toHaveTextContent(
      'Copied to the reverse draft only. Save that direction separately.',
    );
    expect(screen.getByTestId('wire-instructions-textarea')).toHaveValue('Shared rule');
    expect(screen.getByTestId('wire-instructions-save')).toBeEnabled();

    // Shrinking directions while index 1 is selected clamps selection back to 0
    await act(async () => {
      rerender(<ConnectionGuidanceEditor directions={[AB]} />);
    });
    expect(screen.getByTestId('wire-instructions-textarea')).toHaveValue('Shared rule');
  });

  it('handles offline, readOnly, unreadable sources, and retained unsaved draft disclosure', async () => {
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async () =>
      makeSnapshot('a', 'b', {
        instructions: { '*': 'Saved offline text' },
        readOnly: true,
        readOnlyReason: 'Managed by source',
        unreadable: ['canvas-wires'],
        offline: true,
      }),
    );

    await renderSettled(<ConnectionGuidanceEditor directions={[{ ...AB, offline: true }]} />);

    // Offline directions never request the live tool catalog
    expect(window.clubhouse.mcpBinding.getConnectionToolCatalog).not.toHaveBeenCalled();
    expect(screen.getByText('Managed by source')).toBeInTheDocument();
    expect(screen.getByText('Some sources could not be checked: canvas-wires. Reload before editing.')).toBeInTheDocument();
    expect(screen.getByText('Showing saved guidance, not an unsaved draft.')).toBeInTheDocument();
    expect(screen.getByText(/Saved guidance is inspection-only; descriptions cannot be previewed\./)).toBeInTheDocument();
    expect(screen.getByTestId('wire-instructions-textarea')).toBeDisabled();
    expect(screen.getByTestId('wire-instructions-save')).toBeDisabled();
  });

  it('shows retained unsaved draft details when an edited direction transitions to offline', async () => {
    window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async () =>
      makeSnapshot('a', 'b', { instructions: { '*': 'Saved server text' }, offline: false }),
    );

    const { rerender } = await renderSettled(<ConnectionGuidanceEditor directions={[AB]} />);
    fireEvent.change(screen.getByTestId('wire-instructions-textarea'), { target: { value: 'My unsaved edit' } });

    await act(async () => {
      rerender(<ConnectionGuidanceEditor directions={[{ ...AB, offline: true }]} />);
    });

    // Offline prop with snapshot.offline=false shows checking copy + saved text in textarea + unsaved draft details
    expect(screen.getByText('Checking saved sources; last loaded guidance is shown.')).toBeInTheDocument();
    expect(screen.getByTestId('wire-instructions-textarea')).toHaveValue('Saved server text');
    expect(screen.getByText('Unsaved draft (retained; not saved)')).toBeInTheDocument();
    expect(screen.getByText('*: My unsaved edit')).toBeInTheDocument();
  });
});
