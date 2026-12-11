import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AnnexAPI,
  ApprovalDialogOptions,
  CanvasWidgetDescriptor,
  CanvasWidgetMetadata,
  ConfirmDialogOptions,
  PluginAPI,
  PluginContext,
} from '../../../../shared/plugin-types';
import type { BulletinMessage, GroupProject, TopicDigest } from '../../../../shared/group-project-types';
import type { HumanGroupRolesView } from '../../../../shared/human-group-roles';
import type { Agent, SatelliteSnapshot } from '../../../../shared/types';
import { IPC } from '../../../../shared/ipc-channels';
import { GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION } from '../../../../shared/group-project-permissions';

let widgetWidth = 300;

class SizedResizeObserver {
  constructor(private cb: ResizeObserverCallback) {}
  observe(target: Element) {
    this.cb(
      [{ target, contentRect: { width: widgetWidth, height: 600 } } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, 'ResizeObserver', {
  value: SizedResizeObserver,
  writable: true,
});

const showConfirmDialogMock = vi.fn<
  (message: string, options?: ConfirmDialogOptions) => { promise: Promise<boolean>; cleanup: () => void }
>();
const showApprovalDialogMock = vi.fn<
  (options: ApprovalDialogOptions) => { promise: Promise<string | null>; cleanup: () => void }
>();

vi.mock('../../PluginDialog', () => ({
  showConfirmDialog: (...args: [string, ConfirmDialogOptions?]) =>
    showConfirmDialogMock(...args),
  showApprovalDialog: (...args: [ApprovalDialogOptions]) =>
    showApprovalDialogMock(...args),
}));

import { GroupProjectCanvasWidget } from './GroupProjectCanvasWidget';
import { useGroupProjectContext } from './useGroupProjectContext';
import { activate, deactivate } from './main';
import { manifest } from './manifest';
import { useGroupProjectStore } from '../../../stores/groupProjectStore';
import { useBulletinReadStore } from '../../../stores/bulletinReadStore';
import { useMcpBindingStore } from '../../../stores/mcpBindingStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useUIStore } from '../../../stores/uiStore';
import { useAgentStore } from '../../../stores/agentStore';
import { DOT_LABEL, type AgentDot } from '../../../features/agents/agent-status';

const GP_ID = 'gp1';
const BASE_REVISION = 'a'.repeat(64);
const NEXT_REVISION = 'b'.repeat(64);

const BASE_PROJECT: GroupProject = {
  id: GP_ID,
  name: 'Release Squad',
  description: 'Coordinate release tasks',
  instructions: 'Keep updates concise',
  createdAt: '2026-10-01T00:00:00.000Z',
  metadata: {},
};

const TAPIR: Agent = {
  id: 'a1',
  projectId: 'p1',
  name: 'curious-tapir',
  kind: 'durable',
  status: 'running',
  color: 'teal',
};

function makeRolesView(leads: string[], revision = BASE_REVISION, groupProjectId = GP_ID): HumanGroupRolesView {
  return {
    version: 1,
    capability: 'human-group-roles-v1',
    revision,
    groupProjectId,
    own: { deliver: 'allow', wake: 'off', actions: 'allow' },
    holders: leads.map((agentId) => ({ agentId, lead: 'allow', admin: 'off' })),
  };
}

function createMockAnnex() {
  const gpUpdate = vi.fn().mockResolvedValue(undefined);
  const gpBulletinDigest = vi.fn().mockResolvedValue([] as TopicDigest[]);
  const gpBulletinTopic = vi.fn().mockResolvedValue([] as BulletinMessage[]);
  const gpBulletinAll = vi.fn().mockResolvedValue([] as BulletinMessage[]);
  const gpBulletinPost = vi.fn().mockResolvedValue(undefined);
  const gpInjectMessage = vi.fn().mockResolvedValue(true);
  const gpDeleteMessage = vi.fn().mockResolvedValue({ deleted: true });
  const gpDeleteTopic = vi.fn().mockResolvedValue({ deleted: true });
  const gpSetTopicProtection = vi.fn().mockResolvedValue(undefined);

  const annex = {
    gpUpdate,
    gpBulletinDigest,
    gpBulletinTopic,
    gpBulletinAll,
    gpBulletinPost,
    gpInjectMessage,
    gpDeleteMessage,
    gpDeleteTopic,
    gpSetTopicProtection,
  } as unknown as AnnexAPI;

  return {
    annex,
    gpUpdate,
    gpBulletinDigest,
    gpBulletinTopic,
    gpBulletinAll,
    gpBulletinPost,
    gpInjectMessage,
    gpDeleteMessage,
    gpDeleteTopic,
    gpSetTopicProtection,
  };
}

function renderWidget(options?: {
  metadata?: CanvasWidgetMetadata;
  mode?: 'app' | 'project';
  projectId?: string;
  annex?: AnnexAPI;
  onUpdateMetadata?: (updates: CanvasWidgetMetadata) => void;
}) {
  const metadata: CanvasWidgetMetadata = options?.metadata ?? { groupProjectId: GP_ID };
  const mode = options?.mode ?? 'app';
  const annex = options?.annex ?? createMockAnnex().annex;
  const onUpdateMetadata = options?.onUpdateMetadata ?? vi.fn<(updates: CanvasWidgetMetadata) => void>();

  const api = {
    context: { mode, projectId: options?.projectId },
    annex,
  } as unknown as PluginAPI;

  const result = render(
    <GroupProjectCanvasWidget
      widgetId="w1"
      api={api}
      metadata={metadata}
      onUpdateMetadata={onUpdateMetadata}
      size={{ width: widgetWidth, height: 600 }}
    />,
  );

  return { ...result, onUpdateMetadata };
}

beforeEach(() => {
  widgetWidth = 300;
  if (typeof localStorage.clear === 'function') {
    localStorage.clear();
  } else {
    localStorage.removeItem(`bulletin_read_${GP_ID}`);
    localStorage.removeItem('clubhouse_group_project_panel_layout');
  }

  showConfirmDialogMock.mockImplementation(() => ({
    promise: Promise.resolve(true),
    cleanup: () => {},
  }));
  showApprovalDialogMock.mockImplementation(() => ({
    promise: Promise.resolve('cancel'),
    cleanup: () => {},
  }));

  useBulletinReadStore.setState({ lastRead: {} });
  useGroupProjectStore.setState({
    projects: [{ ...BASE_PROJECT, metadata: {} }],
    loaded: true,
    loadError: null,
    operations: {},
  });
  useMcpBindingStore.setState({ bindings: [] });
  useRemoteProjectStore.setState({
    remoteGroupProjects: {},
    remoteGroupProjectMembers: {},
  });
  useUIStore.setState({ activeHostId: null });
  useAgentStore.setState({ agents: { a1: TAPIR }, agentDetailedStatus: {} });

  vi.spyOn(window.clubhouse.groupProject, 'getRoles').mockResolvedValue(makeRolesView([]));
  vi.spyOn(window.clubhouse.groupProject, 'setRole').mockResolvedValue(makeRolesView([], NEXT_REVISION));
  vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest').mockResolvedValue([]);
  vi.spyOn(window.clubhouse.groupProject, 'getTopicMessages').mockResolvedValue([]);
  vi.spyOn(window.clubhouse.groupProject, 'getAllMessages').mockResolvedValue([]);
  vi.spyOn(window.clubhouse.groupProject, 'clearAllMessages').mockResolvedValue({ removed: 0 });
  vi.spyOn(window.clubhouse.groupProject, 'update').mockImplementation(async (id, fields) => {
    const current = useGroupProjectStore.getState().projects.find((p) => p.id === id) ?? BASE_PROJECT;
    return {
      ...current,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.description !== undefined ? { description: fields.description } : {}),
      ...(fields.instructions !== undefined ? { instructions: fields.instructions } : {}),
      metadata: {
        ...current.metadata,
        ...(fields.metadata ?? {}),
      },
    };
  });
});

afterEach(() => {
  cleanup();
});

// ── Chrome style (#2186) ────────────────────────────────────────────

describe('GroupProjectCanvasWidget — chrome style', () => {
  function assertCleanChrome(container: HTMLElement) {
    // No native browser title tooltips on widget/board elements (controls use shared Tooltip;
    // the decorative shared StatusDot primitive sets title on its own [data-dot] span).
    expect(container.querySelectorAll('[title]:not([data-dot])')).toHaveLength(0);

    for (const el of Array.from(container.querySelectorAll('*'))) {
      const classes = Array.from(el.classList);
      const className = classes.join(' ');

      expect(classes).not.toContain('uppercase');
      expect(classes).not.toContain('tracking-wide');
      expect(classes).not.toContain('border-l-2');
      expect(classes).not.toContain('border-b-2');
      expect(classes).not.toContain('shadow-md');
      expect(classes).not.toContain('animate-pulse');
      expect(className).not.toContain('rounded-full px');

      // Standalone tinted fills (unprefixed bg-ctp-<color>/<opacity>) are disallowed;
      // interactive hover states inside shared Button (e.g. enabled:hover:bg-ctp-accent/90) are distinct tokens.
      for (const token of classes) {
        expect(token).not.toMatch(/^bg-ctp-[a-z]+\/\d+$/);
      }

      // Widget chrome avoids sub-12px text; the 18px AgentAvatar initials circle is its own primitive.
      if (!el.closest('[class*="w-[18px]"]')) {
        for (const token of classes) {
          expect(token).not.toMatch(/^text-\[(8|9|10|11)px\]$/);
        }
      }
    }
  }

  it('renders compact and expanded views without native tooltips or forbidden legacy styling', async () => {
    useMcpBindingStore.setState({
      bindings: [
        {
          agentId: 'a1',
          targetId: GP_ID,
          targetKind: 'group-project',
          label: 'Release Squad',
          agentName: 'curious-tapir',
        },
      ],
    });
    vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest').mockResolvedValue([
      { topic: 'general', messageCount: 2, newMessageCount: 1, latestTimestamp: '2026-10-18T10:00:00.000Z' },
    ]);
    vi.spyOn(window.clubhouse.groupProject, 'getAllMessages').mockResolvedValue([
      {
        id: 'msg_1000_a',
        sender: 'curious-tapir@app',
        topic: 'general',
        body: 'Ready to ship',
        timestamp: '2026-10-18T10:00:00.000Z',
      },
    ]);

    const compact = renderWidget();
    await screen.findByText('1 topic · 2 messages · 1 new');
    assertCleanChrome(compact.container);

    // Member row renders the 18px avatar, status dot, and matching DOT_LABEL text.
    const row = screen.getByTestId('group-project-member');
    expect(row.querySelector('[class*="w-[18px]"]')).not.toBeNull();
    const dot = row.querySelector('[data-dot]');
    expect(dot).not.toBeNull();
    expect(within(row).getByText(DOT_LABEL[dot!.getAttribute('data-dot') as AgentDot])).toBeInTheDocument();

    compact.unmount();

    widgetWidth = 900;
    const expanded = renderWidget();
    await screen.findByText('Ready to ship');
    assertCleanChrome(expanded.container);
  });
});

// ── Activity summary ────────────────────────────────────────────────

describe('GroupProjectCanvasWidget — activity summary', () => {
  it('renders singular counts without a new badge when no unread messages exist', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest').mockResolvedValue([
      { topic: 'general', messageCount: 1, newMessageCount: 0, latestTimestamp: '2026-10-18T10:00:00.000Z' },
    ]);

    renderWidget();

    await waitFor(() => {
      expect(screen.getByTestId('group-project-activity')).toHaveTextContent('1 topic · 1 message');
    });
    expect(screen.getByTestId('group-project-activity').textContent).not.toContain('new');
  });

  it('renders plural counts with the unread badge and passes per-channel read state to fetchDigest', async () => {
    useBulletinReadStore.getState().markTopicRead(GP_ID, 'general', '2026-10-18T09:00:00.000Z');
    const getDigest = vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest').mockResolvedValue([
      { topic: 'general', messageCount: 3, newMessageCount: 1, latestTimestamp: '2026-10-18T10:00:00.000Z' },
      { topic: 'tasks', messageCount: 2, newMessageCount: 1, latestTimestamp: '2026-10-18T11:00:00.000Z' },
    ]);

    renderWidget();

    await waitFor(() => {
      expect(screen.getByTestId('group-project-activity')).toHaveTextContent('2 topics · 5 messages · 2 new');
    });
    expect(getDigest).toHaveBeenCalledWith(GP_ID, { general: '2026-10-18T09:00:00.000Z' });
  });
});

// ── main.ts plugin registration & generateDisplayName ───────────────

describe('GroupProjectCanvasWidget — main.ts plugin registration', () => {
  afterEach(() => {
    deactivate();
  });

  it('registers the group-project widget with generateDisplayName and cleans up listeners on deactivate', () => {
    let registered: CanvasWidgetDescriptor | undefined;
    const disposeWidget = { dispose: vi.fn() };
    const stopProjects = vi.fn();
    const stopOperations = vi.fn();

    vi.spyOn(window.clubhouse.groupProject, 'onChanged').mockReturnValue(stopProjects);
    vi.spyOn(window.clubhouse.groupProject, 'onOperationsChanged').mockReturnValue(stopOperations);

    const ctx = { subscriptions: [] as Array<{ dispose: () => void }> } as unknown as PluginContext;
    const api = {
      canvas: {
        registerWidgetType: vi.fn((descriptor: CanvasWidgetDescriptor) => {
          registered = descriptor;
          return disposeWidget;
        }),
      },
    } as unknown as PluginAPI;

    activate(ctx, api);

    expect(registered).toBeDefined();
    expect(registered!.id).toBe('group-project');
    expect(registered!.component).toBe(GroupProjectCanvasWidget);
    expect(registered!.generateDisplayName?.({ name: 'Release Squad' })).toBe('Release Squad');
    expect(registered!.generateDisplayName?.({})).toBe('Group Project');
    expect(registered!.generateDisplayName?.({ name: '' })).toBe('Group Project');
    expect(registered!.generateDisplayName?.({ name: 42 })).toBe('Group Project');
    expect(ctx.subscriptions).toContain(disposeWidget);

    deactivate();
    expect(stopProjects).toHaveBeenCalledTimes(1);
    expect(stopOperations).toHaveBeenCalledTimes(1);
  });
});

// ── PTY injection via context hook ──────────────────────────────────

describe('GroupProjectCanvasWidget — PTY injection via context', () => {
  it('routes local injection through groupProject.injectMessage IPC without raw pty.write or inline paste escapes', async () => {
    const injectSpy = vi.spyOn(window.clubhouse.groupProject, 'injectMessage').mockResolvedValue(true);
    const ptyWriteSpy = vi.spyOn(window.clubhouse.pty, 'write');
    const mock = createMockAnnex();

    const { result } = renderHook(() => useGroupProjectContext(GP_ID, false, null, mock.annex));

    await act(async () => {
      await result.current.injectMessage('agent-1', 'Check the bulletin board');
    });

    expect(injectSpy).toHaveBeenCalledWith('agent-1', 'Check the bulletin board');
    const sentText = injectSpy.mock.calls[0][1];
    expect(sentText).not.toContain('\x1b[200~');
    expect(sentText).not.toContain('\x1b[201~');
    expect(ptyWriteSpy).not.toHaveBeenCalled();
    expect(mock.gpInjectMessage).not.toHaveBeenCalled();
  });

  it('routes remote injection through annex.gpInjectMessage without local IPC or pty.write', async () => {
    const injectSpy = vi.spyOn(window.clubhouse.groupProject, 'injectMessage');
    const ptyWriteSpy = vi.spyOn(window.clubhouse.pty, 'write');
    const mock = createMockAnnex();

    const { result } = renderHook(() => useGroupProjectContext(GP_ID, true, 'sat-1', mock.annex));

    await act(async () => {
      await result.current.injectMessage('agent-1', 'Remote nudge');
    });

    expect(mock.gpInjectMessage).toHaveBeenCalledWith('sat-1', 'agent-1', 'Remote nudge');
    expect(injectSpy).not.toHaveBeenCalled();
    expect(ptyWriteSpy).not.toHaveBeenCalled();
  });
});

// ── Message ordering (newest-first numeric ID sort) ─────────────────

describe('GroupProjectCanvasWidget — message ordering', () => {
  beforeEach(() => {
    widgetWidth = 900;
  });

  it('renders messages newest-first by numeric message ID across same-second timestamps and digit boundaries', async () => {
    // msg_9000_a vs msg_10000_b catches lexicographical localeCompare regressions ("9" > "1").
    vi.spyOn(window.clubhouse.groupProject, 'getAllMessages').mockResolvedValue([
      {
        id: 'msg_9000_a',
        sender: 'alpha@proj',
        topic: 'general',
        body: 'Older message',
        timestamp: '2026-10-18T10:00:00.000Z',
      },
      {
        id: 'msg_10001_c',
        sender: 'gamma@proj',
        topic: 'general',
        body: 'Newest message',
        timestamp: '2026-10-18T10:00:00.000Z',
      },
      {
        id: 'msg_10000_b',
        sender: 'beta@proj',
        topic: 'general',
        body: 'Middle message',
        timestamp: '2026-10-18T10:00:00.000Z',
      },
    ]);

    renderWidget();

    const newestEl = await screen.findByText('Newest message');
    const list = newestEl.closest('ul');
    expect(list).not.toBeNull();

    const items = within(list!).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('gamma'),
      expect.stringContaining('beta'),
      expect.stringContaining('alpha'),
    ]);
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Newest message'),
      expect.stringContaining('Middle message'),
      expect.stringContaining('Older message'),
    ]);
  });

  it('renders an empty-state notice when there are no messages', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'getAllMessages').mockResolvedValue([]);

    renderWidget();

    expect(await screen.findByText('No messages yet')).toBeInTheDocument();
  });
});

// ── No MCP gate ─────────────────────────────────────────────────────

describe('GroupProjectCanvasWidget — no MCP gate', () => {
  it('renders creation and project views without an MCP-disabled placeholder', async () => {
    const createView = renderWidget({ metadata: {} });
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();
    expect(screen.queryByTestId('group-project-mcp-disabled')).not.toBeInTheDocument();
    createView.unmount();

    renderWidget({ metadata: { groupProjectId: GP_ID } });
    expect(await screen.findByTestId('group-project-activity')).toBeInTheDocument();
    expect(screen.queryByTestId('group-project-mcp-disabled')).not.toBeInTheDocument();
  });
});

// ── Inline description, instructions, defaults and clear-all ────────

describe('GroupProjectCanvasWidget — inline editor, defaults and clear-all', () => {
  beforeEach(() => {
    widgetWidth = 900;
  });

  it('renders inline 5-row Description/Instructions textareas and Default permissions without legacy controls', () => {
    renderWidget();

    const desc = screen.getByLabelText('Description');
    const instr = screen.getByLabelText('Instructions');
    expect(desc).toHaveAttribute('rows', '5');
    expect(desc).toHaveAttribute('placeholder', 'What this group project is for');
    expect(desc).toHaveValue('Coordinate release tasks');
    expect(instr).toHaveAttribute('rows', '5');
    expect(instr).toHaveAttribute('placeholder', 'Rules every agent here follows');
    expect(instr).toHaveValue('Keep updates concise');

    expect(screen.getByText('Default permissions')).toBeInTheDocument();
    expect(screen.getByTestId('group-project-default-permissions-button')).toHaveTextContent('Set defaults');
    expect(screen.getByTestId('group-project-save-defaults-button')).toBeDisabled();

    // Legacy settings modal and split save buttons are absent.
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save future' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply all' })).not.toBeInTheDocument();
    expect(screen.queryByText('New connection defaults')).not.toBeInTheDocument();
  });

  it('opens WireToolPermissionsDialog from Set defaults and saves scope via approval dialog', async () => {
    const setDisabledToolsSpy = vi.spyOn(window.clubhouse.mcpBinding, 'setDisabledTools').mockResolvedValue(undefined);
    const updateSpy = vi.spyOn(window.clubhouse.groupProject, 'update');

    useMcpBindingStore.setState({
      bindings: [
        { agentId: 'a1', targetId: GP_ID, targetKind: 'group-project', label: 'Release Squad' },
        { agentId: 'a2', targetId: 'gp-other', targetKind: 'group-project', label: 'Other Group' },
        { agentId: 'a1', targetId: 'browser-1', targetKind: 'browser', label: 'Docs' },
      ],
    });

    renderWidget();

    // Cancel choice: makes no update or binding writes.
    await userEvent.clear(screen.getByLabelText('Description'));
    await userEvent.type(screen.getByLabelText('Description'), 'Updated purpose');
    const saveBtn = screen.getByTestId('group-project-save-defaults-button');
    expect(saveBtn).toBeEnabled();

    showApprovalDialogMock.mockReturnValueOnce({
      promise: Promise.resolve('cancel'),
      cleanup: () => {},
    });
    await userEvent.click(saveBtn);

    expect(showApprovalDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actions: expect.arrayContaining([
          expect.objectContaining({ value: 'cancel' }),
          expect.objectContaining({ value: 'future' }),
          expect.objectContaining({ value: 'all' }),
        ]),
      }),
    );
    expect(updateSpy).not.toHaveBeenCalled();
    expect(setDisabledToolsSpy).not.toHaveBeenCalled();

    // "future" choice: updates project metadata/text only, leaves existing bindings untouched.
    showApprovalDialogMock.mockReturnValueOnce({
      promise: Promise.resolve('future'),
      cleanup: () => {},
    });
    await userEvent.click(saveBtn);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(GP_ID, {
        description: 'Updated purpose',
        instructions: 'Keep updates concise',
        metadata: {
          defaultDisabledTools: expect.any(Array),
          defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
        },
        // Nothing was switched on.
        defaultToolsOn: [],
      });
      expect(saveBtn).toBeDisabled();
    });
    expect(setDisabledToolsSpy).not.toHaveBeenCalled();

    // Change default tool permissions via WireToolPermissionsDialog and choose "all".
    await userEvent.click(screen.getByTestId('group-project-default-permissions-button'));
    expect(screen.getByTestId('wire-tool-permissions-dialog')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('wire-permissions-enable-all'));
    await userEvent.click(screen.getByTestId('wire-permissions-save'));
    expect(screen.queryByTestId('wire-tool-permissions-dialog')).not.toBeInTheDocument();
    expect(saveBtn).toBeEnabled();

    showApprovalDialogMock.mockReturnValueOnce({
      promise: Promise.resolve('all'),
      cleanup: () => {},
    });
    await userEvent.click(saveBtn);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenLastCalledWith(GP_ID, {
        description: 'Updated purpose',
        instructions: 'Keep updates concise',
        metadata: {
          defaultDisabledTools: [],
          defaultDisabledToolsVersion: GROUP_PROJECT_DEFAULT_DISABLED_TOOLS_VERSION,
        },
        defaultToolsOn: expect.arrayContaining(['wake_agent']),
      });
      // Applies only to bindings targeting this group project.
      expect(setDisabledToolsSpy).toHaveBeenCalledTimes(1);
      expect(setDisabledToolsSpy).toHaveBeenCalledWith('a1', GP_ID, [], { turnOn: expect.arrayContaining(['wake_agent']) });
      expect(saveBtn).toBeDisabled();
    });
  });

  it('syncs inline textareas when the project updates externally', async () => {
    renderWidget();

    expect(screen.getByLabelText('Description')).toHaveValue('Coordinate release tasks');
    expect(screen.getByLabelText('Instructions')).toHaveValue('Keep updates concise');

    act(() => {
      useGroupProjectStore.setState({
        projects: [
          {
            ...BASE_PROJECT,
            description: 'Synced description',
            instructions: 'Synced instructions',
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Description')).toHaveValue('Synced description');
      expect(screen.getByLabelText('Instructions')).toHaveValue('Synced instructions');
    });
  });

  it('confirms Clear all messages through showConfirmDialog before clearing the board', async () => {
    const clearAllSpy = vi.spyOn(window.clubhouse.groupProject, 'clearAllMessages').mockResolvedValue({ removed: 1 });
    vi.spyOn(window.clubhouse.groupProject, 'getAllMessages').mockResolvedValue([
      {
        id: 'msg_1000_a',
        sender: 'alpha@proj',
        topic: 'general',
        body: 'Board message',
        timestamp: '2026-10-18T10:00:00.000Z',
      },
    ]);

    renderWidget();
    expect(await screen.findByText('Board message')).toBeInTheDocument();

    showConfirmDialogMock.mockReturnValueOnce({
      promise: Promise.resolve(false),
      cleanup: () => {},
    });
    await userEvent.click(screen.getByTestId('group-project-clear-all'));

    expect(showConfirmDialogMock).toHaveBeenCalledWith(
      'Clear every message? The description, instructions and connections stay.',
    );
    expect(clearAllSpy).not.toHaveBeenCalled();
    expect(screen.getByText('Board message')).toBeInTheDocument();

    showConfirmDialogMock.mockReturnValueOnce({
      promise: Promise.resolve(true),
      cleanup: () => {},
    });
    await userEvent.click(screen.getByTestId('group-project-clear-all'));

    await waitFor(() => expect(clearAllSpy).toHaveBeenCalledWith(GP_ID));
    expect(await screen.findByText('No messages yet')).toBeInTheDocument();
  });
});

// ── Remote GP optimistic update ─────────────────────────────────────

describe('GroupProjectCanvasWidget — remote GP optimistic update', () => {
  it('strips remote namespace prefix and merges metadata optimistically into remoteProjectStore', async () => {
    const satId = 'sat-1';
    const bareId = 'gp-remote';
    const namespacedId = `remote||${satId}||${bareId}`;
    const mock = createMockAnnex();

    useRemoteProjectStore.setState({
      remoteGroupProjects: {
        [satId]: [
          {
            id: bareId,
            name: 'Remote Squad',
            description: 'Initial',
            instructions: 'Old rules',
            createdAt: '2026-10-01T00:00:00.000Z',
            metadata: { existingFlag: true },
          },
        ],
      },
    });

    const { result } = renderHook(() => useGroupProjectContext(namespacedId, true, satId, mock.annex));

    await act(async () => {
      await result.current.update(namespacedId, {
        description: 'Updated remotely',
        metadata: { defaultDisabledTools: ['wake_agent'] },
      });
    });

    expect(mock.gpUpdate).toHaveBeenCalledWith(satId, bareId, {
      description: 'Updated remotely',
      metadata: { defaultDisabledTools: ['wake_agent'] },
    });

    const stored = useRemoteProjectStore.getState().remoteGroupProjects[satId] as GroupProject[];
    expect(stored[0].description).toBe('Updated remotely');
    expect(stored[0].metadata).toEqual({
      existingFlag: true,
      defaultDisabledTools: ['wake_agent'],
    });

    // The other computer's answer wins over what was sent.
    mock.gpUpdate.mockResolvedValueOnce({ metadata: { defaultDisabledTools: ['wake_agent', 'post_bulletin'] } });
    await act(async () => {
      await result.current.update(namespacedId, { metadata: { defaultDisabledTools: [], defaultToolsOn: ['wake_agent'] } });
    });
    expect((useRemoteProjectStore.getState().remoteGroupProjects[satId] as GroupProject[])[0].metadata)
      .toEqual({ defaultDisabledTools: ['wake_agent', 'post_bulletin'] });
  });
});

// ── Annex remote support & shared contracts ─────────────────────────

describe('GroupProjectCanvasWidget — Annex remote support', () => {
  it('declares annex permission in manifest and exposes GP IPC/snapshot contracts', () => {
    expect(manifest.id).toBe('group-project');
    expect(manifest.permissions).toContain('annex');

    expect(IPC.ANNEX_CLIENT.GP_GET).toBe('annex-client:gp-get');
    expect(IPC.ANNEX_CLIENT.GP_UPDATE).toBe('annex-client:gp-update');
    expect(IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST).toBe('annex-client:gp-bulletin-digest');
    expect(IPC.ANNEX_CLIENT.GP_BULLETIN_TOPIC).toBe('annex-client:gp-bulletin-topic');
    expect(IPC.ANNEX_CLIENT.GP_BULLETIN_ALL).toBe('annex-client:gp-bulletin-all');
    expect(IPC.ANNEX_CLIENT.GP_BULLETIN_POST).toBe('annex-client:gp-bulletin-post');
    expect(IPC.ANNEX_CLIENT.GP_SHOULDER_TAP).toBe('annex-client:gp-shoulder-tap');
    expect(IPC.ANNEX_CLIENT.GP_INJECT_MESSAGE).toBe('annex-client:gp-inject-message');
    expect(IPC.ANNEX_CLIENT.GP_GET_ROLES).toBe('annex-client:gp-get-roles');
    expect(IPC.ANNEX_CLIENT.GP_SET_ROLE).toBe('annex-client:gp-set-role');

    // Compile-time + runtime shape check on SatelliteSnapshot group-project fields.
    const snapshot: SatelliteSnapshot = {
      projects: [],
      agents: {},
      quickAgents: {},
      theme: {},
      orchestrators: {},
      pendingPermissions: [],
      lastSeq: 1,
      groupProjects: [BASE_PROJECT],
      bulletinDigests: { [GP_ID]: [] },
      groupProjectMembers: { [GP_ID]: [{ agentId: 'a1', agentName: 'curious-tapir', status: 'running' }] },
    };
    expect(snapshot.groupProjects).toHaveLength(1);
    expect(snapshot.bulletinDigests?.[GP_ID]).toEqual([]);
    expect(snapshot.groupProjectMembers?.[GP_ID]).toHaveLength(1);
  });

  it('routes app-level remote cards through activeHostId and api.annex without local IPC', async () => {
    const satId = 'sat-app';
    const bareId = 'gp-remote';
    const mock = createMockAnnex();
    mock.gpBulletinDigest.mockResolvedValue([
      { topic: 'remote-topic', messageCount: 4, newMessageCount: 2, latestTimestamp: '2026-10-18T10:00:00.000Z' },
    ]);
    const localDigestSpy = vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest');
    vi.spyOn(window.clubhouse.annexClient, 'gpGetRoles').mockResolvedValue(makeRolesView([], BASE_REVISION, bareId));

    useUIStore.setState({ activeHostId: satId });
    useRemoteProjectStore.setState({
      remoteGroupProjects: {
        [satId]: [{ ...BASE_PROJECT, id: bareId, name: 'Remote App GP', description: 'Hosted on satellite' }],
      },
      remoteGroupProjectMembers: {
        [`${satId}::${bareId}`]: [{ agentId: 'ra1', agentName: 'remote-fox', status: 'running' }],
      },
    });

    renderWidget({
      mode: 'app',
      metadata: { groupProjectId: `remote||${satId}||${bareId}` },
      annex: mock.annex,
    });

    await waitFor(() => {
      expect(screen.getByTestId('group-project-activity')).toHaveTextContent('1 topic · 4 messages · 2 new');
    });
    expect(screen.getByText('Hosted on satellite')).toBeInTheDocument();
    expect(screen.getByTestId('group-project-member-count')).toHaveTextContent('1 agent');
    expect(screen.queryByRole('button', { name: 'Open group project' })).not.toBeInTheDocument();
    expect(mock.gpBulletinDigest).toHaveBeenCalledWith(satId, bareId, {});
    expect(localDigestSpy).not.toHaveBeenCalled();
  });

  it('routes project-level remote cards through namespaced projectId via useRemoteProject', async () => {
    const satId = 'sat-proj';
    const bareId = 'gp-proj-remote';
    const mock = createMockAnnex();
    mock.gpBulletinDigest.mockResolvedValue([
      { topic: 'sync', messageCount: 1, newMessageCount: 0, latestTimestamp: '2026-10-18T10:00:00.000Z' },
    ]);
    const localDigestSpy = vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest');
    vi.spyOn(window.clubhouse.annexClient, 'gpGetRoles').mockResolvedValue(makeRolesView([], BASE_REVISION, bareId));

    useRemoteProjectStore.setState({
      remoteGroupProjects: {
        [satId]: [{ ...BASE_PROJECT, id: bareId, name: 'Remote Project GP', description: 'Project satellite' }],
      },
    });

    renderWidget({
      mode: 'project',
      projectId: `remote||${satId}||proj-1`,
      metadata: { groupProjectId: `remote||${satId}||${bareId}` },
      annex: mock.annex,
    });

    await waitFor(() => {
      expect(screen.getByTestId('group-project-activity')).toHaveTextContent('1 topic · 1 message');
    });
    expect(mock.gpBulletinDigest).toHaveBeenCalledWith(satId, bareId, {});
    expect(localDigestSpy).not.toHaveBeenCalled();
  });

  it('shows a placeholder instead of local CreationForm when a remote card has no groupProjectId', () => {
    useUIStore.setState({ activeHostId: 'sat-app' });

    renderWidget({ mode: 'app', metadata: {} });

    expect(screen.getByText('No group project selected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
  });

  it('uses local IPC when rendering in local mode without an active satellite host', async () => {
    const mock = createMockAnnex();
    const localDigestSpy = vi.spyOn(window.clubhouse.groupProject, 'getBulletinDigest').mockResolvedValue([]);
    const localAllSpy = vi.spyOn(window.clubhouse.groupProject, 'getAllMessages').mockResolvedValue([]);
    widgetWidth = 900;

    renderWidget({ mode: 'app', metadata: { groupProjectId: GP_ID }, annex: mock.annex });

    await waitFor(() => {
      expect(localDigestSpy).toHaveBeenCalledWith(GP_ID, {});
      expect(localAllSpy).toHaveBeenCalledWith(GP_ID, undefined, undefined);
    });
    expect(mock.gpBulletinDigest).not.toHaveBeenCalled();
    expect(mock.gpBulletinAll).not.toHaveBeenCalled();
  });
});

// ── Lead star toggle ────────────────────────────────────────────────

describe('GroupProjectCanvasWidget — lead star toggle', () => {
  it('demotes and promotes a member lead role via setRole without calling project update', async () => {
    useMcpBindingStore.setState({
      bindings: [
        { agentId: 'a1', targetId: GP_ID, targetKind: 'group-project', label: 'Release Squad', agentName: 'curious-tapir' },
      ],
    });
    vi.spyOn(window.clubhouse.groupProject, 'getRoles').mockResolvedValue(makeRolesView(['a1'], BASE_REVISION));
    const updateSpy = vi.spyOn(window.clubhouse.groupProject, 'update');
    const setRoleSpy = vi
      .spyOn(window.clubhouse.groupProject, 'setRole')
      .mockResolvedValueOnce(makeRolesView([], NEXT_REVISION))
      .mockResolvedValueOnce(makeRolesView(['a1'], 'c'.repeat(64)));

    renderWidget();

    const row = screen.getByTestId('group-project-member');
    const star = within(row).getByRole('button', { name: 'Lead' });
    // Waiting for the Lead badge confirms getRoles (and its roleRevision) committed before toggling.
    expect(await within(row).findByText('Lead')).toBeInTheDocument();
    expect(star).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(star);
    await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'false'));
    expect(setRoleSpy).toHaveBeenNthCalledWith(1, GP_ID, 'a1', 'lead', 'off', BASE_REVISION);
    expect(within(row).queryByText('Lead')).not.toBeInTheDocument();

    await userEvent.click(star);
    await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'));
    expect(setRoleSpy).toHaveBeenNthCalledWith(2, GP_ID, 'a1', 'lead', 'allow', NEXT_REVISION);
    expect(within(row).getByText('Lead')).toBeInTheDocument();
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

// ── CreationForm error surfacing ────────────────────────────────────

describe('GroupProjectCanvasWidget — CreationForm error surfacing', () => {
  it('surfaces create IPC errors in role="alert", preserves input, and clears the error on edit', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(window.clubhouse.groupProject, 'create').mockRejectedValue(
      new Error("No handler registered for 'group-project:create'"),
    );

    const { onUpdateMetadata } = renderWidget({ metadata: {} });

    const nameInput = screen.getByRole('textbox', { name: 'Group project name' });
    await userEvent.type(nameInput, 'Launch Team');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't create the group project. No handler registered for 'group-project:create'");
    expect(onUpdateMetadata).not.toHaveBeenCalled();
    expect(nameInput).toHaveValue('Launch Team');
    expect(errorSpy).toHaveBeenCalled();

    await userEvent.type(nameInput, ' 2');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
