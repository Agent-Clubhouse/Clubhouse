/** Auto routing and the launch wrapper after a read that failed: nothing is written over what wasn't read (#5085). */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { defaultAgent, installSettingsBridge, keepDurableConfig, resetStores } from './agent-settings-test-utils';
import { AgentSettingsView } from './AgentSettingsView';

const AUTO_LINE = "Couldn't read Auto routing settings.";
const WRAPPER_LINE = "Couldn't read launch wrapper settings.";
const SAVED_ROUTING = { enabled: true, paused: true, level: 'hard', providerOrder: ['codex-cli', 'claude-code'] };
const CATALOG = [
  { id: 'fs', name: 'Filesystem', command: 'fs', args: [{ name: '--root', description: 'Root folder' }] },
  { id: 'db', name: 'Database', command: 'db' },
];

const settle = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
const open = async () => {
  const view = render(<AgentSettingsView agent={defaultAgent} />);
  await settle();
  return view;
};
const press = async (element: HTMLElement) => {
  await act(async () => { fireEvent.click(element); });
  await settle();
};
const reload = () => press(screen.getByTestId('agent-settings-reload'));

const autoEnable = () => screen.getByLabelText('Auto provider routing', { selector: '#agent-settings-auto-routing-enabled' });
const wrapperSection = () => screen.getByTestId('agent-settings-launch-wrapper');
const server = (name: string) => within(wrapperSection()).getByRole('checkbox', { name });

const readFails = () => vi.mocked(window.clubhouse.agent.getDurableConfig).mockRejectedValue(new Error('read failed'));
const writes = () => window.clubhouse.agent.updateDurableConfig;

beforeEach(() => {
  vi.clearAllMocks();
  resetStores();
  installSettingsBridge();
  useChromeFlagStore.setState({ enabled: false });
  window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  useChromeFlagStore.setState({ enabled: true });
});

describe('Auto routing that couldn’t be read (#5085)', () => {
  it.each([
    ['a failed read', () => readFails()],
    ['no record', () => vi.mocked(window.clubhouse.agent.getDurableConfig).mockResolvedValue(null as never)],
  ])('%s: Enable writes no defaults, and reading again shows what is saved', async (_name, breakRead) => {
    const config = keepDurableConfig({ autoRouting: SAVED_ROUTING });
    const read = config.read.getMockImplementation()!;
    breakRead();
    await open();

    await press(autoEnable());
    expect(writes()).not.toHaveBeenCalled();
    expect(autoEnable()).toBeDisabled();
    expect(screen.getByText(AUTO_LINE)).toBeInTheDocument();

    config.read.mockImplementation(read);
    await press(screen.getByRole('button', { name: 'Read again' }));
    expect(screen.queryByText(AUTO_LINE)).not.toBeInTheDocument();
    expect(autoEnable()).toBeEnabled();
    expect(autoEnable()).toBeChecked();
    expect(screen.getByLabelText('Preset level', { selector: '#agent-settings-auto-routing-level' })).toHaveValue('hard');
  });

  it('writes nothing before the first read answers', async () => {
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockImplementation(() => new Promise(() => {}));
    await open();
    await press(autoEnable());
    expect(writes()).not.toHaveBeenCalled();
    expect(screen.queryByText(AUTO_LINE)).not.toBeInTheDocument();
  });

  it('blocks the controls after a Reload that failed', async () => {
    keepDurableConfig({ autoRouting: SAVED_ROUTING });
    await open();
    readFails();
    await reload();

    expect(screen.getByText(AUTO_LINE)).toBeInTheDocument();
    expect(autoEnable()).toBeDisabled();
    expect(screen.getByLabelText('Preset level', { selector: '#agent-settings-auto-routing-level' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pin provider' })).toBeDisabled();
  });
});

describe('the launch wrapper after a read that failed (#5085)', () => {
  beforeEach(() => {
    window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue(CATALOG);
  });

  it.each([
    ['a failed config read', () => readFails()],
    ['no record', () => vi.mocked(window.clubhouse.agent.getDurableConfig).mockResolvedValue(null as never)],
    ['a failed catalog read', () => vi.mocked(window.clubhouse.project.readMcpCatalog).mockRejectedValue(new Error('read failed'))],
  ])('%s on Reload says so and writes nothing until a reload succeeds', async (_name, breakRead) => {
    const config = keepDurableConfig({ mcpIds: ['fs'], mcpConfigs: { fs: { '--root': '/a' } } });
    const read = config.read.getMockImplementation()!;
    await open();
    await press(screen.getByRole('button', { name: 'Parameters for Filesystem' }));
    // Changed elsewhere since the last good read.
    config.change({ mcpIds: ['fs', 'other'] });
    breakRead();
    await reload();

    await press(server('Database'));
    await act(async () => { fireEvent.change(screen.getByDisplayValue('/a'), { target: { value: '/b' } }); });
    await settle();
    expect(writes()).not.toHaveBeenCalled();
    expect(within(wrapperSection()).getByText(WRAPPER_LINE)).toBeInTheDocument();
    expect(server('Database')).toBeDisabled();
    expect(screen.getByDisplayValue('/a')).toBeDisabled();

    config.read.mockImplementation(read);
    vi.mocked(window.clubhouse.project.readMcpCatalog).mockResolvedValue(CATALOG as never);
    await press(within(wrapperSection()).getByRole('button', { name: 'Read again' }));
    expect(within(wrapperSection()).queryByText(WRAPPER_LINE)).not.toBeInTheDocument();
    await press(server('Database'));
    expect(writes()).toHaveBeenCalledWith('/project', defaultAgent.id, { mcpIds: ['fs', 'other', 'db'] });
  });

  it('says so when the first config read fails, with the controls disabled', async () => {
    readFails();
    await open();
    expect(within(wrapperSection()).getByText(WRAPPER_LINE)).toBeInTheDocument();
    expect(server('Database')).toBeDisabled();
  });

  it('says so when the first catalog read fails', async () => {
    vi.mocked(window.clubhouse.project.readMcpCatalog).mockRejectedValue(new Error('read failed'));
    await open();
    expect(within(wrapperSection()).getByText(WRAPPER_LINE)).toBeInTheDocument();
  });

  it('stays hidden when there is no catalog, even if the config can’t be read', async () => {
    window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue([]);
    readFails();
    await open();
    expect(screen.queryByTestId('agent-settings-launch-wrapper')).not.toBeInTheDocument();
  });
});
