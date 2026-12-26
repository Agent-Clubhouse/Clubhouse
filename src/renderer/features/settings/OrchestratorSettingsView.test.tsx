import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { useHeadlessStore } from '../../stores/headlessStore';
import { useDefaultAccessStore } from '../../stores/defaultAccessStore';
import { OrchestratorSettingsView } from './OrchestratorSettingsView';
import { loadChatFlag, resetChatFlag } from '../agents/chat/chat-flag';
import { loadRichChatContentFlag, resetRichChatContentFlag } from '../agents/chat/rich/rich-flag';
import { useUIStore } from '../../stores/uiStore';

// Mock ProjectAgentDefaultsSection to avoid deep component tree
vi.mock('./ProjectAgentDefaultsSection', () => ({
  ProjectAgentDefaultsSection: ({ projectPath }: any) => (
    <div data-testid="project-agent-defaults" data-path={projectPath} />
  ),
}));

function resetStores() {
  useOrchestratorStore.setState({
    enabled: ['claude-code'],
    allOrchestrators: [
      {
        id: 'claude-code',
        displayName: 'Claude Code',
        shortName: 'CC',
        capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
      },
    ],
    availability: { 'claude-code': { available: true } },
    loadSettings: vi.fn().mockResolvedValue(undefined),
    setEnabled: vi.fn(),
    checkAllAvailability: vi.fn().mockResolvedValue(undefined),
  });
  useHeadlessStore.setState({
    defaultMode: 'headless' as const,
    projectOverrides: {},
    loadSettings: vi.fn().mockResolvedValue(undefined),
    setDefaultMode: vi.fn(),
    setProjectMode: vi.fn(),
    clearProjectMode: vi.fn(),
  });
}

describe('OrchestratorSettingsView', () => {
  beforeEach(resetStores);

  describe('app-level settings (no projectId)', () => {
    it('renders the Agents & CLIs heading', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      expect(screen.getByText('Agents & CLIs')).toBeInTheDocument();
      expect(screen.getByText('Configure CLIs and agent behavior.')).toBeInTheDocument();
    });

    it('renders Default quick agent mode dropdown', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      expect(screen.getByText('Default quick agent mode')).toBeInTheDocument();
    });

    it('offers a Default access picker with all five levels, saving the level (#2761)', async () => {
      const setDefaultAccess = vi.fn().mockResolvedValue(undefined);
      await act(async () => { useDefaultAccessStore.setState({ defaultAccess: 'ask', loadDefaultAccess: vi.fn().mockResolvedValue(undefined), setDefaultAccess }); });
      await renderSettled(<OrchestratorSettingsView />);
      const picker = screen.getByLabelText('Default access') as HTMLSelectElement;
      expect(picker.value).toBe('ask');
      expect(Array.from(picker.options).map((o) => o.textContent)).toEqual(['Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
      expect(screen.getByText(/Where new agents start\./)).toBeInTheDocument();
      await act(async () => { fireEvent.change(picker, { target: { value: 'auto' } }); });
      expect(setDefaultAccess).toHaveBeenCalledWith('auto');
      expect(screen.queryByText(/free agent/i)).toBeNull();
      expect(screen.queryByText(/skip all/i)).toBeNull();
    });

    it('renders Quick Agent Mode dropdown with interactive and headless options', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      const dropdown = screen.getByDisplayValue('Headless');
      expect(dropdown).toBeInTheDocument();
      const options = dropdown.querySelectorAll('option');
      const optionValues = Array.from(options).map((o) => o.getAttribute('value'));
      expect(optionValues).toEqual(['interactive', 'headless']);
    });

    it('does not offer structured mode as a Quick Agent Mode option', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      const dropdown = screen.getByDisplayValue('Headless');
      const options = Array.from(dropdown.querySelectorAll('option'));
      expect(options.every((o) => o.getAttribute('value') !== 'structured')).toBe(true);
    });

    it('renders Quick agents section before Durable agents', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      const quickAgents = screen.getByText('Quick agents');
      const clubhouse = screen.getByText('Durable agents');
      expect(quickAgents.compareDocumentPosition(clubhouse) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(0);
    });

    it('renders the CLIs section', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      expect(screen.getByText('CLIs')).toBeInTheDocument();
      expect(screen.getByText('Claude Code')).toBeInTheDocument();
    });

    describe('orchestrator list', () => {
      it('shows availability indicator', async () => {
        await act(async () => { useOrchestratorStore.setState({
          availability: { 'claude-code': { available: true } },
        }); });
        await renderSettled(<OrchestratorSettingsView />);
        // Green dot has bg-green-500
        const dot = screen.getByTitle('CLI found');
        expect(dot).toBeInTheDocument();
      });

      it('does not call a CLI missing while its check is still running (#5444)', async () => {
        await act(async () => { useOrchestratorStore.setState({
          availability: {},
          checkAllAvailability: vi.fn(() => new Promise<void>(() => {})),
        }); });
        await renderSettled(<OrchestratorSettingsView />);
        const row = screen.getByTestId('orchestrator-row-claude-code');
        expect(within(row).getByText('Checking')).toBeInTheDocument();
        expect(within(row).queryByText('Not found')).toBeNull();
        expect(screen.queryByTitle('CLI not found. Install it to enable.')).toBeNull();
      });

      it('shows error for unavailable orchestrator', async () => {
        await act(async () => { useOrchestratorStore.setState({
          availability: { 'claude-code': { available: false, error: 'CLI not found at /usr/bin/claude' } },
        }); });
        await renderSettled(<OrchestratorSettingsView />);
        expect(screen.getByText('CLI not found at /usr/bin/claude')).toBeInTheDocument();
      });

      it('shows the status word and badge as plain meta text', async () => {
        await act(async () => { useOrchestratorStore.setState({
          allOrchestrators: [{
            id: 'claude-code',
            displayName: 'Claude Code',
            shortName: 'CC',
            badge: 'default',
            capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
          }],
        }); });
        await renderSettled(<OrchestratorSettingsView />);
        expect(screen.getByText('· default')).toBeInTheDocument();
        expect(screen.getByText('Installed')).toBeInTheDocument();
      });

      it('shows empty state when no orchestrators', async () => {
        await act(async () => { useOrchestratorStore.setState({
          allOrchestrators: [],
          enabled: [],
        }); });
        await renderSettled(<OrchestratorSettingsView />);
        expect(screen.getByText('No CLIs registered.')).toBeInTheDocument();
      });

      describe('toggle disabled state when not installed', () => {
        it('toggle is NOT disabled when orchestrator is enabled but not installed (can turn it off)', async () => {
          await act(async () => { useOrchestratorStore.setState({
            enabled: ['claude-code'],
            availability: { 'claude-code': { available: false, error: 'CLI not found' } },
          }); });
          await renderSettled(<OrchestratorSettingsView />);
          const orchToggle = screen.getByRole('switch', { name: 'Claude Code' });
          expect(orchToggle).toHaveAttribute('aria-checked', 'true');
          expect(orchToggle).toBeTruthy();
          expect(orchToggle).not.toBeDisabled();
        });

        it('toggle IS disabled when orchestrator is disabled and not installed (cannot turn it on)', async () => {
          await act(async () => { useOrchestratorStore.setState({
            enabled: ['other-cli'],
            allOrchestrators: [
              {
                id: 'claude-code',
                displayName: 'Claude Code',
                shortName: 'CC',
                capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
              },
              {
                id: 'other-cli',
                displayName: 'Other CLI',
                shortName: 'OC',
                capabilities: { headless: true, structuredOutput: false, hooks: false, sessionResume: false, permissions: false },
              },
            ],
            availability: {
              'claude-code': { available: false, error: 'CLI not found' },
              'other-cli': { available: true },
            },
          }); });
          await renderSettled(<OrchestratorSettingsView />);
          // Not-installed orchestrators show the error under their name.
          expect(screen.getByText('CLI not found')).toBeInTheDocument();
          const claudeToggle = screen.getByRole('switch', { name: 'Claude Code' });
          expect(claudeToggle).toBeDisabled();
          // The reason is on the toggle's wrapper (a disabled button gets no hover).
          expect(screen.getByTestId('orchestrator-toggle-claude-code')).toHaveAttribute('title', 'CLI not found. Install it to enable.');
        });

        it('toggle is NOT disabled for last enabled orchestrator when it is not installed', async () => {
          // The "only enabled + not installed" case: isOnlyEnabled && notInstalled → should allow turning off
          await act(async () => { useOrchestratorStore.setState({
            enabled: ['claude-code'],
            availability: { 'claude-code': { available: false, error: 'CLI not found' } },
          }); });
          await renderSettled(<OrchestratorSettingsView />);
          const orchToggle = screen.getByRole('switch', { name: 'Claude Code' });
          expect(orchToggle).toHaveAttribute('aria-checked', 'true');
          expect(orchToggle).not.toBeDisabled();
        });

        it('toggle IS disabled for last enabled orchestrator when it IS installed', async () => {
          await act(async () => { useOrchestratorStore.setState({
            enabled: ['claude-code'],
            availability: { 'claude-code': { available: true } },
          }); });
          await renderSettled(<OrchestratorSettingsView />);
          const orchToggle = screen.getByRole('switch', { name: 'Claude Code' });
          expect(orchToggle).toHaveAttribute('aria-checked', 'true');
          expect(orchToggle).toBeDisabled();
          expect(screen.getByTestId('orchestrator-toggle-claude-code')).toHaveAttribute('title', 'At least one CLI must be turned on');
        });
      });
    });
  });

  describe('runtime (Chat / CLI) control', () => {
    const getRuntimeSettings = vi.fn();
    const saveRuntimeSettings = vi.fn();

    beforeEach(() => {
      getRuntimeSettings.mockReset().mockResolvedValue({});
      saveRuntimeSettings.mockReset().mockResolvedValue(undefined);
      window.clubhouse.chat.getRuntimeSettings = getRuntimeSettings;
      window.clubhouse.chat.saveRuntimeSettings = saveRuntimeSettings;
    });

    function setChatFlag(on: boolean) {
      window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue(on ? {} : { chat: false });
      window.clubhouse.app.saveExperimentalSettings = vi.fn().mockResolvedValue(undefined);
    }

    it('offers the chat idle timeout when chat is on, and saves Never as 0 (#2104)', async () => {
      setChatFlag(true);
      const save = vi.fn().mockResolvedValue(undefined);
      window.clubhouse.settings.get = vi.fn().mockImplementation(async (key: string) => (key === 'chat_idle' ? { idleTimeoutMinutes: 30 } : null));
      window.clubhouse.settings.save = save;
      await renderSettled(<OrchestratorSettingsView />);
      const select = await screen.findByTestId('chat-idle-timeout');
      await waitFor(() => expect(select).toHaveValue('30'));
      expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['15 minutes', '30 minutes', '1 hour', '4 hours', 'Never']);
      await act(async () => { fireEvent.change(select, { target: { value: '0' } }); });
      await waitFor(() => expect(save).toHaveBeenCalledWith('chat_idle', { idleTimeoutMinutes: 0 }));
    });

    it('shows a hand-edited idle timeout that is not one of the choices (#2104)', async () => {
      setChatFlag(true);
      window.clubhouse.settings.get = vi.fn().mockImplementation(async (key: string) => (key === 'chat_idle' ? { idleTimeoutMinutes: 45 } : null));
      window.clubhouse.settings.save = vi.fn().mockResolvedValue(undefined);
      await renderSettled(<OrchestratorSettingsView />);
      const select = await screen.findByTestId('chat-idle-timeout');
      await waitFor(() => expect(select).toHaveValue('45'));
      expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['15 minutes', '30 minutes', '45 minutes', '1 hour', '4 hours', 'Never']);
    });

    it('hides the chat idle timeout when chat is off (#2104)', async () => {
      setChatFlag(false);
      await renderSettled(<OrchestratorSettingsView />);
      await screen.findByRole('switch', { name: 'Chat view' });
      expect(screen.queryByTestId('chat-idle-timeout')).not.toBeInTheDocument();
    });

    it('is hidden when Chat is saved off, whatever is saved for the provider', async () => {
      setChatFlag(false);
      getRuntimeSettings.mockResolvedValue({ 'claude-code': { mode: 'chat' } });
      await renderSettled(<OrchestratorSettingsView />);
      await screen.findByRole('switch', { name: 'Chat view' });
      expect(screen.getByText('Hook server')).toBeInTheDocument();
      expect(screen.queryByText('View')).not.toBeInTheDocument();
    });

    describe('the Chat section', () => {
      it('turns a saved-off Chat back on, keeping other flags and provider choices', async () => {
        setChatFlag(false);
        window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: false, goobers: true });
        getRuntimeSettings.mockResolvedValue({ 'claude-code': { mode: 'terminal' } });
        await renderSettled(<OrchestratorSettingsView />);
        const toggle = await screen.findByRole('switch', { name: 'Chat view' });
        expect(toggle).toHaveAttribute('aria-checked', 'false');
        await act(async () => { fireEvent.click(toggle); });
        await waitFor(() => expect(window.clubhouse.app.saveExperimentalSettings).toHaveBeenCalledWith({ chat: true, goobers: true }));
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        const row = await screen.findByTestId('runtime-mode-claude-code');
        expect(within(row).getByRole('radio', { name: 'Terminal' })).toHaveAttribute('aria-checked', 'true');
        expect(saveRuntimeSettings).not.toHaveBeenCalled();
      });

      it('reads both flags as on when nothing is saved, and a change saves only that flag', async () => {
        setChatFlag(true);
        await renderSettled(<OrchestratorSettingsView />);
        const rich = await screen.findByRole('switch', { name: 'Rich chat content' });
        expect(rich).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('switch', { name: 'Chat view' })).toHaveAttribute('aria-checked', 'true');
        await act(async () => { fireEvent.click(rich); });
        await waitFor(() => expect(window.clubhouse.app.saveExperimentalSettings).toHaveBeenCalledWith({ richChatContent: false }));
      });

      it('shows a saved-off rich content setting, even with Chat off, so it can be changed', async () => {
        window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: false, richChatContent: false });
        window.clubhouse.app.saveExperimentalSettings = vi.fn().mockResolvedValue(undefined);
        await renderSettled(<OrchestratorSettingsView />);
        const rich = await screen.findByRole('switch', { name: 'Rich chat content' });
        expect(rich).toHaveAttribute('aria-checked', 'false');
        await act(async () => { fireEvent.click(rich); });
        await waitFor(() => expect(window.clubhouse.app.saveExperimentalSettings).toHaveBeenCalledWith({ chat: false, richChatContent: true }));
      });

      it.each([
        ['Chat view', 'chat', {}],
        ['Rich chat content', 'richChatContent', {}],
        ['Chat view', 'chat', { chat: false }],
        ['Rich chat content', 'richChatContent', { richChatContent: false }],
      ])('%s (saved %s, from %j): a refused save reverts the switch and says so, and a retry works', async (name, key, saved) => {
        const was = (saved as Record<string, boolean>)[key] !== false;
        const save = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
        window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue(saved);
        window.clubhouse.app.saveExperimentalSettings = save;
        await renderSettled(<OrchestratorSettingsView />);
        const toggle = await screen.findByRole('switch', { name });
        expect(toggle).toHaveAttribute('aria-checked', String(was));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        await act(async () => { fireEvent.click(toggle); });
        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting, so it wasn't changed. Try again.");
        expect(toggle).toHaveAttribute('aria-checked', String(was));

        await act(async () => { fireEvent.click(toggle); });
        await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', String(!was)));
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
        expect(save).toHaveBeenLastCalledWith({ ...saved, [key]: !was });
        expect(save).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['Chat view', 'Rich chat content'],
        ['Rich chat content', 'Chat view'],
      ])('saves %s and %s one at a time, so neither change is dropped (#5104)', async (first, second) => {
        let stored: Record<string, boolean> = {};
        let finish = () => {};
        window.clubhouse.app.getExperimentalSettings = vi.fn(async () => ({ ...stored }));
        const save = vi.fn(async (next: Record<string, boolean>) => { stored = next; })
          .mockImplementationOnce((next) => new Promise<void>((resolve) => { finish = () => { stored = next; resolve(); }; }));
        window.clubhouse.app.saveExperimentalSettings = save;
        await renderSettled(<OrchestratorSettingsView />);
        const a = await screen.findByRole('switch', { name: first });
        const b = screen.getByRole('switch', { name: second });

        await act(async () => { fireEvent.click(a); });
        await act(async () => { fireEvent.click(b); });
        expect(a).toBeDisabled();
        expect(b).toBeDisabled();
        expect(b).toHaveAttribute('aria-checked', 'true');
        expect(save).toHaveBeenCalledTimes(1);

        await act(async () => { finish(); });
        expect(b).toBeEnabled();
        await act(async () => { fireEvent.click(b); });
        expect(stored).toEqual({ chat: false, richChatContent: false });
        expect(a).toHaveAttribute('aria-checked', 'false');
        expect(b).toHaveAttribute('aria-checked', 'false');
      });

      it.each([
        ['Chat view', 'chat'],
        ['Rich chat content', 'richChatContent'],
      ])('%s: a save that rejects after committing shows what is saved, with no error (#5104)', async (name, key) => {
        let stored: Record<string, boolean> = {};
        window.clubhouse.app.getExperimentalSettings = vi.fn(async () => ({ ...stored }));
        window.clubhouse.app.saveExperimentalSettings = vi.fn(async (next: Record<string, boolean>) => {
          stored = next;
          throw new Error('follow-up failed');
        });
        await renderSettled(<OrchestratorSettingsView />);
        const toggle = await screen.findByRole('switch', { name });
        await act(async () => { fireEvent.click(toggle); });
        expect(stored[key]).toBe(false);
        expect(toggle).toHaveAttribute('aria-checked', 'false');
        expect(toggle).toBeEnabled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      });

      it('shows the value from before the change when the saved one cannot be read back (#5104)', async () => {
        window.clubhouse.app.getExperimentalSettings = vi.fn()
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({})
          .mockRejectedValue(new Error('unreadable'));
        window.clubhouse.app.saveExperimentalSettings = vi.fn().mockRejectedValue(new Error('refused'));
        await renderSettled(<OrchestratorSettingsView />);
        const toggle = await screen.findByRole('switch', { name: 'Chat view' });
        await act(async () => { fireEvent.click(toggle); });
        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting");
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        expect(toggle).toBeEnabled();
      });

      it('treats a failed read before the save the same way', async () => {
        setChatFlag(true);
        window.clubhouse.app.getExperimentalSettings = vi.fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(new Error('unreadable'))
          .mockResolvedValue({});
        await renderSettled(<OrchestratorSettingsView />);
        const toggle = await screen.findByRole('switch', { name: 'Chat view' });
        await act(async () => { fireEvent.click(toggle); });
        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting");
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        expect(window.clubhouse.app.saveExperimentalSettings).not.toHaveBeenCalled();
      });

      it('keeps the panes\' flags as they are when the save fails', async () => {
        window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: false, richChatContent: false });
        window.clubhouse.app.saveExperimentalSettings = vi.fn().mockRejectedValue(new Error('refused'));
        resetChatFlag();
        resetRichChatContentFlag();
        expect(await loadChatFlag()).toBe(false);
        expect(await loadRichChatContentFlag()).toBe(false);
        await renderSettled(<OrchestratorSettingsView />);
        await act(async () => { fireEvent.click(await screen.findByRole('switch', { name: 'Chat view' })); });
        await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Rich chat content' })); });
        await screen.findByRole('alert');

        // Still the answers loaded above: nothing was forgotten, so main isn't asked again.
        const reads = vi.mocked(window.clubhouse.app.getExperimentalSettings).mock.calls.length;
        await loadChatFlag();
        await loadRichChatContentFlag();
        expect(vi.mocked(window.clubhouse.app.getExperimentalSettings).mock.calls.length).toBe(reads);
        resetChatFlag();
        resetRichChatContentFlag();
      });

      it('says what the rich content setting lets paired phones do', async () => {
        setChatFlag(true);
        await renderSettled(<OrchestratorSettingsView />);
        expect(await screen.findByText(/While on, paired phones can read any file you can\./)).toBeInTheDocument();
      });
    });

    describe('the Copilot chat driver choice', () => {
      beforeEach(() => {
        useOrchestratorStore.setState({
          enabled: ['claude-code', 'copilot-cli'],
          allOrchestrators: [
            { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true } },
            { id: 'copilot-cli', displayName: 'Copilot CLI', shortName: 'CP', capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true } },
          ],
          availability: { 'claude-code': { available: true }, 'copilot-cli': { available: true } },
        });
      });

      function setSdkFlag() {
        window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ copilotSdk: true });
      }

      it('is not offered with its flag off, even with the SDK saved, and the choice stays saved', async () => {
        setChatFlag(true);
        getRuntimeSettings.mockResolvedValue({ 'copilot-cli': { mode: 'chat', driver: 'copilot_sdk' } });
        await renderSettled(<OrchestratorSettingsView />);
        const row = await screen.findByTestId('runtime-mode-copilot-cli');
        await waitFor(() => expect(within(row).getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true'));
        expect(screen.queryByTestId('chat-driver-copilot-cli')).not.toBeInTheDocument();
        await act(async () => { fireEvent.click(within(row).getByRole('radio', { name: 'Terminal' })); });
        await waitFor(() => expect(saveRuntimeSettings).toHaveBeenCalledWith({ 'copilot-cli': { mode: 'terminal', driver: 'copilot_sdk' } }));
      });

      it('does not offer a second driver selector even when SDK is enabled', async () => {
        setSdkFlag();
        await renderSettled(<OrchestratorSettingsView />);
        await screen.findByTestId('runtime-mode-copilot-cli');
        expect(screen.queryByTestId('chat-driver-copilot-cli')).not.toBeInTheDocument();
      });

      it('rolls back a failed mode save and supports retry while preserving other providers', async () => {
        const saved = { 'claude-code': { mode: 'terminal' as const }, 'copilot-cli': { mode: 'chat' as const } };
        getRuntimeSettings.mockResolvedValue(saved);
        saveRuntimeSettings.mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
        await renderSettled(<OrchestratorSettingsView />);
        const row = await screen.findByTestId('runtime-mode-copilot-cli');
        const cli = within(row).getByRole('radio', { name: 'Terminal' });
        await act(async () => { fireEvent.click(cli); });
        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting");
        expect(within(row).getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
        await act(async () => { fireEvent.click(cli); });
        await waitFor(() => expect(cli).not.toBeDisabled());
        expect(saveRuntimeSettings).toHaveBeenLastCalledWith({ ...saved, 'copilot-cli': { mode: 'terminal' } });
      });

      it('does not write after a refresh read fails', async () => {
        getRuntimeSettings.mockResolvedValueOnce({ 'copilot-cli': { mode: 'chat' } }).mockRejectedValueOnce(new Error('refused'));
        await renderSettled(<OrchestratorSettingsView />);
        const row = await screen.findByTestId('runtime-mode-copilot-cli');
        await act(async () => { fireEvent.click(within(row).getByRole('radio', { name: 'Terminal' })); });
        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting");
        expect(within(row).getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
        expect(saveRuntimeSettings).not.toHaveBeenCalled();
      });

      it('serializes mode saves and rolls back mode after a rejected write', async () => {
        setSdkFlag();
        getRuntimeSettings.mockResolvedValue({ 'copilot-cli': { mode: 'chat', driver: 'copilot_sdk' } });
        let reject!: (error: Error) => void;
        saveRuntimeSettings.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
        await renderSettled(<OrchestratorSettingsView />);
        const row = await screen.findByTestId('runtime-mode-copilot-cli');
        await act(async () => { fireEvent.click(within(row).getByRole('radio', { name: 'Terminal' })); });
        await waitFor(() => expect(saveRuntimeSettings).toHaveBeenCalledTimes(1));
        expect(within(row).getByRole('radio', { name: 'Chat' })).toBeDisabled();
        await act(async () => { fireEvent.click(within(row).getByRole('radio', { name: 'Chat' })); });
        expect(saveRuntimeSettings).toHaveBeenCalledTimes(1);
        reject(new Error('synthetic failure'));
        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting");
        expect(within(row).getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByTestId('chat-driver-copilot-cli')).not.toBeInTheDocument();
      });

      it('is hidden when the agent opens in the CLI, and when chat is off', async () => {
        setSdkFlag();
        getRuntimeSettings.mockResolvedValue({ 'copilot-cli': { mode: 'terminal' } });
        const { unmount } = await renderSettled(<OrchestratorSettingsView />);
        await screen.findByTestId('runtime-mode-copilot-cli');
        await waitFor(() => expect(screen.queryByTestId('chat-driver-copilot-cli')).not.toBeInTheDocument());
        unmount();
        setChatFlag(false);
        await renderSettled(<OrchestratorSettingsView />);
        await screen.findByRole('switch', { name: 'Chat view' });
        expect(screen.queryByTestId('chat-driver-copilot-cli')).not.toBeInTheDocument();
      });
    });

    it('shows Chat selected by default when the flag is on and nothing is saved', async () => {
      setChatFlag(true);
      await renderSettled(<OrchestratorSettingsView />);
      const row = await screen.findByTestId('runtime-mode-claude-code');
      expect(within(row).getByText('View')).toBeInTheDocument();
      expect(within(row).getByText(/Chat or Terminal for this CLI's agents\./)).toBeInTheDocument();
      expect(within(row).getByRole('radio', { name: 'Chat' })).toHaveAttribute('aria-checked', 'true');
      expect(within(row).getByRole('radio', { name: 'Terminal' })).toHaveAttribute('aria-checked', 'false');
      // The hook server toggle is still there alongside it.
      expect(screen.getByText('Hook server')).toBeInTheDocument();
    });

    it('wraps to Terminal and recovers keyboard focus after a pending save disables the radios', async () => {
      setChatFlag(true);
      let finish!: () => void;
      saveRuntimeSettings.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
      await renderSettled(<OrchestratorSettingsView />);
      const [chat, terminal] = within(screen.getByRole('radiogroup', { name: 'View' })).getAllByRole('radio');
      expect([chat.tabIndex, terminal.tabIndex]).toEqual([0, -1]);
      chat.focus();
      await act(async () => { fireEvent.keyDown(chat, { key: 'ArrowLeft' }); });
      expect(saveRuntimeSettings).toHaveBeenCalledExactlyOnceWith({ 'claude-code': { mode: 'terminal' } });
      expect(terminal).toBeChecked();
      expect(terminal).toBeDisabled();
      expect(chat).toBeDisabled();
      // Reproduce Chromium returning focus to the body. jsdom ignores blur() on disabled controls.
      const picker = screen.getByLabelText('Default access');
      picker.focus();
      picker.blur();
      expect(document.body).toHaveFocus();
      await act(async () => { finish(); });
      expect(terminal).toBeEnabled();
      expect(terminal).toHaveFocus();
      expect([chat.tabIndex, terminal.tabIndex]).toEqual([-1, 0]);
    });

    it('leaves Chat reachable for an unknown stored view without overwriting it', async () => {
      setChatFlag(true);
      getRuntimeSettings.mockResolvedValue({ 'claude-code': { mode: 'unknown' } });
      await renderSettled(<OrchestratorSettingsView />);
      const [chat, terminal] = within(screen.getByRole('radiogroup', { name: 'View' })).getAllByRole('radio');
      expect([chat.tabIndex, terminal.tabIndex]).toEqual([0, -1]);
      expect(chat).not.toBeChecked();
      expect(saveRuntimeSettings).not.toHaveBeenCalled();
    });

    it('reflects a saved Terminal setting', async () => {
      setChatFlag(true);
      getRuntimeSettings.mockResolvedValue({ 'claude-code': { mode: 'terminal' } });
      await renderSettled(<OrchestratorSettingsView />);
      const row = await screen.findByTestId('runtime-mode-claude-code');
      await waitFor(() => {
        expect(within(row).getByRole('radio', { name: 'Terminal' })).toHaveAttribute('aria-checked', 'true');
      });
    });

    it('saves by merging into the stored settings without clobbering other providers', async () => {
      setChatFlag(true);
      getRuntimeSettings.mockResolvedValue({
        'codex-cli': { mode: 'terminal' },
        'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' },
      });
      await renderSettled(<OrchestratorSettingsView />);
      const row = await screen.findByTestId('runtime-mode-claude-code');
      await act(async () => { fireEvent.click(within(row).getByRole('radio', { name: 'Terminal' })); });

      await waitFor(() => {
        expect(saveRuntimeSettings).toHaveBeenCalledWith({
          'codex-cli': { mode: 'terminal' },
          'claude-code': { mode: 'terminal', driver: 'claude_agent_sdk' },
        });
      });
      expect(within(row).getByRole('radio', { name: 'Terminal' })).toHaveAttribute('aria-checked', 'true');
    });

    it('shows for enabled orchestrators without hook support, without a hook server toggle', async () => {
      setChatFlag(true);
      await act(async () => { useOrchestratorStore.setState({
        enabled: ['github-copilot'],
        allOrchestrators: [{
          id: 'github-copilot',
          displayName: 'GitHub Copilot',
          shortName: 'GHCP',
          capabilities: { headless: false, structuredOutput: false, hooks: false, sessionResume: false, permissions: false },
        }],
        availability: { 'github-copilot': { available: true } },
      } as any); });
      await renderSettled(<OrchestratorSettingsView />);
      expect(await screen.findByTestId('runtime-mode-github-copilot')).toBeInTheDocument();
      expect(screen.queryByText('Hook server')).not.toBeInTheDocument();
    });

    it('scrolls to and outlines the provider runtime row for the deep link, then clears the focus', async () => {
      setChatFlag(true);
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      useUIStore.getState().openRuntimeSettings('claude-code');
      await renderSettled(<OrchestratorSettingsView />);
      const row = await screen.findByTestId('runtime-mode-claude-code');
      await waitFor(() => expect(row).toHaveAttribute('data-highlighted', 'true'));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
      expect(useUIStore.getState().settingsFocus).toBeNull();
    });

    it('drops the deep-link focus when chat is off, so it cannot fire later', async () => {
      setChatFlag(false);
      useUIStore.getState().openRuntimeSettings('claude-code');
      await renderSettled(<OrchestratorSettingsView />);
      await waitFor(() => expect(useUIStore.getState().settingsFocus).toBeNull());
    });

    it('drops the deep-link focus for an unknown provider', async () => {
      setChatFlag(true);
      useUIStore.getState().openRuntimeSettings('no-such-cli');
      await renderSettled(<OrchestratorSettingsView />);
      await screen.findByTestId('runtime-mode-claude-code');
      await waitFor(() => expect(useUIStore.getState().settingsFocus).toBeNull());
    });

    it('drops the deep-link focus when the page unmounts first', async () => {
      setChatFlag(true);
      window.clubhouse.app.getExperimentalSettings = vi.fn(() => new Promise(() => {})) as never;
      useUIStore.getState().openRuntimeSettings('claude-code');
      const { unmount } = await renderSettled(<OrchestratorSettingsView />);
      expect(useUIStore.getState().settingsFocus).toBe('runtime:claude-code');
      unmount();
      expect(useUIStore.getState().settingsFocus).toBeNull();
    });

    it('is not shown for disabled orchestrators', async () => {
      setChatFlag(true);
      await act(async () => { useOrchestratorStore.setState({
        enabled: ['claude-code'],
        allOrchestrators: [
          { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true } },
          { id: 'codex-cli', displayName: 'Codex CLI', shortName: 'CX', capabilities: { headless: true, structuredOutput: false, hooks: true, sessionResume: false, permissions: false } },
        ],
      } as any); });
      await renderSettled(<OrchestratorSettingsView />);
      expect(await screen.findByTestId('runtime-mode-claude-code')).toBeInTheDocument();
      expect(screen.queryByTestId('runtime-mode-codex-cli')).not.toBeInTheDocument();
    });
  });

  describe('project-level settings (with projectId)', () => {
    beforeEach(() => {
      useProjectStore.setState({
        projects: [{ id: 'proj-1', name: 'my-app', path: '/home/user/my-app' }],
        updateProject: vi.fn(),
      });
    });

    it('renders project-level description', async () => {
      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.getByText('Configure the CLI and agent behavior for this project.')).toBeInTheDocument();
    });

    it('renders Quick Agent Mode dropdown', async () => {
      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.getByText('Quick agent mode')).toBeInTheDocument();
    });

    it('renders ProjectAgentDefaultsSection', async () => {
      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.getByTestId('project-agent-defaults')).toBeInTheDocument();
    });

    it('does not show orchestrator picker with single orchestrator', async () => {
      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.queryByText('Runs on')).not.toBeInTheDocument();
    });

    it('shows orchestrator picker with multiple orchestrators', async () => {
      await act(async () => { useOrchestratorStore.setState({
        enabled: ['claude-code', 'codex-cli'],
        allOrchestrators: [
          { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true } },
          { id: 'codex-cli', displayName: 'Codex CLI', shortName: 'CX', capabilities: { headless: true, structuredOutput: false, hooks: true, sessionResume: false, permissions: false } },
        ],
      }); });
      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.getByText('Runs on')).toBeInTheDocument();
      expect(screen.queryByText('Default orchestrator')).not.toBeInTheDocument();
    });

    it('returns null for invalid project', async () => {
      const { container: _container } = await renderSettled(<OrchestratorSettingsView projectId="nonexistent" />);
      // Should still render the outer wrapper but ProjectAgentSettings returns null
      expect(screen.getByText('Agents & CLIs')).toBeInTheDocument();
      expect(screen.queryByText('Clubhouse Mode')).not.toBeInTheDocument();
    });

    describe('project override dropdowns clickability', () => {
      it('all override dropdowns are enabled', async () => {
        await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);

        const selects = screen.getAllByRole('combobox');
        for (const select of selects) {
          expect(select).not.toBeDisabled();
        }
      });

      it('each project override select is labelled by its row', async () => {
        await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
        expect(screen.getByLabelText('Quick agent mode').tagName).toBe('SELECT');
      });

      it('has no per-project access override (#2761)', async () => {
        await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
        expect(screen.queryByText(/free agent/i)).toBeNull();
        expect(screen.queryByLabelText('Default access')).toBeNull();
      });

      it('has no MCP override: the Clubhouse MCP always runs', async () => {
        await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
        expect(screen.queryByLabelText('MCP override')).toBeNull();
      });
    });
  });

  describe('without Clubhouse Mode settings (#2901)', () => {
    beforeEach(() => {
      useProjectStore.setState({
        projects: [{ id: 'proj-1', name: 'my-app', path: '/home/user/my-app' }],
        updateProject: vi.fn(),
      });
    });
    it('offers no Clubhouse Mode switch or wildcards app-wide', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      expect(screen.getByText('Default quick agent mode')).toBeInTheDocument();
      expect(screen.queryByRole('switch', { name: 'Clubhouse Mode' })).not.toBeInTheDocument();
      expect(screen.queryByText('.clubhouse/clubhouse-mode.md')).not.toBeInTheDocument();
    });

    it('does not show an app-wide source control provider row (#4747)', async () => {
      await renderSettled(<OrchestratorSettingsView />);
      expect(screen.queryByLabelText('Source control provider')).not.toBeInTheDocument();
      expect(screen.queryByTestId('app-source-control-provider')).not.toBeInTheDocument();
    });

    it('does not show session-name-on-sleep prompt rows app-wide or per-project (#4747)', async () => {
      const appView = await renderSettled(<OrchestratorSettingsView />);
      expect(screen.queryByText('Prompt for session name when an agent sleeps')).not.toBeInTheDocument();
      expect(screen.queryByRole('switch', { name: 'Prompt for session name when an agent sleeps' })).not.toBeInTheDocument();
      appView.unmount();

      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.queryByLabelText('Session name when an agent sleeps')).not.toBeInTheDocument();
    });

    it('offers no Clubhouse Mode choice for a project', async () => {
      await renderSettled(<OrchestratorSettingsView projectId="proj-1" />);
      expect(screen.getByText('Quick agent mode')).toBeInTheDocument();
      expect(screen.queryByLabelText('Clubhouse Mode')).not.toBeInTheDocument();
    });
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
