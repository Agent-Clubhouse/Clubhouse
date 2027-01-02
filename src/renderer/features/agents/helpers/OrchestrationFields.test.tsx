import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import {
  decideHelperAuto,
  resolveOrchestrationPolicy,
  type HelperAccessResolution,
  type OrchestrationPolicyConfig,
  type ResolvedOrchestrationPolicy,
} from '../../../../shared/orchestration-policy';
import {
  AccessSelect,
  AutoHelpersHelp,
  AutoHelpersToggle,
  CROSS_PROJECT_HELP,
  ControlSelect,
  DISPATCHER_HELP,
  HelperCountInput,
  usePolicyControls,
} from './OrchestrationFields';
import type { OrchestrationState } from './orchestration-hooks';

const PROJECT = path.join('/work', 'proj');

const baseAgent: Agent = {
  id: 'lead',
  projectId: 'p1',
  name: 'epic-lead',
  kind: 'durable',
  status: 'running',
  color: 'teal',
};

function makePolicy(
  config: OrchestrationPolicyConfig = {},
  auto?: { app: boolean; projectOff?: boolean },
): ResolvedOrchestrationPolicy {
  const resolved = resolveOrchestrationPolicy({ orchestrate: true, ...config });
  if (!auto) return resolved;
  return {
    ...resolved,
    autoEffective: decideHelperAuto({
      app: auto.app,
      projectOff: auto.projectOff ?? false,
      policy: resolved,
    }),
  };
}

function makeAccess(overrides: Partial<HelperAccessResolution> = {}): HelperAccessResolution {
  return {
    freeAgentMode: true,
    permissionMode: 'auto',
    level: 'auto',
    ceiling: 'auto',
    ceilingAccess: 'auto',
    clamped: false,
    ...overrides,
  };
}

function makeOrchState(overrides: Partial<OrchestrationState> = {}): OrchestrationState {
  return {
    policy: makePolicy({}, { app: true }),
    access: makeAccess(),
    globalCap: 10,
    saving: false,
    error: null,
    note: null,
    turnOff: null,
    setPolicy: vi.fn(async () => true),
    setOrchestrate: vi.fn(async () => {}),
    setHelperSwitch: vi.fn(async () => {}),
    finishTurnOff: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  window.clubhouse.agent.listDurable = vi.fn(async () => []) as never;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('help constants', () => {
  it('exports the expected Dispatcher and cross-project help text', () => {
    expect(DISPATCHER_HELP).toBe('Let the Dispatcher message this agent and get its reports.');
    expect(CROSS_PROJECT_HELP).toBe('Let this agent start helpers in other projects.');
  });
});

describe('AutoHelpersHelp', () => {
  it('renders live provider pick wording from getHelperRouting', async () => {
    window.clubhouse.app.getHelperRouting = vi.fn(async () => ({
      revision: 'r1',
      serverTime: '2026-11-01T00:00:00.000Z',
      labels: {},
      copilotAuto: true,
      providers: {
        'claude-code': { autoEligible: true, enabled: true, available: true },
        'codex-cli': { autoEligible: true, enabled: true, available: true },
        'copilot-cli': { autoEligible: true, enabled: true, available: true },
      },
      auto: { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } },
    })) as never;

    render(<AutoHelpersHelp />);

    await waitFor(() => {
      expect(
        screen.getByText(/Let Clubhouse pick between Claude Code and Codex for a helper/),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/with Copilot as a last resort\./)).toBeInTheDocument();
    expect(screen.getByText(/This balances plan use, not cost\./)).toBeInTheDocument();
  });

  it('shows nothing-to-pick copy when no providers are eligible, and keeps fallback on error', async () => {
    window.clubhouse.app.getHelperRouting = vi.fn(async () => ({
      revision: 'r1',
      serverTime: '2026-11-01T00:00:00.000Z',
      labels: {},
      providers: {},
      auto: { effective: false, source: 'default', scopes: { app: { value: false, editable: true } } },
    })) as never;

    const first = render(<AutoHelpersHelp />);
    await waitFor(() => {
      expect(screen.getByText(/but right now it has nothing to pick\./)).toBeInTheDocument();
    });
    first.unmount();

    window.clubhouse.app.getHelperRouting = vi.fn(async () => {
      throw new Error('offline');
    }) as never;

    await act(async () => {
      render(<AutoHelpersHelp />);
    });
    expect(
      screen.getByText(/Let Clubhouse pick the CLI for a helper, favoring the CLI that has used less of its plan limit\./),
    ).toBeInTheDocument();
  });
});

describe('AccessSelect', () => {
  it('lists all levels and disables levels above the live ceiling while running, except the saved value', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <AccessSelect
        id="acc"
        value="same"
        access={makeAccess({ ceiling: 'standard', ceilingAccess: 'ask', level: 'standard' })}
        running
        name="epic-lead"
        className="cls"
        onChange={onChange}
        testId="access-select"
      />,
    );

    const select = screen.getByTestId('access-select') as HTMLSelectElement;
    expect(within(select).getByRole('option', { name: 'Same as epic-lead' })).not.toBeDisabled();
    expect(within(select).getByRole('option', { name: 'Ask first' })).not.toBeDisabled();
    expect(within(select).getByRole('option', { name: 'Auto' })).toBeDisabled();
    expect(within(select).getByRole('option', { name: 'Full access' })).toBeDisabled();

    // Saved value above ceiling stays enabled while other levels above ceiling stay disabled
    rerender(
      <AccessSelect
        id="acc"
        value="bypass"
        access={makeAccess({ ceiling: 'standard', ceilingAccess: 'ask', level: 'standard' })}
        running
        name="epic-lead"
        className="cls"
        onChange={onChange}
        testId="access-select"
      />,
    );
    expect(within(select).getByRole('option', { name: 'Auto' })).toBeDisabled();
    expect(within(select).getByRole('option', { name: 'Full access' })).not.toBeDisabled();

    // When not running, no options are disabled by ceiling
    rerender(
      <AccessSelect
        id="acc"
        value="same"
        access={makeAccess({ ceiling: 'standard', ceilingAccess: 'ask', level: 'standard' })}
        running={false}
        name="epic-lead"
        className="cls"
        onChange={onChange}
        testId="access-select"
      />,
    );
    expect(within(select).getByRole('option', { name: 'Auto' })).not.toBeDisabled();
    expect(within(select).getByRole('option', { name: 'Full access' })).not.toBeDisabled();

    fireEvent.change(select, { target: { value: 'auto' } });
    expect(onChange).toHaveBeenCalledWith('auto');
  });
});

describe('ControlSelect', () => {
  it('renders every orchestration control option and forwards changes', () => {
    const onChange = vi.fn();
    render(
      <ControlSelect
        id="ctrl"
        value="hands-off"
        className="cls"
        onChange={onChange}
        testId="control-select"
      />,
    );

    const select = screen.getByTestId('control-select') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ['hands-off', 'Hands-off'],
      ['ask-before-start', 'Ask before starting'],
      ['ask-everything', 'Ask for everything'],
    ]);

    fireEvent.change(select, { target: { value: 'ask-everything' } });
    expect(onChange).toHaveBeenCalledWith('ask-everything');
  });
});

describe('HelperCountInput', () => {
  it('commits valid changed numbers on blur and Enter, and skips commit when unchanged', () => {
    const onCommit = vi.fn();
    const onError = vi.fn();
    const { rerender } = render(
      <HelperCountInput
        id="cnt"
        value={5}
        ceiling={8}
        className="cls"
        onCommit={onCommit}
        onError={onError}
        testId="count-input"
      />,
    );

    const input = screen.getByTestId('count-input') as HTMLInputElement;
    expect(input.value).toBe('5');

    // Unchanged blur clears error without committing
    fireEvent.blur(input);
    expect(onError).toHaveBeenCalledWith(null);
    expect(onCommit).not.toHaveBeenCalled();

    // Valid blur commits
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.blur(input);
    expect(onError).toHaveBeenLastCalledWith(null);
    expect(onCommit).toHaveBeenCalledWith(3);

    // Valid Enter commits
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenLastCalledWith(8);

    // External prop update syncs the draft value
    rerender(
      <HelperCountInput
        id="cnt"
        value={6}
        ceiling={8}
        className="cls"
        onCommit={onCommit}
        onError={onError}
        testId="count-input"
      />,
    );
    expect(input.value).toBe('6');
  });

  it('reports validation errors for invalid counts and reverts draft on Escape', () => {
    const onCommit = vi.fn();
    const onError = vi.fn();
    render(
      <HelperCountInput
        id="cnt"
        value={4}
        ceiling={8}
        className="cls"
        onCommit={onCommit}
        onError={onError}
        testId="count-input"
      />,
    );

    const input = screen.getByTestId('count-input') as HTMLInputElement;

    for (const bad of ['0', '-2', '9', '2.5', '']) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.blur(input);
      expect(onError).toHaveBeenLastCalledWith('Enter a whole number from 1 to 8.');
    }
    expect(onCommit).not.toHaveBeenCalled();

    // Escape restores saved value and clears error when draft differs
    fireEvent.change(input, { target: { value: '99' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('4');
    expect(onError).toHaveBeenLastCalledWith(null);

    // Escape when draft already matches saved value is a no-op
    onError.mockClear();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('AutoHelpersToggle edge cases', () => {
  it('defaults to unchecked when autoEffective is absent and forwards switch clicks', () => {
    const onChange = vi.fn();
    render(
      <AutoHelpersToggle
        policy={makePolicy()}
        name="epic-lead"
        onChange={onChange}
      />,
    );

    const sw = screen.getByRole('switch', { name: 'Let Clubhouse pick the provider for epic-lead’s helpers' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);

    // Pinning while effective is false passes false
    fireEvent.click(screen.getByRole('button', { name: 'Set on this agent' }));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('disables both toggle and override button when disabled is true', () => {
    const onChange = vi.fn();
    render(
      <AutoHelpersToggle
        policy={makePolicy({}, { app: true })}
        name="epic-lead"
        disabled
        onChange={onChange}
        testId="auto"
      />,
    );

    expect(screen.getByTestId('auto')).toBeDisabled();
    expect(screen.getByTestId('auto-override')).toBeDisabled();
  });
});

describe('usePolicyControls', () => {
  function ControlsHarness({
    agent = baseAgent,
    projectPath = PROJECT,
    orch,
  }: {
    agent?: Agent;
    projectPath?: string | null;
    orch: OrchestrationState;
  }) {
    const controls = usePolicyControls({
      agent,
      projectPath: projectPath ?? undefined,
      orch,
      testId: 'orch',
      selectClass: 'sel',
      countClass: 'cnt',
    });

    return (
      <div>
        <span data-testid="ceiling">{controls.ceiling}</span>
        <span data-testid="running">{String(controls.running)}</span>
        <span data-testid="access-help">{controls.accessHelp}</span>
        {controls.countError && <span data-testid="count-error">{controls.countError}</span>}
        {controls.fields ? (
          <div data-testid="fields">
            {controls.fields.access}
            {controls.fields.control}
            {controls.fields.count}
            {controls.fields.crossProject}
            {controls.fields.auto}
          </div>
        ) : (
          <span data-testid="no-fields">loading</span>
        )}
        {controls.turnOffDialog}
      </div>
    );
  }

  it('returns null fields while policy is null and clamps globalCap into ceiling', () => {
    render(<ControlsHarness orch={makeOrchState({ policy: null, globalCap: 250, access: null })} />);
    expect(screen.getByTestId('no-fields')).toBeInTheDocument();
    expect(screen.getByTestId('ceiling')).toHaveTextContent('100');
    expect(screen.getByTestId('running')).toHaveTextContent('true');
    expect(screen.getByTestId('access-help')).toHaveTextContent('Never more than epic-lead’s level when a helper starts.');
  });

  it('disables all fields when orchestration is off or saving is true', () => {
    const { rerender } = render(
      <ControlsHarness orch={makeOrchState({ policy: makePolicy({ orchestrate: false }, { app: true }) })} />,
    );
    expect(screen.getByTestId('orch-access')).toBeDisabled();
    expect(screen.getByTestId('orch-control')).toBeDisabled();
    expect(screen.getByTestId('orch-max-helpers')).toBeDisabled();
    expect(screen.getByTestId('orch-cross-project')).toBeDisabled();
    expect(screen.getByTestId('orch-auto-helpers')).toBeDisabled();

    rerender(<ControlsHarness orch={makeOrchState({ saving: true })} />);
    expect(screen.getByTestId('orch-access')).toBeDisabled();
    expect(screen.getByTestId('orch-control')).toBeDisabled();
    expect(screen.getByTestId('orch-max-helpers')).toBeDisabled();
    expect(screen.getByTestId('orch-cross-project')).toBeDisabled();
    expect(screen.getByTestId('orch-auto-helpers')).toBeDisabled();
  });

  it('wires every field change to orch setters and surfaces count validation errors', () => {
    const orch = makeOrchState({
      globalCap: 6,
      access: makeAccess({ ceiling: 'standard', ceilingAccess: 'ask', level: 'standard', clamped: true }),
    });
    render(<ControlsHarness orch={orch} />);

    expect(screen.getByTestId('access-help')).toHaveTextContent(
      'epic-lead runs at Ask first now, so helpers get Ask first.',
    );

    fireEvent.change(screen.getByTestId('orch-access'), { target: { value: 'standard' } });
    expect(orch.setPolicy).toHaveBeenCalledWith({ access: 'standard' });

    fireEvent.change(screen.getByTestId('orch-control'), { target: { value: 'ask-before-start' } });
    expect(orch.setPolicy).toHaveBeenCalledWith({ control: 'ask-before-start' });

    const countInput = screen.getByTestId('orch-max-helpers');
    fireEvent.change(countInput, { target: { value: '9' } });
    fireEvent.blur(countInput);
    expect(screen.getByTestId('count-error')).toHaveTextContent('Enter a whole number from 1 to 6.');

    fireEvent.change(countInput, { target: { value: '4' } });
    fireEvent.blur(countInput);
    expect(screen.queryByTestId('count-error')).not.toBeInTheDocument();
    expect(orch.setPolicy).toHaveBeenCalledWith({ maxHelpers: 4 });

    fireEvent.click(screen.getByTestId('orch-cross-project'));
    expect(orch.setHelperSwitch).toHaveBeenCalledWith({ crossProjectHelpers: true });

    fireEvent.click(screen.getByTestId('orch-auto-helpers'));
    expect(orch.setHelperSwitch).toHaveBeenCalledWith({ autoHelpers: false });
  });

  it('renders TurnOffOrchestrationDialog only when both turnOff and projectPath are present', async () => {
    const orch = makeOrchState({
      turnOff: { helperIds: ['h1'], projects: [{ projectPath: PROJECT, helperIds: ['h1'] }] },
    });

    const { rerender } = render(<ControlsHarness projectPath={null} orch={orch} />);
    expect(screen.queryByTestId('turn-off-orchestration')).not.toBeInTheDocument();

    await act(async () => {
      rerender(<ControlsHarness projectPath={PROJECT} orch={orch} />);
    });
    expect(screen.getByTestId('turn-off-orchestration')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-cancel'));
    });
    expect(orch.finishTurnOff).toHaveBeenCalledWith();
  });
});
