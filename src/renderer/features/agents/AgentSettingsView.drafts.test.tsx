/**
 * The save-bar rows write, read back and compare. Unless that confirms it, the
 * edit stays, the saved value is left alone and a line says so (#4352).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, DurableConfigUpdates, QuickAgentDefaults } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useToastStore } from '../../stores/toastStore';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { AgentSettingsView } from './AgentSettingsView';
import { applyUpdates } from './details/useDurableConfig';
import { SAVE_DRAFT_UNCONFIRMED } from './settings/confirmedWrite';

vi.mock('./helpers/AgentHelpersSettings', () => ({ AgentHelpersSettings: () => null }));
vi.mock('./AgentGrantsSettings', () => ({ AgentGrantsSettings: () => null }));
vi.mock('./CliConfigScopesSection', () => ({ CliConfigScopesSection: () => null }));
vi.mock('./AgentConfigRecoveryNotice', () => ({ AgentConfigRecoveryNotice: () => null }));
vi.mock('../actions/AgentActionsPage', () => ({ AgentActionsPage: () => null }));
vi.mock('../managed/ManagedGeneralSection', () => ({ ManagedGeneralSection: () => null }));
vi.mock('./McpJsonSection', () => ({ McpJsonSection: () => null }));
vi.mock('./CodexMcpSection', () => ({ CodexMcpSection: () => null }));
vi.mock('./SkillsSection', () => ({ SkillsSection: () => null }));
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: () => null }));

const agent: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'sleeping', color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon', model: 'sonnet',
};

/** What main and the files hold. Writes change them, reads copy them. */
let config: { id: string; quickAgentDefaults?: QuickAgentDefaults };
let rules: { allow?: string[]; deny?: string[] };
let instructions: string;
let managedChanged: Array<() => void> = [];

const writes = {
  quick: () => vi.mocked(window.clubhouse.agent.updateDurableConfig),
  permissions: () => vi.mocked(window.clubhouse.agentSettings.savePermissions),
  instructions: () => vi.mocked(window.clubhouse.agentSettings.saveInstructions),
};

/** A pre-existing gate: entry never waits for settlement, and cleanup joins every started operation. */
function heldReadsOrWrites() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const operations: Promise<unknown>[] = [];
  return {
    start<T>(work: () => T) {
      const operation = held.then(work);
      operations.push(operation);
      return operation;
    },
    entered: () => { expect(operations.length).toBeGreaterThan(0); },
    releaseAndJoin: async () => {
      await act(async () => {
        release();
        await Promise.allSettled([held, ...operations]);
      });
    },
  };
}

async function open(shown: Partial<Agent> = {}, ready = () => { expect(prompt()).toBeInTheDocument(); }) {
  useAgentStore.setState({ agents: { [agent.id]: { ...agent, ...shown } }, agentSettingsOpenFor: agent.id, agentIcons: {} });
  const view = render(<AgentSettingsView agent={{ ...agent, ...shown }} />);
  await waitFor(() => {
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/project', agent.id);
    expect(editor()).toHaveValue(instructions);
    expect(allow()).toHaveValue((rules.allow ?? []).join('\n'));
    expect(within(screen.getByLabelText('Model', { selector: '#agent-settings-model' })).getByRole('option', { name: 'Opus' })).toBeInTheDocument();
    ready();
  });
  return view;
}

const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const editor = () => screen.getByLabelText('Instructions');
const allow = () => screen.getByLabelText('Allowed tools, one per line', { selector: '#agent-settings-perm-allow' });
const prompt = () => screen.getByLabelText('Extra instructions');
const quickModel = () => screen.getByLabelText('Model', { selector: '#agent-settings-qad-model' });
const quickAccess = () => screen.getByLabelText('Quick agent access');
const bar = () => screen.queryByTestId('agent-settings-save-bar');
const writeCount = () => Object.values(writes).reduce((count, write) => count + write().mock.calls.length, 0);
const saveSettled = () => waitFor(() => expect(screen.queryByRole('button', { name: 'Saving…' })).not.toBeInTheDocument());
const press = async (name: 'Save' | 'Discard' | 'Read defaults again', pending?: () => void) => {
  const writtenBefore = writeCount();
  const readBefore = vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  if (name === 'Save') {
    await waitFor(() => expect(writeCount()).toBeGreaterThan(writtenBefore));
    if (pending) {
      await waitFor(pending);
      expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    } else await saveSettled();
  } else if (name === 'Discard') {
    await waitFor(() => expect(bar()).not.toBeInTheDocument());
  } else {
    await waitFor(() => {
      expect(vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length).toBeGreaterThan(readBefore);
      expect(prompt()).toBeInTheDocument();
    });
  }
};
const reload = async (ready: () => void) => {
  const reads = [window.clubhouse.agent.getDurableConfig, window.clubhouse.agentSettings.readInstructions, window.clubhouse.agentSettings.readPermissions];
  const before = reads.map((read) => vi.mocked(read).mock.calls.length);
  await act(async () => { fireEvent.click(screen.getByTestId('agent-settings-reload')); });
  await waitFor(() => {
    reads.forEach((read, index) => expect(vi.mocked(read).mock.calls.length).toBeGreaterThan(before[index]));
    ready();
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  managedChanged = [];
  config = { id: 'agent-1', quickAgentDefaults: { systemPrompt: 'Saved prompt', allowedTools: ['Edit'], defaultModel: 'sonnet' } };
  rules = { allow: ['Read(**)'] };
  instructions = 'Saved instructions';
  useChromeFlagStore.setState({ enabled: false });
  useToastStore.setState({ toasts: [] });
  useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }], activeProjectId: 'proj-1' });
  useOrchestratorStore.setState({
    availability: {}, enabled: ['claude-code'],
    allOrchestrators: [{
      id: 'claude-code', displayName: 'Claude Code', shortName: 'CC',
      capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
    } as never],
  });
  window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => structuredClone(config) as never);
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_path, _id, updates) => {
    config = applyUpdates(config as never, updates as DurableConfigUpdates) as unknown as typeof config;
  });
  window.clubhouse.agent.getModelOptions = vi.fn().mockResolvedValue([{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }]);
  window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue({ configurable: false, state: 'unsupported', label: 'Context', reason: 'No context setting.' });
  window.clubhouse.agentSettings.readInstructions = vi.fn(async () => ({ text: instructions, token: 'a'.repeat(64) }));
  window.clubhouse.agentSettings.saveInstructions = vi.fn(async (_token, text) => { instructions = text; return { status: 'saved' as const, view: { text, token: 'b'.repeat(64) } }; });
  window.clubhouse.agentSettings.readPermissions = vi.fn(async () => structuredClone(rules));
  window.clubhouse.agentSettings.savePermissions = vi.fn(async (_path, written) => { rules = structuredClone(written); });
  window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue([]);
  vi.spyOn(window.clubhouse.managed, 'onChanged').mockImplementation((callback) => {
    const listener = () => callback({} as never);
    managedChanged.push(listener);
    return () => { managedChanged = managedChanged.filter((l) => l !== listener); };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useChromeFlagStore.setState({ enabled: true });
});

interface Row {
  row: string;
  write: keyof typeof writes;
  edit: () => void;
  /** The control still holds the edit. */
  kept: () => void;
  /** The control holds what was saved before the edit. */
  before: () => void;
  saved: () => unknown;
  savedBefore: unknown;
  savedAfter: unknown;
  /** Instructions keep their own lines: a failed save uses up the read, so "save again" would not be true. */
  refused: string | RegExp;
  unconfirmed: string | RegExp;
}

const quickBefore: QuickAgentDefaults = { systemPrompt: 'Saved prompt', allowedTools: ['Edit'], defaultModel: 'sonnet' };
const quick = { write: 'quick' as const, saved: () => config.quickAgentDefaults, savedBefore: quickBefore, refused: SAVE_DRAFT_UNCONFIRMED, unconfirmed: SAVE_DRAFT_UNCONFIRMED };

const rows: Row[] = [
  {
    row: 'instructions', write: 'instructions',
    edit: () => change(editor(), 'New instructions'),
    kept: () => expect(editor()).toHaveValue('New instructions'),
    before: () => expect(editor()).toHaveValue('Saved instructions'),
    saved: () => instructions, savedBefore: 'Saved instructions', savedAfter: 'New instructions',
    refused: /outcome is unknown\. Your draft is still here/, unconfirmed: /outcome is unknown\. Your draft is still here/,
  },
  {
    row: 'permissions', write: 'permissions',
    edit: () => change(allow(), 'Edit(**)'),
    kept: () => expect(allow()).toHaveValue('Edit(**)'),
    before: () => expect(allow()).toHaveValue('Read(**)'),
    saved: () => rules, savedBefore: { allow: ['Read(**)'] }, savedAfter: { allow: ['Edit(**)'] },
    refused: SAVE_DRAFT_UNCONFIRMED, unconfirmed: SAVE_DRAFT_UNCONFIRMED,
  },
  {
    row: 'quick prompt', ...quick,
    edit: () => change(prompt(), 'New prompt'),
    kept: () => expect(prompt()).toHaveValue('New prompt'),
    before: () => expect(prompt()).toHaveValue('Saved prompt'),
    savedAfter: { ...quickBefore, systemPrompt: 'New prompt' },
  },
  {
    row: 'quick model', ...quick,
    edit: () => change(quickModel(), 'opus'),
    kept: () => expect(quickModel()).toHaveValue('opus'),
    before: () => expect(quickModel()).toHaveValue('sonnet'),
    savedAfter: { ...quickBefore, defaultModel: 'opus' },
  },
  {
    row: 'quick custom model', ...quick,
    edit: () => { change(quickModel(), 'custom'); change(screen.getByLabelText('Custom quick agent model'), 'my-model'); },
    kept: () => expect(screen.getByLabelText('Custom quick agent model')).toHaveValue('my-model'),
    before: () => { expect(quickModel()).toHaveValue('sonnet'); expect(screen.queryByLabelText('Custom quick agent model')).not.toBeInTheDocument(); },
    savedAfter: { ...quickBefore, defaultModel: 'my-model' },
  },
  {
    row: 'quick access', ...quick,
    edit: () => change(quickAccess(), 'full_access'),
    kept: () => expect(quickAccess()).toHaveValue('full_access'),
    before: () => expect(quickAccess()).toHaveValue('ask'),
    savedAfter: { ...quickBefore, access: 'full_access', freeAgentMode: true },
  },
];

describe('a save-bar save (#4352)', () => {
  it.each(rows)('$row: a confirmed write leaves nothing unsaved', async ({ edit, kept, saved, savedAfter }) => {
    await open();
    edit();
    await press('Save');
    expect(saved()).toEqual(savedAfter);
    kept();
    expect(bar()).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(rows)('$row: a refused write keeps the edit, leaves the saved value and says so', async ({ write, edit, kept, before, saved, savedBefore, refused }) => {
    await open();
    writes[write]().mockImplementation((async () => { throw new Error('synthetic refusal'); }) as never);
    edit();
    await press('Save');
    kept();
    expect(saved()).toEqual(savedBefore);
    expect(screen.getByRole('alert')).toHaveTextContent(refused);
    expect(bar()).toBeInTheDocument();
    expect(useToastStore.getState().toasts).toHaveLength(1);
    await press('Discard');
    before();
    expect(bar()).not.toBeInTheDocument();
  });

  it.each(rows)('$row: a write the read-back doesn’t show keeps the edit and says so', async ({ write, edit, kept, saved, savedBefore, unconfirmed }) => {
    await open();
    writes[write]().mockImplementation((async () => (write === 'instructions' ? { status: 'saved', view: { text: 'Something else', token: 'c'.repeat(64) } } : undefined)) as never);
    edit();
    await press('Save');
    kept();
    expect(saved()).toEqual(savedBefore);
    expect(screen.getByRole('alert')).toHaveTextContent(unconfirmed);
    expect(bar()).toBeInTheDocument();
  });

  it.each(rows.filter((row) => row.write !== 'instructions'))('$row: a retry that is confirmed clears the line', async ({ write, edit, saved, savedAfter }) => {
    await open();
    writes[write]().mockImplementationOnce((async () => { throw new Error('synthetic refusal'); }) as never);
    edit();
    await press('Save');
    await press('Save');
    expect(saved()).toEqual(savedAfter);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(bar()).not.toBeInTheDocument();
  });

  it('says so when the read-back itself fails', async () => {
    await open();
    change(allow(), 'Edit(**)');
    vi.mocked(window.clubhouse.agentSettings.readPermissions).mockRejectedValueOnce(new Error('read failed'));
    await press('Save');
    expect(screen.getByRole('alert')).toHaveTextContent(SAVE_DRAFT_UNCONFIRMED);
    expect(allow()).toHaveValue('Edit(**)');
  });

  it('keeps an edit made while a save is out', async () => {
    const held = heldReadsOrWrites();
    let cleanupFailure: { error: unknown } | undefined;
    let settlementChecked = false;
    try {
      writes.permissions().mockImplementationOnce((_path, written) => held.start(() => { rules = written; }));
      await open();
      change(allow(), 'Edit(**)');
      await press('Save', held.entered);
      change(allow(), 'Write(**)');
      await held.releaseAndJoin();
      settlementChecked = true;
      await saveSettled();
      expect(allow()).toHaveValue('Write(**)');
      expect(bar()).toHaveTextContent('permissions');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await press('Discard');
      expect(allow()).toHaveValue('Edit(**)');
      expect(bar()).not.toBeInTheDocument();
    } finally {
      try {
        await held.releaseAndJoin();
        if (!settlementChecked) {
          settlementChecked = true;
          await saveSettled();
        }
      } catch (cleanupError) {
        cleanupFailure = { error: cleanupError };
      }
    }
    // Body exceptions propagate through finally unchanged, even undefined/null.
    if (cleanupFailure) throw cleanupFailure.error;
  });
});

describe('what counts as unsaved (#4352)', () => {
  it.each(rows)('$row: typing and putting it back leaves no save bar', async ({ row, edit }) => {
    await open();
    edit();
    expect(bar()).toBeInTheDocument();
    if (row === 'instructions') change(editor(), 'Saved instructions');
    if (row === 'permissions') change(allow(), 'Read(**)');
    if (row === 'quick prompt') change(prompt(), 'Saved prompt');
    if (row === 'quick model' || row === 'quick custom model') change(quickModel(), 'sonnet');
    // A level can be picked back only where one was saved.
    if (row === 'quick access') await press('Discard');
    expect(bar()).not.toBeInTheDocument();
  });

  it('keeps a typed custom model when the list is chosen and Custom chosen again', async () => {
    config.quickAgentDefaults = { defaultModel: 'exotic-model' };
    await open();
    expect(quickModel()).toHaveValue('custom');
    change(quickModel(), 'opus');
    change(quickModel(), 'custom');
    expect(screen.getByLabelText('Custom quick agent model')).toHaveValue('exotic-model');
    expect(bar()).not.toBeInTheDocument();
  });

  it('keeps edits through a Reload until the new read arrives, then shows what is saved', async () => {
    await open();
    change(prompt(), 'Typed');
    const held = heldReadsOrWrites();
    try {
      vi.mocked(window.clubhouse.agent.getDurableConfig).mockImplementation(() => held.start(() => structuredClone(config) as never));
      await reload(held.entered);
      expect(prompt()).toHaveValue('Typed');
      expect(bar()).toBeInTheDocument();
      await held.releaseAndJoin();
      await waitFor(() => {
        expect(prompt()).toHaveValue('Saved prompt');
        expect(bar()).not.toBeInTheDocument();
      });
    } finally {
      await held.releaseAndJoin();
    }
  });

  it('clears typed quick defaults on a Reload of an agent with none saved', async () => {
    delete config.quickAgentDefaults;
    await open();
    change(prompt(), 'Typed');
    await reload(() => {
      expect(prompt()).toHaveValue('');
      expect(bar()).not.toBeInTheDocument();
    });
    expect(prompt()).toHaveValue('');
    expect(bar()).not.toBeInTheDocument();
  });

  it('ignores a Reload’s read that a save overtakes', async () => {
    await open();
    change(allow(), 'Edit(**)');
    const old = structuredClone(rules);
    const held = heldReadsOrWrites();
    try {
      vi.mocked(window.clubhouse.agentSettings.readPermissions).mockImplementationOnce(() => held.start(() => old));
      await reload(held.entered);
      await press('Save');
      // Deliver the older Read(**) result only after Edit(**) has been confirmed.
      await held.releaseAndJoin();
      expect(allow()).toHaveValue('Edit(**)');
      expect(bar()).not.toBeInTheDocument();
    } finally {
      await held.releaseAndJoin();
    }
  });
});

describe('quick agent defaults that couldn’t be read (#4352)', () => {
  const line = 'Quick agent defaults are unavailable. Check the settings file and file access, then refresh before editing.';

  it.each([
    ['a failed read', () => vi.mocked(window.clubhouse.agent.getDurableConfig).mockRejectedValue(new Error('read failed'))],
    ['no record', () => vi.mocked(window.clubhouse.agent.getDurableConfig).mockResolvedValue(null as never)],
  ])('%s shows them as unavailable, offers no save and writes nothing', async (_name, breakRead) => {
    breakRead();
    await open({}, () => { expect(screen.getByText(line)).toBeInTheDocument(); });
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByLabelText('Extra instructions')).not.toBeInTheDocument();
    expect(bar()).not.toBeInTheDocument();
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();

    vi.mocked(window.clubhouse.agent.getDurableConfig).mockImplementation(async () => structuredClone(config) as never);
    await press('Read defaults again');
    expect(prompt()).toHaveValue('Saved prompt');
    expect(screen.queryByText(line)).not.toBeInTheDocument();
  });

  it('takes the form away when a Reload fails, without saving over what is there', async () => {
    await open();
    change(prompt(), 'Typed');
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockRejectedValue(new Error('read failed'));
    await reload(() => { expect(screen.getByText(line)).toBeInTheDocument(); });
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(bar()).not.toBeInTheDocument();
    expect(config.quickAgentDefaults).toEqual(quickBefore);
  });
});
