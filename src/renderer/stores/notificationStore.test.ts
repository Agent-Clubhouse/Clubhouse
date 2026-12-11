import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useNotificationStore } from './notificationStore';
import { useAgentStore } from './agentStore';
import { useUIStore } from './uiStore';
import { useProjectStore } from './projectStore';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { useSoundStore } from './soundStore';

// Mock window.clubhouse API
const mockGetNotificationSettings = vi.fn();
const mockSaveNotificationSettings = vi.fn();
const mockSendNotification = vi.fn();
const mockCloseNotification = vi.fn();
const mockGetSoundSettings = vi.fn();

Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      app: {
        getNotificationSettings: mockGetNotificationSettings,
        saveNotificationSettings: mockSaveNotificationSettings,
        sendNotification: mockSendNotification,
        closeNotification: mockCloseNotification,
        getSoundSettings: mockGetSoundSettings,
      },
    },
  },
  writable: true,
});

const ALL_ON_SETTINGS = {
  enabled: true,
  permissionNeeded: true,
  agentIdle: true,
  agentStopped: true,
  agentError: true,
  agentRequestedAttention: true,
  playSound: true,
};

describe('notificationStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useNotificationStore.setState({ settings: null });
    useSoundStore.setState({ settings: null });
    // Ensure document.hasFocus returns false by default so suppression doesn't interfere
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  });

  describe('loadSettings', () => {
    it('loads settings from IPC', async () => {
      mockGetNotificationSettings.mockResolvedValue(ALL_ON_SETTINGS);

      await useNotificationStore.getState().loadSettings();

      expect(useNotificationStore.getState().settings).toEqual(ALL_ON_SETTINGS);
    });

    it('also loads the per-event sound switches, so they apply from start-up', async () => {
      const sound = { slotAssignments: {}, eventSettings: { error: { enabled: false, volume: 80 } } };
      mockGetNotificationSettings.mockResolvedValue(ALL_ON_SETTINGS);
      mockGetSoundSettings.mockResolvedValue(sound);

      await useNotificationStore.getState().loadSettings();
      await vi.waitFor(() => expect(useSoundStore.getState().settings).toEqual(sound));
    });

    it('still loads when the sound settings cannot be read', async () => {
      mockGetNotificationSettings.mockResolvedValue(ALL_ON_SETTINGS);
      mockGetSoundSettings.mockRejectedValue(new Error('unreadable'));

      await useNotificationStore.getState().loadSettings();

      expect(useNotificationStore.getState().settings).toEqual(ALL_ON_SETTINGS);
    });
  });

  describe('saveSettings', () => {
    it('merges partial settings and persists', async () => {
      useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
      mockSaveNotificationSettings.mockResolvedValue(undefined);

      await useNotificationStore.getState().saveSettings({ playSound: false });

      const { settings } = useNotificationStore.getState();
      expect(settings?.playSound).toBe(false);
      expect(settings?.enabled).toBe(true); // unchanged
      expect(mockSaveNotificationSettings).toHaveBeenCalledWith(
        expect.objectContaining({ playSound: false, enabled: true })
      );
    });

    it('does nothing when settings not loaded', async () => {
      await useNotificationStore.getState().saveSettings({ playSound: false });
      expect(mockSaveNotificationSettings).not.toHaveBeenCalled();
    });
  });

  describe('checkAndNotify for helpers (helper ownership)', () => {
    beforeEach(() => {
      useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
      useAgentStore.setState({
        agents: {
          h: { id: 'h', projectId: 'p', name: 'Fixer', kind: 'durable', status: 'running', color: 'blue', parentAgentId: 'lead' },
          lead: { id: 'lead', projectId: 'p', name: 'Lead', kind: 'durable', status: 'running', color: 'blue' },
        } as never,
      });
    });

    it.each(['permission_request', 'stop', 'tool_error'])('sends no notification for a helper\'s %s', (kind) => {
      useNotificationStore.getState().checkAndNotify('Fixer', kind, 'Bash', 'h', 'p');
      expect(mockSendNotification).not.toHaveBeenCalled();
    });

    it('still notifies for a project agent, unchanged', () => {
      useNotificationStore.getState().checkAndNotify('Lead', 'permission_request', 'Bash', 'lead', 'p');
      expect(mockSendNotification).toHaveBeenCalledTimes(1);
    });

    it('still notifies when a helper deliberately asks for attention (notify_user)', () => {
      useNotificationStore.getState().checkAndNotify('Fixer', 'attention', undefined, 'h', 'p', { message: 'Look' });
      expect(mockSendNotification).toHaveBeenCalledTimes(1);
    });
  });

  describe('checkAndNotify', () => {
    it('does nothing when settings not loaded', () => {
      useNotificationStore.getState().checkAndNotify('Agent 1', 'stop');
      expect(mockSendNotification).not.toHaveBeenCalled();
    });

    it('does nothing when notifications disabled', () => {
      useNotificationStore.setState({ settings: { ...ALL_ON_SETTINGS, enabled: false } });
      useNotificationStore.getState().checkAndNotify('Agent 1', 'stop');
      expect(mockSendNotification).not.toHaveBeenCalled();
    });

    describe('permission_request events', () => {
      it('sends notification when permissionNeeded is on', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Claude needs permission',
          'Wants to use Bash',
          false, // playSound is true → silent is false
          undefined,
          undefined,
        );
      });

      it('uses default body when no detail', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Claude needs permission',
          'Agent is waiting for approval',
          false,
          undefined,
          undefined,
        );
      });

      it('does not trigger for notification events', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Claude', 'notification', 'Read');

        expect(mockSendNotification).not.toHaveBeenCalled();
      });

      it('skips when permissionNeeded is off', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, permissionNeeded: false },
        });
        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request');
        expect(mockSendNotification).not.toHaveBeenCalled();
      });
    });

    describe('stop events', () => {
      it('says the agent is idle, never stopped, when a turn ends (#2763)', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Worker', 'stop');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Worker is idle',
          'Waiting for your next message.',
          false,
          undefined,
          undefined,
        );
      });

      it('still notifies from either saved key alone', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, agentStopped: false },
        });
        useNotificationStore.getState().checkAndNotify('Worker', 'stop');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Worker is idle',
          'Waiting for your next message.',
          false,
          undefined,
          undefined,
        );
      });

      it('skips when both agentStopped and agentIdle are off', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, agentStopped: false, agentIdle: false },
        });
        useNotificationStore.getState().checkAndNotify('Worker', 'stop');
        expect(mockSendNotification).not.toHaveBeenCalled();
      });
    });

    describe('tool_error events', () => {
      it('sends notification when agentError is on', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Dev', 'tool_error', 'Bash');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Dev hit an error',
          'Bash failed',
          false,
          undefined,
          undefined,
        );
      });

      it('uses default body when no detail', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Dev', 'tool_error');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Dev hit an error',
          'A tool call failed',
          false,
          undefined,
          undefined,
        );
      });

      it('skips when agentError is off', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, agentError: false },
        });
        useNotificationStore.getState().checkAndNotify('Dev', 'tool_error');
        expect(mockSendNotification).not.toHaveBeenCalled();
      });
    });

    describe('attention events (notify_user tool)', () => {
      it('sends notification with agent message and custom title', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify(
          'Claude', 'attention', undefined, 'a1', 'p1',
          { message: 'Need you to pick an auth approach', title: 'Blocked on auth' },
        );

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Blocked on auth',
          'Need you to pick an auth approach',
          false,
          'a1',
          'p1',
        );
      });

      it('defaults the title to "<name> needs you" when none provided', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify(
          'Worker', 'attention', undefined, 'a2', 'p2', { message: 'Please review' },
        );

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Worker needs you',
          'Please review',
          false,
          'a2',
          'p2',
        );
      });

      it('skips when agentRequestedAttention is off', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, agentRequestedAttention: false },
        });
        useNotificationStore.getState().checkAndNotify(
          'Claude', 'attention', undefined, 'a3', 'p3', { message: 'hi' },
        );
        expect(mockSendNotification).not.toHaveBeenCalled();
      });

      it('skips when notifications are globally disabled', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, enabled: false },
        });
        useNotificationStore.getState().checkAndNotify(
          'Claude', 'attention', undefined, 'a4', 'p4', { message: 'hi' },
        );
        expect(mockSendNotification).not.toHaveBeenCalled();
      });

      it('falls back to a generic body when message is blank', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify(
          'Claude', 'attention', undefined, 'a5', 'p5', { message: '   ' },
        );

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Claude needs you',
          'Agent requested your attention',
          false,
          'a5',
          'p5',
        );
      });
    });

    describe('sound behavior', () => {
      it('sends silent=true when playSound is off', () => {
        useNotificationStore.setState({
          settings: { ...ALL_ON_SETTINGS, playSound: false },
        });
        useNotificationStore.getState().checkAndNotify('Agent', 'stop');

        expect(mockSendNotification).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(String),
          true, // silent
          undefined,
          undefined,
        );
      });
    });

    describe('with sound-pack settings saved by an older version', () => {
      const SAVED = {
        activePack: 'legacy-pack',
        slotAssignments: { permission: { packId: 'missing-pack' }, 'agent-done': { packId: 'retro' } },
        eventSettings: {
          'agent-done': { enabled: true, volume: 0 },
          permission: { enabled: true, volume: 80 },
          error: { enabled: false, volume: 80 },
        },
        projectOverrides: { 'proj-1': { slotAssignments: { permission: { packId: 'plugin:chime' } } } },
      } as never;

      it('still sounds with the system default, whatever pack or volume was saved', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useSoundStore.setState({ settings: SAVED });

        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'a1', 'proj-1');
        useNotificationStore.getState().checkAndNotify('Claude', 'stop', undefined, 'a1', 'proj-1');

        expect(mockSendNotification.mock.calls.map((call) => call[2])).toEqual([false, false]);
      });

      it('is silent for an event whose sound is switched off', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useSoundStore.setState({ settings: SAVED });

        useNotificationStore.getState().checkAndNotify('Claude', 'tool_error', 'Bash', 'a1', 'proj-1');

        expect(mockSendNotification.mock.calls[0][2]).toBe(true);
      });
    });

    describe('unmatched events', () => {
      it('ignores pre_tool events', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Agent', 'pre_tool');
        expect(mockSendNotification).not.toHaveBeenCalled();
      });

      it('ignores post_tool events', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Agent', 'post_tool');
        expect(mockSendNotification).not.toHaveBeenCalled();
      });
    });

    describe('suppression when agent is visible', () => {
      it('suppresses notification when agent is active in agents panel and window is focused', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        useAgentStore.setState({ activeAgentId: 'agent-1' });
        useUIStore.setState({ explorerTab: 'agents' });
        useProjectStore.setState({ activeProjectId: 'proj-1' });

        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');

        expect(mockSendNotification).not.toHaveBeenCalled();
      });

      it('does not suppress when window is not focused', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        vi.spyOn(document, 'hasFocus').mockReturnValue(false);
        useAgentStore.setState({ activeAgentId: 'agent-1' });
        useUIStore.setState({ explorerTab: 'agents' });
        useProjectStore.setState({ activeProjectId: 'proj-1' });

        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');

        expect(mockSendNotification).toHaveBeenCalled();
      });

      it('does not suppress when a different agent is active', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        useAgentStore.setState({ activeAgentId: 'agent-2' });
        useUIStore.setState({ explorerTab: 'agents' });
        useProjectStore.setState({ activeProjectId: 'proj-1' });

        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');

        expect(mockSendNotification).toHaveBeenCalled();
      });

      it('does not suppress when on a different tab', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        useAgentStore.setState({ activeAgentId: 'agent-1' });
        useUIStore.setState({ explorerTab: 'settings' });
        useProjectStore.setState({ activeProjectId: 'proj-1' });

        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');

        expect(mockSendNotification).toHaveBeenCalled();
      });

      it('does not suppress when on a different project', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        useAgentStore.setState({ activeAgentId: 'agent-1' });
        useUIStore.setState({ explorerTab: 'agents' });
        useProjectStore.setState({ activeProjectId: 'proj-2' });

        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');

        expect(mockSendNotification).toHaveBeenCalled();
      });

      describe('with the Dispatcher view open (#2556)', () => {
        beforeEach(() => {
          useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
          vi.spyOn(document, 'hasFocus').mockReturnValue(true);
          useDispatcherStore.getState().setState({ enabled: true, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config: null });
          useAgentStore.setState({ activeAgentId: 'agent-1' });
          useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: true });
          useProjectStore.setState({ activeProjectId: 'proj-1' });
        });
        afterEach(() => {
          useUIStore.setState({ dispatcherOpen: false });
          useDispatcherStore.getState().setState(DISPATCHER_OFF);
        });

        it('suppresses the Dispatcher\'s own notifications', () => {
          useNotificationStore.getState().checkAndNotify('Dispatcher', 'permission_request', 'Bash', 'disp', DISPATCHER_PROJECT_ID);
          expect(mockSendNotification).not.toHaveBeenCalled();
        });

        it('notifies for the active project agent hidden behind it', () => {
          useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');
          expect(mockSendNotification).toHaveBeenCalled();
        });

        it('notifies for the Dispatcher once its view is closed, and suppresses the active agent again', () => {
          useUIStore.setState({ dispatcherOpen: false });
          useNotificationStore.getState().checkAndNotify('Dispatcher', 'permission_request', 'Bash', 'disp', DISPATCHER_PROJECT_ID);
          expect(mockSendNotification).toHaveBeenCalledTimes(1);
          useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');
          expect(mockSendNotification).toHaveBeenCalledTimes(1);
        });
      });

      it('passes agentId and projectId through to sendNotification', () => {
        useNotificationStore.setState({ settings: ALL_ON_SETTINGS });
        useNotificationStore.getState().checkAndNotify('Claude', 'permission_request', 'Bash', 'agent-1', 'proj-1');

        expect(mockSendNotification).toHaveBeenCalledWith(
          'Claude needs permission',
          'Wants to use Bash',
          false,
          'agent-1',
          'proj-1',
        );
      });
    });
  });

  describe('clearNotification', () => {
    it('calls closeNotification IPC with agentId and projectId', () => {
      useNotificationStore.getState().clearNotification('agent-1', 'proj-1');

      expect(mockCloseNotification).toHaveBeenCalledWith('agent-1', 'proj-1');
    });

    it('can be called multiple times safely', () => {
      useNotificationStore.getState().clearNotification('agent-1', 'proj-1');
      useNotificationStore.getState().clearNotification('agent-1', 'proj-1');

      expect(mockCloseNotification).toHaveBeenCalledTimes(2);
    });
  });
});
