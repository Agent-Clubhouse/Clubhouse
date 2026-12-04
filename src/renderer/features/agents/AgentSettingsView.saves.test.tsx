/**
 * Every settings row that saves on its own writes, reads the config back and,
 * when that doesn't confirm it, shows the last confirmed value and a line (#4352).
 */
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, DurableConfigUpdates } from '../../../shared/types';
import { claudeContextWindowOptions } from '../../../shared/context-window';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { AgentSettingsView } from './AgentSettingsView';
import { applyUpdates } from './details/useDurableConfig';
import { SAVE_REFUSED, SAVE_UNCONFIRMED } from './settings/useConfirmedSave';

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
vi.mock('../../components/ImageCropDialog', () => ({
  ImageCropDialog: ({ onConfirm }: { onConfirm: (url: string) => void }) => <button type="button" onClick={() => onConfirm('data:new')}>Use crop</button>,
}));
vi.mock('../../components/EmojiPicker', () => ({
  EmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => <button type="button" onClick={() => onSelect('🦊')}>Fox</button>,
}));

const agent: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'sleeping', color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon', model: 'sonnet', orchestrator: 'codex-cli',
};

type Saved = Record<string, unknown>;
const initial: Saved = {
  id: 'agent-1', name: 'bold-falcon', color: 'indigo', model: 'sonnet', access: 'ask', contextWindow: '500000',
  runtimeMode: 'terminal', approvalPolicy: 'never', mcpIds: ['fs'], mcpConfigs: { fs: { '--root': '/a' } },
};

/** What main has saved. Writes change it, reads copy it. */
let saved: Saved;
let managedChanged: Array<() => void> = [];

const apply = (updates: object) => { saved = applyUpdates(saved as never, updates as DurableConfigUpdates) as unknown as Saved; };
const writes = () => ({
  updateDurableConfig: vi.mocked(window.clubhouse.agent.updateDurableConfig),
  updateDurable: vi.mocked(window.clubhouse.agent.updateDurable),
  saveIcon: vi.mocked(window.clubhouse.agent.saveIcon),
  removeIcon: vi.mocked(window.clubhouse.agent.removeIcon),
});

/** Every way to save is refused, or resolves without saving anything. */
function breakWrites(how: 'refused' | 'unconfirmed') {
  for (const write of Object.values(writes())) {
    write.mockImplementation((async () => {
      if (how === 'refused') throw new Error('synthetic refusal');
      return 'never-saved.png';
    }) as never);
  }
}

/** The panel above the view, which hands it the store's agent. */
function Panel() {
  const current = useAgentStore((s) => s.agents[agent.id]);
  return <AgentSettingsView agent={current} />;
}

async function settle() {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function open(config: Saved = {}, shown: Partial<Agent> = {}) {
  saved = { ...initial, ...config };
  useAgentStore.setState({ agents: { [agent.id]: { ...agent, ...shown } }, agentSettingsOpenFor: agent.id, agentIcons: shown.icon ? { [agent.id]: 'data:old' } : {} });
  const view = await renderSettled(<Panel />);
  await settle();
  return view;
}

const stored = () => useAgentStore.getState().agents[agent.id];
const model = () => screen.getByLabelText('Model', { selector: '#agent-settings-model' });
const access = () => screen.getByLabelText('Access', { selector: '#agent-settings-access' });
const context = () => screen.getByRole('combobox', { name: 'Working context' });
const checkbox = (name: string) => screen.getByRole('checkbox', { name });
const parameter = () => screen.getByPlaceholderText('Root folder');
const openParameters = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Parameters for Filesystem' })); });
};
const change = async (element: HTMLElement, value: string) => {
  await act(async () => { fireEvent.change(element, { target: { value } }); });
};
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

beforeEach(() => {
  vi.clearAllMocks();
  managedChanged = [];
  saved = { ...initial };
  useChromeFlagStore.setState({ enabled: false });
  useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }], activeProjectId: 'proj-1' });
  useOrchestratorStore.setState({
    availability: {}, enabled: ['codex-cli'],
    allOrchestrators: [{
      id: 'codex-cli', displayName: 'Codex', shortName: 'Codex',
      capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
    } as never],
  });
  window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ ...saved }) as never);
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_path, _id, updates) => { apply(updates); });
  window.clubhouse.agent.updateDurable = vi.fn(async (_path, _id, updates: { emoji?: string | null }) => {
    apply(updates);
    if (updates.emoji) delete saved.icon;
  });
  window.clubhouse.agent.saveIcon = vi.fn(async () => { saved = { ...saved, icon: 'new.png' }; return 'new.png'; });
  window.clubhouse.agent.removeIcon = vi.fn(async () => { apply({ icon: null }); });
  window.clubhouse.agent.pickIcon = vi.fn().mockResolvedValue('data:picked');
  window.clubhouse.agent.getModelOptions = vi.fn().mockResolvedValue([{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }]);
  window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
  window.clubhouse.agentSettings.readInstructions = vi.fn().mockResolvedValue({ text: '', token: 'a'.repeat(64) });
  window.clubhouse.agentSettings.readPermissions = vi.fn().mockResolvedValue({ allow: [] });
  window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue([
    { id: 'fs', name: 'Filesystem', command: 'fs', args: [{ name: '--root', description: 'Root folder' }] },
    { id: 'db', name: 'Database', command: 'db' },
  ]);
  vi.spyOn(window.clubhouse.managed, 'onChanged').mockImplementation((callback) => {
    const listener = () => callback({} as never);
    managedChanged.push(listener);
    return () => { managedChanged = managedChanged.filter((l) => l !== listener); };
  });
});

afterEach(() => {

  cleanup();
  vi.restoreAllMocks();
  useChromeFlagStore.setState({ enabled: true });
});

interface Row {
  row: string;
  config?: Saved;
  shown?: Partial<Agent>;
  choose: () => void | Promise<void>;
  /** The control, back on the saved value. */
  confirmed: () => void;
  /** The line for a refused write; a write that isn't confirmed always reads SAVE_UNCONFIRMED. */
  refused?: string;
}

const rows: Row[] = [
  { row: 'model', choose: async () => (await change(model(), 'opus')), confirmed: () => { expect(model()).toHaveValue('sonnet'); expect(stored().model).toBe('sonnet'); } },
  {
    row: 'custom model',
    choose: async () => { (await change(model(), 'custom')); const text = screen.getByLabelText('Custom model'); (await change(text, 'my-model')); await act(async () => { fireEvent.blur(text); }); },
    confirmed: () => { expect(model()).toHaveValue('sonnet'); expect(screen.queryByLabelText('Custom model')).not.toBeInTheDocument(); },
  },
  { row: 'MCP toggle', choose: async () => { await act(async () => { fireEvent.click(checkbox('Database')); }); }, confirmed: () => { expect(checkbox('Database')).not.toBeChecked(); expect(checkbox('Filesystem')).toBeChecked(); } },
  { row: 'MCP parameter', choose: async () => { (await openParameters()); (await change(parameter(), '/b')); }, confirmed: () => expect(parameter()).toHaveValue('/a') },
  { row: 'view', choose: async () => (await change(screen.getByLabelText('View'), 'chat')), confirmed: () => expect(screen.getByLabelText('View')).toHaveValue('terminal') },
  { row: 'execution policy', choose: async () => (await change(screen.getByLabelText('Approval policy'), '')), confirmed: () => expect(screen.getByLabelText('Approval policy')).toHaveValue('never'), refused: 'synthetic refusal' },
  { row: 'access', choose: async () => (await change(access(), 'auto')), confirmed: () => expect(access()).toHaveValue('ask'), refused: SAVE_UNCONFIRMED },
  { row: 'context', choose: async () => (await change(context(), '300000')), confirmed: () => expect(context()).toHaveValue('500000'), refused: SAVE_UNCONFIRMED },
  {
    row: 'name',
    choose: async () => { const name = screen.getByLabelText('Name'); (await change(name, 'quiet-otter')); await act(async () => { fireEvent.blur(name); }); },
    confirmed: () => { expect(screen.getByLabelText('Name')).toHaveValue('bold-falcon'); expect(stored().name).toBe('bold-falcon'); },
  },
  {
    row: 'color',
    choose: async () => { await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Emerald' })); }); },
    confirmed: () => { expect(screen.getByRole('radio', { name: 'Indigo' })).toBeChecked(); expect(stored().color).toBe('indigo'); },
  },
  {
    row: 'emoji',
    config: { icon: 'old.png' }, shown: { icon: 'old.png' },
    choose: async () => { (await click('Emoji…')); (await click('Fox')); },
    confirmed: () => { expect(stored().emoji).toBeUndefined(); expect(stored().icon).toBe('old.png'); expect(useAgentStore.getState().agentIcons[agent.id]).toBe('data:old'); },
  },
  { row: 'emoji removal', config: { emoji: '🦉' }, shown: { emoji: '🦉' }, choose: async () => (await click('Remove')), confirmed: () => expect(stored().emoji).toBe('🦉') },
  {
    row: 'image',
    config: { icon: 'old.png' }, shown: { icon: 'old.png' },
    choose: async () => {
      await click('Choose image…');
      const crop = await screen.findByRole('button', { name: 'Use crop' });
      await act(async () => { fireEvent.click(crop); });
    },
    confirmed: () => { expect(stored().icon).toBe('old.png'); expect(useAgentStore.getState().agentIcons[agent.id]).toBe('data:old'); },
  },
  {
    row: 'image removal',
    config: { icon: 'old.png' }, shown: { icon: 'old.png' },
    choose: async () => (await click('Remove')),
    confirmed: () => { expect(stored().icon).toBe('old.png'); expect(useAgentStore.getState().agentIcons[agent.id]).toBe('data:old'); },
  },
];

describe('a settings save that doesn’t go through (#4352)', () => {
  it.each(rows)('$row: a refused write leaves the saved value and says so', async ({ config, shown, choose, confirmed, refused = SAVE_REFUSED }) => {
    await open(config, shown);
    breakWrites('refused');
    await choose();
    await settle();
    confirmed();
    expect(screen.getByText(refused)).toBeInTheDocument();
  });

  it.each(rows)('$row: a write the read-back doesn’t show leaves the saved value and says so', async ({ config, shown, choose, confirmed }) => {
    await open(config, shown);
    breakWrites('unconfirmed');
    await choose();
    await settle();
    confirmed();
    expect(screen.getByText(SAVE_UNCONFIRMED)).toBeInTheDocument();
  });

  it('says so when the read-back itself fails', async () => {
    await open();
    window.clubhouse.agent.getDurableConfig = vi.fn().mockRejectedValue(new Error('read failed'));
    await act(async () => { fireEvent.click(checkbox('Database')); });
    await settle();
    expect(checkbox('Database')).not.toBeChecked();
    expect(screen.getByText(SAVE_UNCONFIRMED)).toBeInTheDocument();
  });
});

describe('a settings save that goes through (#4352)', () => {
  it.each(rows)('$row: no line', async ({ config, shown, choose }) => {
    await open(config, shown);
    await choose();
    await settle();
    expect(screen.queryByText(SAVE_REFUSED)).not.toBeInTheDocument();
    expect(screen.queryByText(SAVE_UNCONFIRMED)).not.toBeInTheDocument();
    expect(Object.values(writes()).some((write) => write.mock.calls.length > 0)).toBe(true);
  });

  it('clears the line when a retry is confirmed', async () => {
    await open();
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic refusal'));
    (await change(model(), 'opus'));
    await screen.findByText(SAVE_REFUSED);
    (await change(model(), 'opus'));
    await waitFor(() => expect(stored().model).toBe('opus'));
    expect(model()).toHaveValue('opus');
    expect(screen.queryByText(SAVE_REFUSED)).not.toBeInTheDocument();
  });
});

describe('an agent whose project isn’t in the store (#4352)', () => {
  const unplaced = rows.filter((row) => ['model', 'custom model', 'access', 'name', 'color'].includes(row.row));

  it.each(unplaced)('$row: says the choice wasn’t saved', async ({ choose, confirmed }) => {
    await act(async () => { useProjectStore.setState({ projects: [{ id: 'proj-2', name: 'other', path: '/other' }], activeProjectId: 'proj-2' }); });
    await open({}, { access: 'ask' });
    await choose();
    await settle();
    confirmed();
    expect(screen.getByText(SAVE_REFUSED)).toBeInTheDocument();
    expect(Object.values(writes()).every((write) => write.mock.calls.length === 0)).toBe(true);
  });
});

describe('choices made while one is saving (#4352)', () => {
  /** Holds the next write until it's let through or refused. */
  function holdNextWrite() {
    const held = { resolve: () => {}, reject: () => {} };
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockImplementationOnce((_path, _id, updates) => new Promise<void>((resolve, reject) => {
      held.resolve = () => { apply(updates); resolve(); };
      held.reject = () => reject(new Error('synthetic refusal'));
    }));
    return held;
  }

  it('keeps every keystroke of a parameter and writes the latest next', async () => {
    await open();
    (await openParameters());
    const held = holdNextWrite();
    for (const text of ['/b', '/bc', '/bcd']) (await change(parameter(), text));
    expect(parameter()).toHaveValue('/bcd');
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1);
    await act(async () => held.resolve());
    await settle();
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(2);
    expect(saved.mcpConfigs).toEqual({ fs: { '--root': '/bcd' } });
    expect(parameter()).toHaveValue('/bcd');
    expect(screen.queryByText(SAVE_UNCONFIRMED)).not.toBeInTheDocument();
  });

  it('reports only the latest choice when an earlier one is refused', async () => {
    await open();
    const held = holdNextWrite();
    await act(async () => { fireEvent.click(checkbox('Database')); });
    await act(async () => { fireEvent.click(checkbox('Filesystem')); });
    await act(async () => held.reject());
    await settle();
    expect(saved.mcpIds).toEqual(['db']);
    expect(checkbox('Filesystem')).not.toBeChecked();
    expect(screen.queryByText(SAVE_REFUSED)).not.toBeInTheDocument();
  });

  it('goes back to the last confirmed choice, not the one before the first', async () => {
    await open();
    const held = holdNextWrite();
    (await change(model(), 'opus'));
    (await change(model(), 'default'));
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic refusal'));
    await act(async () => held.resolve());
    await settle();
    expect(model()).toHaveValue('opus');
    expect(stored().model).toBe('opus');
    expect(screen.getByText(SAVE_REFUSED)).toBeInTheDocument();
  });

  it('ignores a Reload’s read of a field that is still saving', async () => {
    await open();
    const held = holdNextWrite();
    await act(async () => { fireEvent.click(checkbox('Database')); });
    await act(async () => { fireEvent.click(screen.getByTestId('agent-settings-reload')); });
    await settle();
    expect(checkbox('Database')).toBeChecked();
    await act(async () => held.resolve());
    await settle();
    expect(checkbox('Database')).toBeChecked();
  });

  it('ignores a read that started during a save and answers after it', async () => {
    await open();
    const held = holdNextWrite();
    (await change(access(), 'auto'));
    let answer!: () => void;
    const before = { ...saved };
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(before as never); }));
    act(() => managedChanged.forEach((listener) => listener()));
    await act(async () => held.resolve());
    await settle();
    await act(async () => answer());
    await settle();
    expect(access()).toHaveValue('auto');
  });

  it('keeps the latest name in the input while an earlier one lands', async () => {
    await open();
    const held: Array<() => void> = [];
    vi.mocked(window.clubhouse.agent.updateDurable).mockImplementation((_path, _id, updates) => new Promise<void>((resolve) => {
      held.push(() => { apply(updates); resolve(); });
    }));
    const input = screen.getByLabelText('Name');
    for (const name of ['second-name', 'third-name']) { (await change(input, name)); await act(async () => { fireEvent.blur(input); }); }
    await act(async () => held[0]());
    await settle();
    expect(held).toHaveLength(2);
    expect(stored().name).toBe('second-name');
    expect(input).toHaveValue('third-name');
    await act(async () => held[1]());
    await settle();
    expect(stored().name).toBe('third-name');
    expect(input).toHaveValue('third-name');
  });

  it('doesn’t let a slow read for one agent land in another’s MCP servers', async () => {
    const other = { ...agent, id: 'agent-2', name: 'quiet-otter' };
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    window.clubhouse.agent.getDurableConfig = vi.fn(async (_path: string, id: string) => {
      if (id === other.id) return { id, mcpIds: ['db'] } as never;
      await slow;
      return { ...initial, mcpIds: ['fs'] } as never;
    });
    await act(async () => { useAgentStore.setState({ agents: { [agent.id]: agent }, agentSettingsOpenFor: agent.id, agentIcons: {} }); });
    await renderSettled(<Panel />);
    await settle();
    act(() => useAgentStore.setState({ agents: { [agent.id]: other as Agent } }));
    await settle();
    expect(checkbox('Database')).toBeChecked();
    await act(async () => answer());
    await settle();
    expect(checkbox('Database')).toBeChecked();
    expect(checkbox('Filesystem')).not.toBeChecked();
  });

  it('shows the saved choice after leaving for another agent and coming back mid-save', async () => {
    await open();
    const held = holdNextWrite();
    (await change(screen.getByLabelText('View'), 'chat'));
    const other = { ...agent, id: 'agent-2', name: 'quiet-otter' };
    const read = window.clubhouse.agent.getDurableConfig;
    window.clubhouse.agent.getDurableConfig = vi.fn(async (path: string, id: string) => (id === other.id ? { id, runtimeMode: undefined } as never : read(path, id)));
    act(() => useAgentStore.setState({ agents: { [agent.id]: other as Agent } }));
    await settle();
    expect(screen.getByLabelText('View')).toHaveValue('');
    act(() => useAgentStore.setState({ agents: { [agent.id]: agent } }));
    await settle();
    await act(async () => held.resolve());
    await settle();
    expect(screen.getByLabelText('View')).toHaveValue('chat');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
