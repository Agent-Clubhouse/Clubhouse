import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ResetProjectDialog } from './ResetProjectDialog';

describe('ResetProjectDialog', () => {
  const defaultProps = {
    projectName: 'my-app',
    title: 'Reset project',
    effects: 'Everything in the folder goes.',
    confirmLabel: 'Delete .clubhouse/ and close',
    failureMessage: 'The delete failed.',
    listFiles: vi.fn(),
    onConfirm: vi.fn().mockResolvedValue(true),
    onCancel: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    defaultProps.onConfirm.mockResolvedValue(true);
    defaultProps.listFiles.mockResolvedValue([
      'CLAUDE.md',
      'agents/',
      'skills/',
    ]);
  });

  it('renders without crash', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    expect(screen.getByText('Reset project')).toBeInTheDocument();
  });

  it('shows project name in warning text', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    // Project name appears in multiple places (warning text, placeholder, confirmation label)
    expect(screen.getAllByText('my-app').length).toBeGreaterThanOrEqual(1);
  });

  it('shows loading state initially then file list', async () => {
    render(<ResetProjectDialog {...defaultProps} />);
    // Files load asynchronously
    await waitFor(() => {
      expect(screen.getByText('CLAUDE.md')).toBeInTheDocument();
    });
    expect(screen.getByText('agents/')).toBeInTheDocument();
    expect(screen.getByText('skills/')).toBeInTheDocument();
  });

  it('shows "No .clubhouse/ directory found" when no files', async () => {
    defaultProps.listFiles.mockResolvedValue([]);
    render(<ResetProjectDialog {...defaultProps} />);
    await waitFor(() => {
      expect(screen.getByText('No .clubhouse/ directory found')).toBeInTheDocument();
    });
  });

  it('disables confirm button until project name is typed', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    const confirmBtn = screen.getByText(/Delete .clubhouse/);
    expect(confirmBtn).toBeDisabled();
  });

  it('enables confirm button when correct name is typed', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    const input = screen.getByPlaceholderText('my-app');
    fireEvent.change(input, { target: { value: 'my-app' } });
    const confirmBtn = screen.getByText(/Delete .clubhouse/);
    expect(confirmBtn).not.toBeDisabled();
  });

  it('calls onConfirm when confirmed with correct name', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    const input = screen.getByPlaceholderText('my-app');
    fireEvent.change(input, { target: { value: 'my-app' } });
    fireEvent.click(screen.getByText(/Delete .clubhouse/));
    expect(defaultProps.onConfirm).toHaveBeenCalled();
  });

  it('calls onCancel when cancel is clicked', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    fireEvent.click(screen.getByText('Cancel'));
    expect(defaultProps.onCancel).toHaveBeenCalled();
  });

  it('calls onCancel when backdrop is clicked', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    const backdrop = document.querySelector('.fixed.inset-0');
    fireEvent.click(backdrop!);
    expect(defaultProps.onCancel).toHaveBeenCalled();
  });

  it('does not call onCancel when dialog content is clicked', () => {
    render(<ResetProjectDialog {...defaultProps} />);
    fireEvent.click(screen.getByText('Reset project'));
    expect(defaultProps.onCancel).not.toHaveBeenCalled();
  });

  it('shows what the reset deletes, and the failure message only after a failed delete', async () => {
    defaultProps.onConfirm.mockResolvedValue(false);
    render(<ResetProjectDialog {...defaultProps} />);
    expect(screen.getByText('Everything in the folder goes.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('my-app'), { target: { value: 'my-app' } });
    fireEvent.click(screen.getByText(/Delete .clubhouse/));
    expect(await screen.findByRole('alert')).toHaveTextContent('The delete failed.');
    await waitFor(() => expect(defaultProps.listFiles).toHaveBeenCalledTimes(2));
  });

  it.each([true, false])('locks its controls during a reset only when asked to (%s)', async (lockWhileResetting) => {
    let settle!: (deleted: boolean) => void;
    defaultProps.onConfirm.mockReturnValue(new Promise<boolean>((resolve) => { settle = resolve; }));
    render(<ResetProjectDialog {...defaultProps} lockWhileResetting={lockWhileResetting} />);
    const input = screen.getByPlaceholderText('my-app');
    fireEvent.change(input, { target: { value: 'my-app' } });
    fireEvent.click(screen.getByText(/Delete .clubhouse/));
    const controls = [input, screen.getByText('Cancel'), screen.getByText(/Delete .clubhouse/)];
    for (const control of controls) expect((control as HTMLButtonElement).disabled).toBe(lockWhileResetting);
    settle(false);
    await screen.findByRole('alert');
    await waitFor(() => { for (const control of controls) expect(control).toBeEnabled(); });
  });

  it('ends the loading state when the files cannot be listed', async () => {
    defaultProps.listFiles.mockRejectedValue(new Error('private path'));
    render(<ResetProjectDialog {...defaultProps} />);
    expect(await screen.findByText("Couldn't list the files.")).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).toBeNull();
  });
});
