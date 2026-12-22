import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { ImportPlan, ImportStatus, ImportedAgentReview } from '../../../shared/project-import';
import { RepositoryImports, RepositoryImportsPanel } from './RepositoryImports';
import { ImportAgentReview } from './ImportReview';
import { GrantRequestList } from '../agents/GrantRequestList';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { useProjectStore } from '../../stores/projectStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useUIStore } from '../../stores/uiStore';
import { openDispatcher } from '../dispatcher/dispatcherNav';
import { rendererLog } from '../../plugins/renderer-logger';
import { useAnnexClientStore, type SatelliteConnection } from '../../stores/annexClientStore';

vi.mock('../dispatcher/dispatcherNav', () => ({ openDispatcher: vi.fn() }));
vi.mock('../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));
const remote = vi.hoisted(() => ({ listeners: new Set<(satelliteId: string) => void>() }));
vi.mock('../../stores/annexClientStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/annexClientStore')>(),
  onRemoteImportsChanged: (listener: (satelliteId: string) => void) => {
    remote.listeners.add(listener);
    return () => { remote.listeners.delete(listener); };
  },
}));

const plan: ImportPlan = {
  id: 'plan', agentId: 'dispatcher', url: 'https://github.com/user/chosen-repo.git',
  destination: '/projects/new-checkout', parent: '/projects', parentIdentity: '1:42',
  branch: 'release', defaultBranch: 'trunk', commit: 'a'.repeat(40), headCommit: 'b'.repeat(40),
  createdAt: 0, expiresAt: 600_000,
  effects: ['Create only the exact new destination.', 'Register the project and add .gitignore rules.', 'Do not create or start an agent.'],
};
const receipt = (updates: Partial<ImportStatus> = {}): ImportStatus => ({
  id: 'owned-import', plan, phase: 'fetching', progress: 12, updatedAt: 1,
  cloneCompleted: false, agentCreated: false, agentStarted: false,
  recovery: 'Read status or cancel this import. Files are preserved.', ...updates,
});
const request = (review: { importReview?: ImportPlan; agentReview?: ImportedAgentReview }) => ({
  requestId: 'exact-review', kind: 'call' as const, agentId: 'dispatcher', agentName: 'Dispatcher',
  projectPath: '/dispatcher', actions: ['project.add' as const], where: 'projects', toolName: 'import_repository',
  createdAt: new Date(0).toISOString(), expiresAt: new Date(600_000).toISOString(), ...review,
});

/** A window whose main process tells it nothing about imports. */
const withoutImportEvents = () => Reflect.deleteProperty(window.clubhouse.project, 'onImportsChanged');

beforeEach(() => {
  remote.listeners.clear();
  useAnnexClientStore.setState({ satellites: [] });
  useUIStore.setState({ activeHostId: null });
  window.clubhouse.annexClient.projectManagement = vi.fn();
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  useDispatcherStore.setState({ project: { id: 'dispatcher', name: 'Dispatcher', path: '/dispatcher' } });
  useProjectStore.setState({ activeProjectId: null, projects: [], gitStatus: {} });
  window.clubhouse.project.listImports = vi.fn(async () => ({ ok: true, value: [] }));
  window.clubhouse.project.cancelImport = vi.fn(async () => ({ ok: true, value: { status: 'cancellation_requested', receipt: receipt() } }));
  window.clubhouse.agent.answerGrantRequest = vi.fn(async () => ({ ok: true }));
  window.clubhouse.agent.spawnAgent = vi.fn();
  window.clubhouse.agent.createDurable = vi.fn();
});
afterEach(() => { vi.useRealTimers(); });

describe('repository import user review and progress (#2808)', () => {
  it('shows the server plan in Needs you and sends only a user answer, not import/creation/start authority', async () => {
    useGrantRequestStore.getState().add(request({ importReview: plan }));
    render(<GrantRequestList agentId="dispatcher" agentName="Dispatcher" />);
    expect(screen.getByTestId('import-review')).toHaveTextContent('NEW directory');
    expect(screen.getByText(`Repository: ${plan.url}`)).toBeInTheDocument();
    expect(screen.getByText(`Destination: ${plan.destination}`)).toBeInTheDocument();
    expect(screen.getByText('Existing parent: /projects (identity 1:42)')).toBeInTheDocument();
    expect(screen.getByText('Default branch: trunk')).toBeInTheDocument();
    expect(screen.getByText('Selected branch: release')).toBeInTheDocument();
    expect(screen.getByText(`Selected commit: ${plan.commit}`)).toBeInTheDocument();
    expect(screen.getByText(`Default tip: ${plan.headCommit}`)).toBeInTheDocument();
    expect(screen.getByText('Do not create or start an agent.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('grant-request-allow'));
    await waitFor(() => expect(window.clubhouse.agent.answerGrantRequest).toHaveBeenCalledWith('exact-review', true));
    expect(window.clubhouse.agent.createDurable).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
  });

  it('shows effective inherited template/CLI/model/access/orchestration/connection choices and keeps create-only separate from start', async () => {
    const review: ImportedAgentReview = {
      importId: 'owned-import', projectId: 'real-project', projectPath: plan.destination, name: 'owner',
      templateId: 'chosen-template', templateName: 'Chosen template', connectToDispatcher: true,
      settings: { orchestrator: 'copilot-cli', model: 'gpt-6.1-sol', effort: 'high', access: 'auto', freeAgentMode: true, orchestration: { orchestrate: true, crossProjectHelpers: false } },
      effects: ['Create one managed agent, asleep.', 'No prompt or repository setup is run.'],
    };
    useGrantRequestStore.getState().add(request({ agentReview: review }));
    render(<GrantRequestList agentId="dispatcher" agentName="Dispatcher" />);
    expect(screen.getByTestId('import-agent-review')).toHaveTextContent('Create owner, asleep');
    expect(screen.getByText('Template: Chosen template')).toBeInTheDocument();
    expect(screen.getByText('CLI: copilot-cli; model: gpt-6.1-sol; effort: high')).toBeInTheDocument();
    expect(screen.getByText('Access: Auto')).toBeInTheDocument();
    expect(screen.getByTestId('import-agent-review')).not.toHaveTextContent(/free agent/i);
    expect(screen.getByText('Orchestration: On; cross-project helpers: Off')).toBeInTheDocument();
    expect(screen.getByText(/separately authorized bootstrap/)).toBeInTheDocument();
    expect(screen.getByText(/Creation is not start approval/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('grant-request-decline'));
    await waitFor(() => expect(window.clubhouse.agent.answerGrantRequest).toHaveBeenCalledWith('exact-review', false));
    expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
  });

  it.each([
    [{ access: 'full_access', freeAgentMode: true }, 'Access: Full access'],
    [{ access: 'auto_edit', freeAgentMode: false }, 'Access: Auto-accept edits'],
    [{ access: 'plan', freeAgentMode: false }, 'Access: Plan'],
    [{ freeAgentMode: true }, 'Access: Auto or Full access'],
    [{ freeAgentMode: false }, 'Access: Ask first'],
  ] as const)('names the level the agent starts at, as the Access picker does (%o)', (access, text) => {
    const review: ImportedAgentReview = {
      importId: 'owned-import', projectId: 'real-project', projectPath: plan.destination, name: 'owner',
      connectToDispatcher: false, settings: { orchestrator: 'claude-code', model: 'default', ...access }, effects: [],
    };
    render(<ImportAgentReview review={review} />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByTestId('import-agent-review')).not.toHaveTextContent(/free agent/i);
  });

  it('updates bounded progress responsively and cancellation names only the exact owned receipt/path', async () => {
    vi.useFakeTimers();
    withoutImportEvents();
    vi.mocked(window.clubhouse.project.listImports)
      .mockResolvedValueOnce({ ok: true, value: [receipt()] })
      .mockResolvedValue({ ok: true, value: [receipt({ progress: 75 })] });
    render(<RepositoryImports />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('repository-imports-open'));
    expect(within(screen.getByTestId('repository-imports')).getByRole('status')).toHaveTextContent('Import: fetching (12%)');
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(within(screen.getByTestId('repository-imports')).getByRole('status')).toHaveTextContent('Import: fetching (75%)');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel this import' }));
    await act(async () => {});
    expect(window.clubhouse.project.cancelImport).toHaveBeenCalledWith('owned-import', '/projects/new-checkout');
    expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
  });

  it('retains partial success, failed operation/recovery and separate agent outcome; opening/choosing never starts an agent', async () => {
    vi.mocked(window.clubhouse.project.listImports).mockResolvedValue({ ok: true, value: [receipt({
      phase: 'partial', projectId: 'real-project', failedAt: 'registering', reason: 'gitignore_failed',
      message: 'Registration finished; ignore rules did not.', recovery: 'Reuse real-project; do not clone again.',
    })] });
    render(<RepositoryImports />);
    fireEvent.click(await screen.findByTestId('repository-imports-open'));
    expect(within(screen.getByTestId('repository-imports')).getByRole('status')).toHaveTextContent('Import: partial');
    expect(screen.getByText('Import receipt: owned-import; project: real-project')).toBeInTheDocument();
    expect(screen.getByText('Failed operation: registering')).toBeInTheDocument();
    expect(screen.getByText('Reuse real-project; do not clone again.')).toBeInTheDocument();
    expect(screen.getByText(/Agent creation: not requested/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Choose agent with Dispatcher' }));
    expect(openDispatcher).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('repository-imports-open'));
    fireEvent.click(screen.getByRole('button', { name: 'Open existing project' }));
    expect(useProjectStore.getState().activeProjectId).toBe('real-project');
    expect(window.clubhouse.agent.createDurable).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
  });

  it('shows sanitized read/cancel failures rather than success-shaped fallbacks', async () => {
    vi.mocked(window.clubhouse.project.listImports).mockResolvedValue({ ok: true, value: [receipt()] });
    vi.mocked(window.clubhouse.project.cancelImport).mockResolvedValue({ ok: false, reason: 'plan_mismatch', message: 'Cancellation must name the exact owned destination.' });
    render(<RepositoryImports />);
    fireEvent.click(await screen.findByTestId('repository-imports-open'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel this import' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancellation must name the exact owned destination.');
    expect(within(screen.getByTestId('repository-imports')).getByRole('status')).toHaveTextContent('fetching');
  });
});

it('lists remote imports inside Settings RepositoryImportsPanel and retries the exact cancellation only after host approval (#4700)', async () => {
  useUIStore.setState({ activeHostId: 'host' });
  const manage = vi.mocked(window.clubhouse.annexClient.projectManagement);
  manage.mockImplementation(async (_machine, operation) => operation === 'imports'
    ? { status: 'completed', computer: 'Studio', imports: [receipt()] }
    : { status: 'needs_approval', computer: 'Studio', message: 'Review cancellation on Studio.' });
  // The global footer launcher stays hidden for remote computers.
  const footer = render(<RepositoryImports />);
  expect(screen.queryByTestId('repository-imports-open')).not.toBeInTheDocument();
  footer.unmount();

  render(<RepositoryImportsPanel machine="host" computer="Studio" />);
  await screen.findByText(plan.destination);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel this import' }));
  await screen.findByText('Review cancellation on Studio.');
  manage.mockResolvedValueOnce({ status: 'completed', computer: 'Studio', message: 'Cancellation requested; read progress for final outcome.' });
  fireEvent.click(screen.getByRole('button', { name: 'Retry cancellation after approval' }));
  await screen.findByText('Cancellation requested; read progress for final outcome.');
  const cancels = manage.mock.calls.filter(call => call[1] === 'cancel-import');
  expect(cancels).toHaveLength(2); expect(cancels[0]).toEqual(cancels[1]);
  expect(cancels[0]).toEqual(['host', 'cancel-import', { importId: 'owned-import', destination: plan.destination, operationId: expect.any(String) }]);
  expect(window.clubhouse.project.cancelImport).not.toHaveBeenCalled();
  expect(window.clubhouse.agent.answerGrantRequest).not.toHaveBeenCalled();
  expect(screen.getByText('Import: fetching (12%)')).toBeInTheDocument();
});

it('reviews the exact independent project and requires a separate explicit retirement click', async () => {
  const stopped = receipt({ phase: 'failed', failedAt: 'initializing', reason: 'history_unavailable' });
  const review = { id: 'review-token', importId: stopped.id, agentId: plan.agentId, destination: plan.destination,
    directoryIdentity: '1:55', project: { id: 'independent-project', path: plan.destination },
    outcome: { phase: 'failed' as const, failedAt: 'initializing' as const, reason: 'history_unavailable' } };
  vi.mocked(window.clubhouse.project.listImports).mockResolvedValue({ ok: true, value: [stopped] });
  window.clubhouse.project.reviewImportRetirement = vi.fn(async () => ({ ok: true, value: review }));
  window.clubhouse.project.retireImport = vi.fn(async () => ({ ok: true, value: {
    ...stopped, retirement: { ...review, reviewedAt: 1, phase: 'completed' },
  } }));
  render(<RepositoryImports />);
  await waitFor(() => expect(screen.getByTestId('repository-imports-open')).toBeInTheDocument());
  fireEvent.click(screen.getByTestId('repository-imports-open'));
  fireEvent.click(screen.getByText('Review retirement'));
  await waitFor(() => expect(screen.getByTestId('import-retirement-review')).toBeInTheDocument());
  expect(window.clubhouse.project.reviewImportRetirement).toHaveBeenCalledWith(plan.agentId, stopped.id, plan.destination);
  expect(screen.getByText('Independent registered project: independent-project')).toBeInTheDocument();
  expect(window.clubhouse.project.retireImport).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Confirm retirement'));
  await waitFor(() => expect(window.clubhouse.project.retireImport).toHaveBeenCalledWith('review-token'));
  expect(window.clubhouse.agent.createDurable).not.toHaveBeenCalled();
  expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
});

it('reviews and confirms failed pre-clone import retirement remotely inside Settings RepositoryImportsPanel (#4675)', async () => {
  const stopped = receipt({ phase: 'failed', failedAt: 'initializing', reason: 'history_unavailable' });
  const review = {
    id: 'remote-review-token', importId: stopped.id, agentId: plan.agentId, destination: plan.destination,
    directoryIdentity: '1:55', project: { id: 'independent-project', path: plan.destination },
    outcome: { phase: 'failed' as const, failedAt: 'initializing' as const, reason: 'history_unavailable' },
  };
  vi.mocked(window.clubhouse.annexClient.projectManagement).mockResolvedValue({
    status: 'completed', computer: 'Studio', imports: [stopped],
  });
  window.clubhouse.annexClient.projectImportRetireReview = vi.fn(async () => ({ ok: true as const, value: review }));
  window.clubhouse.annexClient.projectImportRetire = vi.fn(async () => ({
    ok: true as const,
    value: { ...stopped, retirement: { ...review, reviewedAt: 1, phase: 'completed' as const } },
  }));
  window.clubhouse.project.reviewImportRetirement = vi.fn();
  window.clubhouse.project.retireImport = vi.fn();

  render(<RepositoryImportsPanel machine="host" computer="Studio" />);
  await screen.findByText(plan.destination);
  // Local Dispatcher shortcut remains hidden for remote hosts.
  expect(screen.queryByRole('button', { name: 'Choose agent with Dispatcher' })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Review retirement' }));
  await waitFor(() => expect(screen.getByTestId('import-retirement-review')).toBeInTheDocument());
  expect(window.clubhouse.annexClient.projectImportRetireReview).toHaveBeenCalledWith('host', plan.agentId, stopped.id, plan.destination);
  expect(window.clubhouse.project.reviewImportRetirement).not.toHaveBeenCalled();
  expect(window.clubhouse.annexClient.projectImportRetire).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Confirm retirement' }));
  await waitFor(() => expect(window.clubhouse.annexClient.projectImportRetire).toHaveBeenCalledWith('host', 'remote-review-token'));
  expect(window.clubhouse.project.retireImport).not.toHaveBeenCalled();
  expect(await screen.findByText(/Import claim retired/)).toBeInTheDocument();
});

describe('repository import polling backoff (#4722, #4700)', () => {
  it('backs off local footer polling when idle and refreshes immediately when the modal opens', async () => {
    vi.useFakeTimers();
    withoutImportEvents();
    const listImports = vi.mocked(window.clubhouse.project.listImports);
    listImports.mockResolvedValue({ ok: true, value: [receipt({ phase: 'failed' })] });
    render(<RepositoryImports />);
    await act(async () => {});
    expect(listImports).toHaveBeenCalledTimes(1);

    // Idle and closed: must NOT poll every 1s.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(listImports).toHaveBeenCalledTimes(1);

    // Idle closed interval (60s) eventually refreshes once.
    await act(async () => { await vi.advanceTimersByTimeAsync(50_000); });
    expect(listImports).toHaveBeenCalledTimes(2);

    // Opening the modal while idle triggers an immediate refresh and uses the idle-open interval (15s).
    fireEvent.click(screen.getByTestId('repository-imports-open'));
    await act(async () => {});
    expect(listImports).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(listImports).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(listImports).toHaveBeenCalledTimes(4);
  });

  it('polls every 1s while a remote import is active in Settings and backs off to 15s once idle', async () => {
    vi.useFakeTimers();
    const manage = vi.mocked(window.clubhouse.annexClient.projectManagement);
    manage
      .mockResolvedValueOnce({ status: 'completed', computer: 'Studio', imports: [receipt({ phase: 'fetching', progress: 20 })] })
      .mockResolvedValue({ status: 'completed', computer: 'Studio', imports: [receipt({ phase: 'completed', progress: 100, cloneCompleted: true })] });
    render(<RepositoryImportsPanel machine="host" computer="Studio" />);
    await act(async () => {});
    expect(manage).toHaveBeenCalledTimes(1);

    // Active import polls after 1s and observes completion.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(manage).toHaveBeenCalledTimes(2);

    // Now idle in open Settings panel: backs off to 15s (no polls within 10s).
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(manage).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(manage).toHaveBeenCalledTimes(3);
  });

  it('backs off to 60s on remote read errors instead of hammering every 1s', async () => {
    vi.useFakeTimers();
    const manage = vi.mocked(window.clubhouse.annexClient.projectManagement);
    manage.mockRejectedValue(new Error('offline'));
    render(<RepositoryImportsPanel machine="host" computer="Studio" />);
    await act(async () => {});
    expect(manage).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(manage).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(manage).toHaveBeenCalledTimes(2);
  });
});

describe('repository import polling while an active import stops changing (#5436)', () => {
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const manage = () => vi.mocked(window.clubhouse.annexClient.projectManagement);
  const reads = () => manage().mock.calls.filter((call) => call[1] === 'imports').length;
  let current: ImportStatus;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(rendererLog).mockClear();
    current = receipt();
  });

  /** The Settings panel for a paired computer, which answers with `current`. */
  const panel = async () => {
    manage().mockImplementation(async (_machine, operation) => operation === 'imports'
      ? { status: 'completed', computer: 'Studio', imports: [{ ...current }] }
      : { status: 'completed', computer: 'Studio' });
    render(<RepositoryImportsPanel machine="host" computer="Studio" />);
    await act(async () => {});
  };

  /** Three unchanged reads in: the next one is 15 s away. */
  const backOff = async () => {
    await wait(1_000);
    await wait(5_000);
    await wait(15_000);
  };

  /** Exactly one read, `ms` from now and not before. */
  const nextReadIn = async (ms: number) => {
    const before = reads();
    await wait(ms - 1);
    expect(reads()).toBe(before);
    await wait(1);
    expect(reads()).toBe(before + 1);
  };

  it('backs off from 1 s to 5 s to 15 s, and stays there', async () => {
    await panel();
    expect(reads()).toBe(1);
    await nextReadIn(1_000);
    await nextReadIn(5_000);
    await nextReadIn(15_000);
    await nextReadIn(15_000);
  });

  it('is capped at 15 s for the closed local launcher, not its 60 s idle rate', async () => {
    withoutImportEvents();
    const listImports = vi.mocked(window.clubhouse.project.listImports);
    listImports.mockResolvedValue({ ok: true, value: [receipt()] });
    render(<RepositoryImports />);
    await act(async () => {});
    await backOff();
    expect(listImports).toHaveBeenCalledTimes(4);
    await wait(15_000);
    expect(listImports).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['phase', { phase: 'checking_out' as const }],
    ['progress', { progress: 13 }],
    ['update time', { updatedAt: 2 }],
  ])('returns to 1 s when the %s changes', async (_name, change) => {
    await panel();
    await backOff();
    current = receipt(change);
    await nextReadIn(15_000);
    await nextReadIn(1_000);
    await nextReadIn(5_000);
  });

  it('goes to the idle rate once a retired receipt is no longer active', async () => {
    await panel();
    await backOff();
    current = receipt({ retirement: { id: 'r', importId: 'owned-import', agentId: plan.agentId, destination: plan.destination,
      outcome: { phase: 'interrupted' }, reviewedAt: 1, phase: 'completed' } });
    await nextReadIn(15_000);
    await nextReadIn(15_000);
  });

  it('reads at once on a manual refresh and follows closely again', async () => {
    withoutImportEvents();
    const listImports = vi.mocked(window.clubhouse.project.listImports);
    listImports.mockResolvedValue({ ok: true, value: [receipt()] });
    render(<RepositoryImports />);
    await act(async () => {});
    await backOff();
    fireEvent.click(screen.getByTestId('repository-imports-open'));
    await act(async () => {});
    expect(listImports).toHaveBeenCalledTimes(5);
    await wait(999);
    expect(listImports).toHaveBeenCalledTimes(5);
    await wait(1);
    expect(listImports).toHaveBeenCalledTimes(6);
  });

  it('reads at once after a cancellation and follows closely again', async () => {
    await panel();
    await backOff();
    const before = reads();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel this import' }));
    await act(async () => {});
    expect(reads()).toBe(before + 1);
    await nextReadIn(1_000);
    await nextReadIn(5_000);
  });

  it('logs once, with no receipt details, after 11 minutes without a change', async () => {
    await panel();
    await wait(10 * 60_000);
    expect(rendererLog).not.toHaveBeenCalled();
    await wait(2 * 60_000);
    expect(rendererLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rendererLog).mock.calls[0]).toEqual(['core:project', 'warn', 'An active repository import has not changed for a long time']);
    await wait(20 * 60_000);
    expect(rendererLog).toHaveBeenCalledTimes(1);
  });
});

describe('repository imports read when told of a change (#5470)', () => {
  const HOUR = 60 * 60_000;
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const manage = () => vi.mocked(window.clubhouse.annexClient.projectManagement);
  const setHost = (extra: Partial<SatelliteConnection> = {}) => act(async () => {
    useAnnexClientStore.setState({ satellites: [{
      id: 'host', fingerprint: 'host', alias: 'Studio', icon: 'computer', color: 'blue', state: 'connected',
      host: '', mainPort: 0, pairingPort: 0, snapshot: null, lastError: null, ...extra,
    }] });
    await vi.advanceTimersByTimeAsync(0);
  });
  const tellRemote = (from = 'host') => act(async () => { for (const listener of remote.listeners) listener(from); await vi.advanceTimersByTimeAsync(0); });
  const progress = (percent: number) => ({ status: 'completed' as const, computer: 'Studio', imports: [receipt({ progress: percent })] });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(rendererLog).mockClear();
  });

  describe('on this computer', () => {
    let listeners: Set<() => void>;
    const tell = () => act(async () => { for (const listener of listeners) listener(); await vi.advanceTimersByTimeAsync(0); });
    beforeEach(() => {
      listeners = new Set();
      vi.spyOn(window.clubhouse.project, 'onImportsChanged').mockImplementation((listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      });
    });

    it('reads once and on each change, with no periodic reads, active or idle', async () => {
      const listImports = vi.mocked(window.clubhouse.project.listImports);
      listImports.mockResolvedValue({ ok: true, value: [receipt()] });
      const view = render(<RepositoryImportsPanel machine={null} />);
      await wait(0);
      expect(screen.getByText('Import: fetching (12%)')).toBeInTheDocument();
      await wait(HOUR);
      expect(listImports).toHaveBeenCalledTimes(1);

      listImports.mockResolvedValue({ ok: true, value: [receipt({ progress: 75 })] });
      await tell();
      expect(screen.getByText('Import: fetching (75%)')).toBeInTheDocument();
      expect(listImports).toHaveBeenCalledTimes(2);

      listImports.mockResolvedValue({ ok: true, value: [receipt({ phase: 'completed' })] });
      await tell();
      expect(screen.getByText('Import: completed')).toBeInTheDocument();
      await wait(HOUR);
      expect(listImports).toHaveBeenCalledTimes(3);
      view.unmount();
      expect(listeners.size).toBe(0);
    });

    it('reads once more after a read that changes overtook, however many', async () => {
      const listImports = vi.mocked(window.clubhouse.project.listImports);
      let answer!: () => void;
      listImports.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ ok: true, value: [] }); }));
      listImports.mockResolvedValue({ ok: true, value: [receipt()] });
      render(<RepositoryImportsPanel machine={null} />);
      await wait(0);
      await tell();
      await tell();
      expect(listImports).toHaveBeenCalledTimes(1);
      await act(async () => { answer(); await vi.advanceTimersByTimeAsync(0); });
      expect(listImports).toHaveBeenCalledTimes(2);
      expect(screen.getByText('Import: fetching (12%)')).toBeInTheDocument();
      await wait(HOUR);
      expect(listImports).toHaveBeenCalledTimes(2);
    });

    it('tries a failed read again after a minute, and stops once one works', async () => {
      const listImports = vi.mocked(window.clubhouse.project.listImports);
      listImports.mockRejectedValueOnce(new Error('busy'));
      render(<RepositoryImportsPanel machine={null} />);
      await wait(59_999);
      expect(listImports).toHaveBeenCalledTimes(1);
      await wait(1);
      expect(listImports).toHaveBeenCalledTimes(2);
      await wait(HOUR);
      expect(listImports).toHaveBeenCalledTimes(2);
    });

    it('still logs an active import that goes 11 minutes without a change, once and without reading', async () => {
      const listImports = vi.mocked(window.clubhouse.project.listImports);
      listImports.mockResolvedValue({ ok: true, value: [receipt()] });
      render(<RepositoryImportsPanel machine={null} />);
      await wait(10 * 60_000);
      expect(rendererLog).not.toHaveBeenCalled();
      await wait(60_000);
      expect(rendererLog).toHaveBeenCalledExactlyOnceWith('core:project', 'warn', 'An active repository import has not changed for a long time');
      await wait(HOUR);
      expect(rendererLog).toHaveBeenCalledTimes(1);
      expect(listImports).toHaveBeenCalledTimes(1);
    });
  });

  it('reads another computer\'s once and when it says so, never on a timer', async () => {
    manage().mockResolvedValue(progress(12));
    await setHost({ importChangeEvents: true });
    render(<RepositoryImportsPanel machine="host" computer="Studio" />);
    await wait(HOUR);
    expect(manage()).toHaveBeenCalledTimes(1);
    manage().mockResolvedValue(progress(75));
    await tellRemote('another');
    expect(manage()).toHaveBeenCalledTimes(1);
    await tellRemote();
    expect(manage()).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Import: fetching (75%)')).toBeInTheDocument();
  });

  it.each([
    ['an older computer', {}],
    ['one that is away', { state: 'disconnected' as const, importChangeEvents: true }],
  ])('keeps the old schedule for %s', async (_name, host) => {
    manage().mockResolvedValue(progress(12));
    await setHost(host);
    render(<RepositoryImportsPanel machine="host" computer="Studio" />);
    await wait(0);
    expect(manage()).toHaveBeenCalledTimes(1);
    await wait(1_000);
    expect(manage()).toHaveBeenCalledTimes(2);
    await wait(5_000);
    expect(manage()).toHaveBeenCalledTimes(3);
    await wait(15_000);
    expect(manage()).toHaveBeenCalledTimes(4);
    expect(remote.listeners.size).toBe(0);
  });

  it('polls again while the computer is away, and reads once when it is back, keeping what it shows', async () => {
    manage().mockResolvedValue(progress(12));
    await setHost({ importChangeEvents: true });
    render(<RepositoryImportsPanel machine="host" computer="Studio" />);
    await wait(HOUR);
    expect(manage()).toHaveBeenCalledTimes(1);

    await setHost({ state: 'disconnected' });
    expect(screen.getByText('Import: fetching (12%)')).toBeInTheDocument();
    expect(manage()).toHaveBeenCalledTimes(2);
    await wait(5_000);
    expect(manage()).toHaveBeenCalledTimes(3);

    await setHost({ importChangeEvents: true });
    expect(manage()).toHaveBeenCalledTimes(4);
    await wait(HOUR);
    expect(manage()).toHaveBeenCalledTimes(4);
  });
});

describe('repository import launcher visibility', () => {
  it.each(['fetching', 'failed', 'partial', 'interrupted'] as const)('shows %s imports as a notice action', async (phase) => {
    vi.mocked(window.clubhouse.project.listImports).mockResolvedValue({ ok: true, value: [receipt({ phase })] });
    render(<RepositoryImports />);
    const button = await screen.findByTestId('repository-imports-open');
    expect(screen.getByTestId('repository-imports-notice')).toContainElement(button);
    expect(button).toHaveAttribute('data-kind', 'quiet');
    expect(screen.queryByTestId('repository-imports-bar')).not.toBeInTheDocument();
  });

  it.each(['completed', 'cancelled', null] as const)('hides the launcher for %s imports', async (phase) => {
    vi.mocked(window.clubhouse.project.listImports).mockResolvedValue({ ok: true, value: phase ? [receipt({ phase })] : [] });
    await act(async () => { render(<RepositoryImports />); });
    expect(screen.queryByTestId('repository-imports-open')).not.toBeInTheDocument();
  });

  it('keeps completed receipts in the Settings panel', async () => {
    vi.mocked(window.clubhouse.project.listImports).mockResolvedValue({ ok: true, value: [receipt({ phase: 'completed' })] });
    render(<RepositoryImportsPanel machine={null} />);
    expect(await screen.findByText('Import: completed')).toBeInTheDocument();
  });
});
