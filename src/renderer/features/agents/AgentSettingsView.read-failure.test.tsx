/** Auto routing after a read that failed: nothing is written over what wasn't read (#5085). */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAgent, installSettingsBridge, keepDurableConfig, resetStores } from './agent-settings-test-utils';
import { AgentSettingsView } from './AgentSettingsView';

const AUTO_LINE = "Couldn't read Auto routing settings.";
const SAVED_ROUTING = { enabled: true, paused: true, level: 'hard', providerOrder: ['codex-cli', 'claude-code'] };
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
const readFails = () => vi.mocked(window.clubhouse.agent.getDurableConfig).mockRejectedValue(new Error('read failed'));
const writes = () => window.clubhouse.agent.updateDurableConfig;

beforeEach(() => {
  vi.clearAllMocks();
  resetStores();
  installSettingsBridge();
});

afterEach(cleanup);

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
