import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_PROJECT_CORE_TOOL_SUFFIXES,
  GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
  GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES,
} from '../../../../shared/group-project-permissions';
import {
  GROUP_SAVED_ON_HOST_MESSAGE,
  type GroupProject,
} from '../../../../shared/group-project-types';
import type { GroupProjectContextValue } from '../../../plugins/builtin/group-project/useGroupProjectContext';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { GroupProjectDefaultsPanel } from './GroupProjectDefaultsPanel';

const approvalDialog = vi.hoisted(() => ({
  show: vi.fn<(...args: unknown[]) => { promise: Promise<string | null> }>(),
}));

vi.mock('../../../plugins/PluginDialog', () => ({
  showApprovalDialog: (...args: unknown[]) => approvalDialog.show(...args),
}));

const GP_ID = 'gp_defaults';

function makeProject(overrides: Partial<GroupProject> = {}): GroupProject {
  return {
    id: GP_ID,
    name: 'Release Team',
    description: 'Coordinate release tasks',
    instructions: 'Post updates in general',
    createdAt: '2026-11-15T00:00:00Z',
    scope: { level: 'app', reach: 'local' },
    metadata: {},
    ...overrides,
  };
}

function makeContext(overrides: Partial<GroupProjectContextValue> = {}): GroupProjectContextValue {
  return {
    isRemote: false,
    satelliteId: null,
    project: makeProject(),
    members: [],
    loaded: true,
    loadProjects: vi.fn(async () => {}),
    update: vi.fn(async () => {}),
    getRoles: vi.fn(async () => { throw new Error('unused'); }),
    setRole: vi.fn(async () => { throw new Error('unused'); }),
    fetchDigest: vi.fn(async () => []),
    fetchTopicMessages: vi.fn(async () => []),
    fetchAllMessages: vi.fn(async () => []),
    postBulletinMessage: vi.fn(async () => {}),
    deleteMessage: vi.fn(async () => true),
    deleteTopic: vi.fn(async () => true),
    setTopicProtection: vi.fn(async () => true),
    clearAllMessages: vi.fn(async () => ({ removed: 0 })),
    remoteBoard: null,
    ...overrides,
  };
}

describe('GroupProjectDefaultsPanel', () => {
  const setDisabledToolsMock = vi.fn(async () => {});

  beforeEach(() => {
    approvalDialog.show.mockReset();
    approvalDialog.show.mockReturnValue({ promise: Promise.resolve('future') });
    setDisabledToolsMock.mockReset();
    setDisabledToolsMock.mockResolvedValue(undefined);
    useMcpBindingStore.setState({
      bindings: [],
      setDisabledTools: setDisabledToolsMock,
    });
  });

  it('renders initial description, instructions, and default permission summary when includeText is true', () => {
    const ctx = makeContext();
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />);

    expect(screen.getByLabelText('Description')).toHaveValue('Coordinate release tasks');
    expect(screen.getByLabelText('Instructions')).toHaveValue('Post updates in general');
    expect(
      screen.getByText(
        `${GROUP_PROJECT_CORE_TOOL_SUFFIXES.length} message tools on. Privileged actions off. ${GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES.length} tools off.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeDisabled();
  });

  it('omits textareas when includeText is false and reflects custom saved defaults with singular/plural grammar', () => {
    const allButOnePrivileged = GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES.filter((t) => t !== 'wake_agent');
    const ctx = makeContext({
      project: makeProject({
        metadata: {
          defaultDisabledTools: ['wake_agent'],
          defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
        },
      }),
    });
    const { rerender } = render(
      <GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText={false} />,
    );

    expect(screen.queryByLabelText('Description')).toBeNull();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
    const enabledCount = GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES.length - 1;
    expect(
      screen.getByText(
        `${GROUP_PROJECT_CORE_TOOL_SUFFIXES.length} message tools on. ${enabledCount} privileged actions on. 1 tool off.`,
      ),
    ).toBeInTheDocument();

    const singlePrivCtx = makeContext({
      project: makeProject({
        metadata: {
          defaultDisabledTools: allButOnePrivileged,
          defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
        },
      }),
    });
    rerender(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={singlePrivCtx} includeText={false} />);
    expect(
      screen.getByText(
        `${GROUP_PROJECT_CORE_TOOL_SUFFIXES.length} message tools on. 1 privileged action on. ${allButOnePrivileged.length} tools off.`,
      ),
    ).toBeInTheDocument();
  });

  it('handles a null project safely with Save disabled and fallback dialog label', () => {
    const ctx = makeContext({ project: null });
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />);

    expect(screen.getByLabelText('Description')).toHaveValue('');
    expect(screen.getByLabelText('Instructions')).toHaveValue('');
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeDisabled();

    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    expect(screen.getByTestId('wire-permissions-subject')).toHaveTextContent('Group Project defaults');
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeDisabled();
  });

  it('edits default tools through the dialog and cancels without dirtying state', () => {
    const ctx = makeContext();
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText={false} />);

    // Open dialog, toggle wake_agent on, then Cancel -> state stays clean
    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    const dialog = screen.getByTestId('wire-tool-permissions-dialog');
    expect(within(dialog).getByTestId('wire-permissions-subject')).toHaveTextContent('Release Team defaults');
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Wake Agent' }));
    fireEvent.click(within(dialog).getByTestId('wire-permissions-cancel'));
    expect(screen.queryByTestId('wire-tool-permissions-dialog')).toBeNull();
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeDisabled();

    // Open again, toggle wake_agent on, and Save dialog -> enables panel Save
    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    const dialogAgain = screen.getByTestId('wire-tool-permissions-dialog');
    fireEvent.click(within(dialogAgain).getByRole('switch', { name: 'Wake Agent' }));
    fireEvent.click(within(dialogAgain).getByTestId('wire-permissions-save'));
    expect(screen.queryByTestId('wire-tool-permissions-dialog')).toBeNull();
    expect(screen.getByText(/1 privileged action on\./)).toBeInTheDocument();
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeEnabled();
  });

  it('aborts save without calling update or setDisabledTools when approval dialog is cancelled', async () => {
    approvalDialog.show.mockReturnValue({ promise: Promise.resolve('cancel') });
    const ctx = makeContext();
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />);

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Updated desc' } });
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));

    await waitFor(() => expect(approvalDialog.show).toHaveBeenCalledTimes(1));
    expect(ctx.update).not.toHaveBeenCalled();
    expect(setDisabledToolsMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Description')).toHaveValue('Updated desc');
  });

  it('saves local defaults for future connections only without touching existing bindings', async () => {
    approvalDialog.show.mockReturnValue({ promise: Promise.resolve('future') });
    useMcpBindingStore.setState({
      bindings: [
        { agentId: 'a1', targetId: GP_ID, targetKind: 'group-project', label: 'Release Team' },
      ],
      setDisabledTools: setDisabledToolsMock,
    });
    const ctx = makeContext({ isRemote: false });
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />);

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'New purpose' } });
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'New rules' } });
    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    fireEvent.click(screen.getByRole('switch', { name: 'Wake Agent' }));
    fireEvent.click(screen.getByTestId('wire-permissions-save'));

    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));

    const expectedDisabled = GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES.filter((t) => t !== 'wake_agent');
    await waitFor(() => {
      expect(ctx.update).toHaveBeenCalledWith(GP_ID, {
        description: 'New purpose',
        instructions: 'New rules',
        metadata: {
          defaultDisabledTools: expectedDisabled,
          defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
        },
        defaultToolsOn: ['wake_agent'],
      });
    });
    expect(setDisabledToolsMock).not.toHaveBeenCalled();
  });

  it('applies saved defaults to all existing group-project bindings matching this groupProjectId', async () => {
    approvalDialog.show.mockReturnValue({ promise: Promise.resolve('all') });
    useMcpBindingStore.setState({
      bindings: [
        { agentId: 'a1', targetId: GP_ID, targetKind: 'group-project', label: 'Release Team' },
        { agentId: 'a2', targetId: GP_ID, targetKind: 'group-project', label: 'Release Team' },
        { agentId: 'a3', targetId: 'gp_other', targetKind: 'group-project', label: 'Other Group' },
        { agentId: 'a4', targetId: GP_ID, targetKind: 'browser', label: 'Same id different kind' },
      ],
      setDisabledTools: setDisabledToolsMock,
    });
    const ctx = makeContext({ isRemote: false });
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText={false} />);

    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    fireEvent.click(screen.getByRole('switch', { name: 'Wake Agent' }));
    fireEvent.click(screen.getByTestId('wire-permissions-save'));
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));

    const expectedDisabled = GROUP_PROJECT_PRIVILEGED_TOOL_SUFFIXES.filter((t) => t !== 'wake_agent');
    await waitFor(() => expect(setDisabledToolsMock).toHaveBeenCalledTimes(2));
    expect(ctx.update).toHaveBeenCalledWith(GP_ID, {
      metadata: {
        defaultDisabledTools: expectedDisabled,
        defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
      },
      defaultToolsOn: ['wake_agent'],
    });
    expect(setDisabledToolsMock).toHaveBeenNthCalledWith(1, 'a1', GP_ID, expectedDisabled, { turnOn: ['wake_agent'] });
    expect(setDisabledToolsMock).toHaveBeenNthCalledWith(2, 'a2', GP_ID, expectedDisabled, { turnOn: ['wake_agent'] });
  });

  it('passes defaultToolsOn inside metadata for remote contexts only when tools are turned on', async () => {
    approvalDialog.show.mockReturnValue({ promise: Promise.resolve('future') });
    const updateRemote = vi.fn<GroupProjectContextValue['update']>(async () => {});
    const ctx = makeContext({ isRemote: true, satelliteId: 'sat-1', update: updateRemote });
    const firstRender = render(
      <GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />,
    );

    // Turning off a core tool: turnOn is empty -> no defaultToolsOn anywhere
    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    fireEvent.click(screen.getByRole('switch', { name: 'Post Bulletin' }));
    fireEvent.click(screen.getByTestId('wire-permissions-save'));
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));

    await waitFor(() => expect(updateRemote).toHaveBeenCalledTimes(1));
    const firstPayload = updateRemote.mock.calls[0][1] as Record<string, unknown>;
    expect(firstPayload).not.toHaveProperty('defaultToolsOn');
    expect(firstPayload.metadata).not.toHaveProperty('defaultToolsOn');

    // Fresh mount for turning on a privileged tool: defaultToolsOn placed in metadata, not top-level
    firstRender.unmount();
    updateRemote.mockClear();
    render(
      <GroupProjectDefaultsPanel
        groupProjectId={GP_ID}
        ctx={makeContext({ isRemote: true, satelliteId: 'sat-1', update: updateRemote })}
        includeText={false}
      />,
    );
    fireEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    fireEvent.click(screen.getByRole('switch', { name: 'Compact Agent' }));
    fireEvent.click(screen.getByTestId('wire-permissions-save'));
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));

    await waitFor(() => expect(updateRemote).toHaveBeenCalledTimes(1));
    const secondPayload = updateRemote.mock.calls[0][1] as { metadata?: Record<string, unknown>; defaultToolsOn?: string[] };
    expect(secondPayload.defaultToolsOn).toBeUndefined();
    expect(secondPayload.metadata?.defaultToolsOn).toEqual(['compact_agent']);
  });

  it('shows Saving… while update is in flight and prevents duplicate submissions', async () => {
    let finishUpdate!: () => void;
    const update = vi.fn(() => new Promise<void>((resolve) => { finishUpdate = resolve; }));
    const ctx = makeContext({ update });
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />);

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'In-flight edit' } });
    const saveBtn = screen.getByTestId('group-project-save-defaults-button');
    fireEvent.click(saveBtn);

    await waitFor(() => expect(saveBtn).toHaveTextContent('Saving…'));
    expect(saveBtn).toBeDisabled();
    fireEvent.click(saveBtn);
    expect(update).toHaveBeenCalledTimes(1);

    await act(async () => { finishUpdate(); });
    await waitFor(() => expect(saveBtn).toHaveTextContent('Save'));
  });

  it('shows formatted save errors, keeps the draft, and preserves GROUP_SAVED_ON_HOST_MESSAGE verbatim', async () => {
    const update = vi.fn()
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockRejectedValueOnce(new Error(`IPC wrapper: ${GROUP_SAVED_ON_HOST_MESSAGE}`))
      .mockResolvedValueOnce(undefined);
    const ctx = makeContext({ update });
    render(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={ctx} includeText />);

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Keep my draft' } });
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. Permission denied');
    expect(screen.getByLabelText('Description')).toHaveValue('Keep my draft');

    // Second failure with host-saved message: shown directly without "Not saved."
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(GROUP_SAVED_ON_HOST_MESSAGE);
      expect(alert.textContent).not.toContain('Not saved.');
    });

    // Third attempt succeeds and clears error
    fireEvent.click(screen.getByTestId('group-project-save-defaults-button'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('syncs local draft state when external project fields or defaultDisabledTools change', () => {
    const initialCtx = makeContext();
    const { rerender } = render(
      <GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={initialCtx} includeText />,
    );

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Local draft' } });
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeEnabled();

    const updatedCtx = makeContext({
      project: makeProject({
        description: 'Synced from host',
        instructions: 'Synced instructions',
        metadata: {
          defaultDisabledTools: ['sleep_agent'],
          defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
        },
      }),
    });
    rerender(<GroupProjectDefaultsPanel groupProjectId={GP_ID} ctx={updatedCtx} includeText />);

    expect(screen.getByLabelText('Description')).toHaveValue('Synced from host');
    expect(screen.getByLabelText('Instructions')).toHaveValue('Synced instructions');
    expect(screen.getByText(/1 tool off\./)).toBeInTheDocument();
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeDisabled();
  });
});
