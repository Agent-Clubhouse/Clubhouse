import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import type { ManagedAgentSetup } from '../../../../shared/managed-agents-types';
import type { Agent, DurableAgentConfig } from '../../../../shared/types';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { AgentGeneralPage, AgentManagedSettings, AgentRuntimeFields } from './agentSections';
import type { AgentCli } from './useAgentCli';
import type { AgentIdentitySettings } from './useAgentIdentity';
import type { ManagedSetupSettings } from './useManagedSetup';
import type { RuntimeSettings } from './useRuntimeSettings';

const CLAUDE_INFO = { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC' } as NonNullable<AgentCli['info']>;
const CODEX_INFO = { id: 'codex-cli', displayName: 'Codex', shortName: 'CX' } as NonNullable<AgentCli['info']>;

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'agent-1',
    projectId: 'proj-1',
    name: 'bold-falcon',
    kind: 'durable',
    status: 'sleeping',
    color: 'indigo',
    ...overrides,
  };
}

function makeCli(overrides: Partial<AgentCli> = {}): AgentCli {
  return {
    id: 'claude-code',
    info: CLAUDE_INFO,
    name: 'Claude Code',
    permissionsSupported: true,
    options: [CLAUDE_INFO, CODEX_INFO],
    availability: {},
    models: [{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }],
    modelsLoading: false,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<RuntimeSettings> = {}): RuntimeSettings {
  return {
    requestCliChange: vi.fn(),
    cliChangeDialog: null,
    locked: false,
    savedModel: 'sonnet',
    modelChoice: 'sonnet',
    customModel: '',
    chooseModel: vi.fn(),
    editCustomModel: vi.fn(),
    saveCustomModel: vi.fn(),
    contextOptions: null,
    contextWindow: undefined,
    contextWindowNotice: undefined,
    chooseContextWindow: vi.fn(),
    viewOffered: false,
    view: '',
    viewReady: true,
    viewLoadFailed: false,
    reloadView: vi.fn(),
    chooseView: vi.fn(),
    access: 'ask',
    accessRuntime: undefined,
    chooseAccess: vi.fn(),
    executionPolicy: {},
    changeExecutionPolicy: vi.fn(),
    autoRouting: null,
    lastAutoSwitch: null,
    autoRoutingRead: 'ok',
    reloadAutoRouting: vi.fn(),
    saveAutoRouting: vi.fn(),
    persona: '',
    modelStatus: undefined,
    contextWindowStatus: undefined,
    viewStatus: undefined,
    accessStatus: undefined,
    executionPolicyStatus: undefined,
    ...overrides,
  };
}

function makeIdentity(overrides: Partial<AgentIdentitySettings> = {}): AgentIdentitySettings {
  return {
    name: 'bold-falcon',
    editName: vi.fn(),
    confirmName: vi.fn(),
    nameKeyDown: vi.fn(),
    chooseColor: vi.fn(),
    iconDataUrl: undefined as never,
    pickImage: vi.fn(),
    removeImage: vi.fn(),
    emojiPickerOpen: false,
    toggleEmojiPicker: vi.fn(),
    closeEmojiPicker: vi.fn(),
    chooseEmoji: vi.fn(),
    removeEmoji: vi.fn(),
    cropImageDataUrl: null,
    confirmCrop: vi.fn(),
    cancelCrop: vi.fn(),
    nameStatus: undefined,
    colorStatus: undefined,
    iconStatus: undefined,
    ...overrides,
  };
}

function makeManaged(overrides: Partial<ManagedSetupSettings> = {}): ManagedSetupSettings {
  return {
    setup: null,
    isManaged: false,
    loadedFor: 'agent-1',
    clubhouseFeatures: true,
    setClubhouseFeatures: vi.fn(),
    builderAgent: { projectPath: '/repo', agentId: 'agent-1', agentName: 'bold-falcon' },
    builderTarget: { kind: 'agent', agent: { projectPath: '/repo', agentId: 'agent-1', agentName: 'bold-falcon' } },
    ...overrides,
  };
}

const SAMPLE_SETUP: ManagedAgentSetup = {
  version: 2,
  blocks: [],
  skills: [],
  mcps: [],
};

const SAMPLE_CONFIG: DurableAgentConfig = {
  id: 'agent-1',
  name: 'bold-falcon',
  color: 'indigo',
  createdAt: '2026-12-01T00:00:00.000Z',
  effort: 'high',
  isolateMcps: true,
};

beforeEach(() => {
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => SAMPLE_CONFIG);
  window.clubhouse.managed.modelEfforts = vi.fn(async () => ({ ok: true as const, value: { sonnet: ['low', 'medium', 'high'] } }));
  window.clubhouse.managed.applySettings = vi.fn(async () => ({ ok: true as const, value: undefined }));
  window.clubhouse.managed.listTemplates = vi.fn(async () => ({ ok: true as const, value: [] }));
  window.clubhouse.chat.retryHandshake = vi.fn(async () => ({ status: 'passed' as const, message: 'Handshake succeeded.' }));
});

afterEach(() => {
  cleanup();
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  vi.restoreAllMocks();
});

describe('AgentRuntimeFields', () => {
  it('shows Auto provider routing, Effort (when managed), and HandshakeRetry (when viewOffered) for a local durable agent', async () => {
    const runtime = makeRuntime({ viewOffered: true, view: 'chat' });

    render(
      <AgentRuntimeFields
        agent={makeAgent()}
        projectPath="/repo"
        cli={makeCli()}
        runtime={runtime}
        managed
        session={undefined}
      />,
    );

    expect(await screen.findByTestId('agent-settings-effort')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry handshake' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Auto provider routing' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Auto provider routing' })).toBeInTheDocument();

    // Toggling Auto provider routing delegates to runtime.saveAutoRouting.
    fireEvent.click(screen.getByRole('switch', { name: 'Auto provider routing' }));
    await waitFor(() => expect(runtime.saveAutoRouting).toHaveBeenCalledTimes(1));
  });

  it('omits Effort when unmanaged and omits HandshakeRetry when viewOffered is false', () => {
    render(
      <AgentRuntimeFields
        agent={makeAgent()}
        projectPath="/repo"
        cli={makeCli()}
        runtime={makeRuntime({ viewOffered: false })}
        managed={false}
        session={undefined}
      />,
    );

    expect(screen.queryByTestId('agent-settings-effort')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry handshake' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Auto provider routing' })).toBeInTheDocument();
  });

  it('omits Effort, HandshakeRetry, and Auto provider routing when projectPath is undefined', () => {
    render(
      <AgentRuntimeFields
        agent={makeAgent()}
        projectPath={undefined}
        cli={makeCli()}
        runtime={makeRuntime({ viewOffered: true, view: 'chat' })}
        managed
        session={undefined}
      />,
    );

    expect(screen.queryByTestId('agent-settings-effort')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry handshake' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Auto provider routing' })).toBeNull();
  });

  it('hides Auto provider routing for helper agents (parentAgentId set)', () => {
    render(
      <AgentRuntimeFields
        agent={makeAgent({ parentAgentId: 'orchestrator-1' })}
        projectPath="/repo"
        cli={makeCli()}
        runtime={makeRuntime()}
        managed={false}
        session={undefined}
      />,
    );

    expect(screen.queryByRole('heading', { name: 'Auto provider routing' })).toBeNull();
    expect(screen.getByLabelText('Model')).toBeInTheDocument();
  });

  it.each([
    {
      label: 'DISPATCHER_PROJECT_ID',
      agent: makeAgent({ id: 'disp-1', projectId: DISPATCHER_PROJECT_ID }),
      storeState: DISPATCHER_OFF,
    },
    {
      label: 'chatAgentId in dispatcherStore',
      agent: makeAgent({ id: 'disp-chat', projectId: 'proj-1' }),
      storeState: { ...DISPATCHER_OFF, enabled: true, chatAgentId: 'disp-chat', agentId: 'disp-work' },
    },
    {
      label: 'work agentId in dispatcherStore',
      agent: makeAgent({ id: 'disp-work', projectId: 'proj-1' }),
      storeState: { ...DISPATCHER_OFF, enabled: true, chatAgentId: 'disp-chat', agentId: 'disp-work' },
    },
  ])('hides Auto provider routing for Dispatcher agents identified by $label', ({ agent, storeState }) => {
    useDispatcherStore.getState().setState(storeState);

    render(
      <AgentRuntimeFields
        agent={agent}
        projectPath="/repo"
        cli={makeCli()}
        runtime={makeRuntime()}
        managed={false}
        session={undefined}
      />,
    );

    expect(screen.queryByRole('heading', { name: 'Auto provider routing' })).toBeNull();
  });

  it('passes running status and session info through to RuntimeFields', () => {
    render(
      <AgentRuntimeFields
        agent={makeAgent({ status: 'running' })}
        projectPath="/repo"
        cli={makeCli()}
        runtime={makeRuntime({ locked: true })}
        managed={false}
        session={{ level: 'auto' }}
      />,
    );

    expect(screen.getByLabelText('Model')).toBeDisabled();
    expect(screen.getByText(/^Current session:/)).toBeInTheDocument();
  });
});

describe('AgentGeneralPage', () => {
  it('places runtimeFields on General for unmanaged agents and shows legacy persona text', async () => {
    render(
      <AgentGeneralPage
        agent={makeAgent()}
        projectPath="/repo"
        identity={makeIdentity()}
        managed={makeManaged({ isManaged: false, setup: null })}
        persona="qa"
        runtimeFields={<div data-testid="runtime-slot">Runtime controls</div>}
      />,
    );

    await waitFor(() => expect(window.clubhouse.managed.listTemplates).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('runtime-slot')).toBeInTheDocument();
    expect(screen.getByTestId('managed-general-off')).toBeInTheDocument();
    expect(screen.getByTestId('managed-general-legacy')).toHaveTextContent(
      'bold-falcon uses the Quality Assurance persona. Switch to managed keeps what it has now.',
    );
  });

  it('omits runtimeFields from General for managed agents and clears legacy persona notice', async () => {
    render(
      <AgentGeneralPage
        agent={makeAgent()}
        projectPath="/repo"
        identity={makeIdentity()}
        managed={makeManaged({ isManaged: true, setup: SAMPLE_SETUP })}
        persona="qa"
        runtimeFields={<div data-testid="runtime-slot">Runtime controls</div>}
      />,
    );

    await waitFor(() => expect(window.clubhouse.managed.listTemplates).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('runtime-slot')).toBeNull();
    expect(screen.getByTestId('managed-general-on')).toBeInTheDocument();
    expect(screen.queryByTestId('managed-general-legacy')).toBeNull();
  });

  it('suppresses legacy persona notice for Dispatcher agents and reacts to dispatcherStore updates', async () => {
    const agent = makeAgent({ id: 'disp-chat', projectId: 'proj-1' });
    render(
      <AgentGeneralPage
        agent={agent}
        projectPath="/repo"
        identity={makeIdentity()}
        managed={makeManaged({ isManaged: false, setup: null })}
        persona="researcher"
        runtimeFields={null}
      />,
    );

    await waitFor(() => expect(window.clubhouse.managed.listTemplates).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('managed-general-legacy')).toHaveTextContent('bold-falcon uses the Researcher persona.');

    act(() => {
      useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, chatAgentId: 'disp-chat', agentId: 'disp-work' });
    });
    expect(screen.queryByTestId('managed-general-legacy')).toBeNull();
  });

  it('omits ManagedGeneralSection when projectPath is undefined and locks identity while running', () => {
    render(
      <AgentGeneralPage
        agent={makeAgent({ status: 'running' })}
        projectPath={undefined}
        identity={makeIdentity()}
        managed={makeManaged({ isManaged: false, setup: null })}
        persona="qa"
        runtimeFields={<div data-testid="runtime-slot">Runtime controls</div>}
      />,
    );

    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByTestId('runtime-slot')).toBeInTheDocument();
    expect(screen.queryByTestId('managed-general-off')).toBeNull();
    expect(screen.queryByTestId('managed-general-on')).toBeNull();
  });
});

describe('AgentManagedSettings', () => {
  it('renders runtimeFields, Isolate MCPs, Sleep heading + Auto-sleep, and helpers in order and wires saves', async () => {
    render(
      <AgentManagedSettings
        agentId="agent-1"
        projectPath="/repo"
        runtimeFields={<div data-testid="managed-runtime-slot">Runtime block</div>}
        helpers={<div data-testid="managed-helpers-slot">Helpers block</div>}
      />,
    );

    const runtimeSlot = screen.getByTestId('managed-runtime-slot');
    const isolateField = screen.getByTestId('isolate-mcps-field');
    const sleepHeading = screen.getByRole('heading', { name: 'Sleep' });
    const idleSleepField = screen.getByTestId('agent-settings-idle-sleep');
    const helpersSlot = screen.getByTestId('managed-helpers-slot');

    // Verify exact DOM section ordering.
    expect(runtimeSlot.compareDocumentPosition(isolateField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(isolateField.compareDocumentPosition(sleepHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sleepHeading.compareDocumentPosition(idleSleepField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(idleSleepField.compareDocumentPosition(helpersSlot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Config loads from the passed projectPath and agentId, enabling Isolate MCPs and Auto-sleep controls.
    const isolateSwitch = screen.getByRole('switch', { name: 'Isolate MCPs' });
    await waitFor(() => expect(isolateSwitch).toBeEnabled());
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/repo', 'agent-1');

    fireEvent.click(isolateSwitch);
    await waitFor(() => expect(window.clubhouse.managed.applySettings).toHaveBeenCalledWith('/repo', 'agent-1', { isolateMcps: false }));
  });
});
