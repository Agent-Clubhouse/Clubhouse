import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';

const mockIsStopping = vi.hoisted(() => vi.fn((_id?: unknown) => false));
const mockDeletion = vi.hoisted(() => ({ preview: vi.fn(), confirm: vi.fn(), recoverPending: vi.fn(async () => {}) }));
const roleService = vi.hoisted(() => ({ read: vi.fn(), submit: vi.fn(), outcome: vi.fn() }));
vi.mock('../services/human-group-roles', () => ({ humanGroupRoles: roleService }));
vi.mock('../services/group-project-delete-service', () => ({ createLocalGroupProjectDeleteService: () => mockDeletion }));
vi.mock('../services/canvas-flush', () => ({ flushOpenCanvases: vi.fn(async () => ({ complete: true })) }));
vi.mock('../services/annex-client', () => ({
  requestGroupBoard: vi.fn(async () => ({ revision: 'a'.repeat(64) })), reviewGroupBoard: vi.fn(async () => ({ operation: 'op' })),
  submitGroupBoard: vi.fn(async () => ({ state: 'settled', applied: true })), requestGroupBoardOutcome: vi.fn(async () => ({ state: 'settled', applied: true })),
  requestGroupDelete: vi.fn(async () => ({ revision: 'a'.repeat(64) })), reviewGroupDelete: vi.fn(async () => ({ operation: 'op' })),
  submitGroupDelete: vi.fn(async () => ({ state: 'pending', applied: null })), requestGroupDeleteOutcome: vi.fn(async () => ({ state: 'settled', applied: true })),
  requestGroupScopeApply: vi.fn(async () => ({ revision: 'a'.repeat(64) })), reviewGroupScopeApply: vi.fn(async () => ({ operation: 'op' })),
  submitGroupScopeApply: vi.fn(async () => ({ state: 'pending', applied: null })), requestGroupScopeApplyOutcome: vi.fn(async () => ({ state: 'settled', applied: true })),
  requestGroupScopePreview: vi.fn(async () => ({ version: 1, leaving: [], returning: [] })),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => path.join(os.tmpdir(), 'clubhouse-test') },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
}));

vi.mock('../services/group-project-registry', () => ({
  groupProjectRegistry: {
    list: vi.fn(async () => []),
    create: vi.fn(async (name: string) => ({ id: 'gp-1', name })),
    get: vi.fn(async (id: string) => ({ id, name: 'Test Project' })),
    update: vi.fn(async (id: string, fields: any) => ({ id, ...fields })),
    delete: vi.fn(async () => true),
    onChange: vi.fn(),
  },
}));

const mockBoard = {
  getDigest: vi.fn(() => []),
  getTopicMessages: vi.fn(() => []),
  getAllMessages: vi.fn(() => []),
  postMessage: vi.fn(async (_sender: string, topic: string, body: string) => ({
    id: 'msg-1', sender: 'user', topic, body, timestamp: new Date().toISOString(),
  })),
  deleteMessage: vi.fn(async () => true),
  deleteTopic: vi.fn(async () => true),
  setTopicProtected: vi.fn(),
  setLimits: vi.fn(),
  trimToLimits: vi.fn(async () => 0),
  clearAll: vi.fn(async () => 0),
  getMessageById: vi.fn(async () => null),
  estimateTrimCount: vi.fn(() => 0),
};

vi.mock('../services/group-project-bulletin', () => ({
  getBulletinBoard: vi.fn(() => mockBoard),
  destroyBulletinBoard: vi.fn(async () => undefined),
}));

vi.mock('../services/group-project-host', async () => {
  const base = await (await import('../services/__tests__/group-project-host-passthrough')).passthroughHostModule();
  return { ...base, groupProjectHost: { ...base.groupProjectHost, dismissUnknown: vi.fn(async (_id: string, _operation: string, current: () => void) => { current(); return true; }) } };
});

vi.mock('../services/clubhouse-mcp/tools/group-project-tools', () => ({
  registerGroupProjectTools: vi.fn(),
}));

vi.mock('../services/agent-registry', () => ({
  agentRegistry: {
    get: vi.fn(() => ({ orchestrator: 'claude-code', runtime: 'pty' })),
    onAuthChange: vi.fn(() => () => {}),
  },
}));

const mockPtyWrite = vi.fn();
vi.mock('../services/pty-manager', () => ({
  write: (...args: unknown[]) => mockPtyWrite(...args),
  getBuffer: vi.fn(() => ''),
  isStopping: (...args: unknown[]) => mockIsStopping(...args),
}));

const mockWriteChunkedBracketedPaste = vi.fn(async () => undefined);
const mockSubmitAfterPaste = vi.fn(async () => undefined);
vi.mock('../services/clubhouse-mcp/tools/agent-tools', () => ({
  writeChunkedBracketedPaste: (...args: unknown[]) => mockWriteChunkedBracketedPaste(...args),
  submitAfterPaste: (...args: unknown[]) => mockSubmitAfterPaste(...args),
}));

vi.mock('../orchestrators', () => ({
  getProvider: vi.fn(() => undefined),
}));

vi.mock('../services/group-project-lifecycle', () => ({
  initGroupProjectLifecycle: vi.fn(),
  setRecordDecidesMembers: vi.fn(),
}));


vi.mock('../services/annex-event-bus', () => ({
  emitGroupProjectChanged: vi.fn(),
  emitBulletinMessage: vi.fn(),
}));


vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

import { ipcMain, BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { groupProjectRegistry } from '../services/group-project-registry';
import { groupProjectHost } from '../services/group-project-host';
import { getBulletinBoard } from '../services/group-project-bulletin';
import * as annexEventBus from '../services/annex-event-bus';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { registerGroupProjectHandlers, _resetHandlersForTesting } from './group-project-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as membershipService from '../services/group-project-membership';
import * as coverageService from '../services/group-project-coverage';
import { digestSinceArg, HOST_SENDER_REFUSED_ERROR } from './validation';
import * as annexClient from '../services/annex-client';
import { hostRosterChanged, markBoardChanged, markRosterChanged, resetGroupChangeSignalForTests } from '../services/group-change-signal';
import { groupProjectRoster } from '../services/group-project-roster';

type HandlerFn = (...args: unknown[]) => unknown;
const handlers = new Map<string, HandlerFn>();

const fakeEvent = { sender: { id: 1 } } as any;

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: HandlerFn) => {
    handlers.set(channel, wrapTestHostHandler(handler));
    return undefined as any;
  });
  _resetHandlersForTesting();
  registerGroupProjectHandlers();
});

function getHandler(channel: string): HandlerFn {
  const h = handlers.get(channel);
  if (!h) throw new Error(`No handler for ${channel}. Registered: ${Array.from(handlers.keys()).join(', ')}`);
  return h;
}

describe('group-project-handlers', () => {
  it('uses the original human window for roles, one ACK-only submit and separate read-only outcome', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    const window = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? window as never : null);
    const event = { sender, senderFrame: sender.mainFrame };
    const intent = { version: 1, operation: '17551191-93a4-4c8b-82d2-22629701d891', groupProjectId: 'gp', agentId: 'member', role: 'admin', mode: 'ask', revision: 'a'.repeat(64) };
    roleService.read.mockResolvedValue({ revision: intent.revision });
    roleService.submit.mockImplementation(async (_owner, _change, current) => { current(); return { version: 1, operation: intent.operation, state: 'submitted' }; });
    roleService.outcome.mockImplementation((_owner, _id, _op, current) => { current(); return { state: 'settled', applied: true }; });
    await expect(getHandler(IPC.GROUP_PROJECT.GET_ROLES)(event, 'gp')).resolves.toEqual({ revision: intent.revision });
    await expect(getHandler(IPC.GROUP_PROJECT.SET_ROLE)(event, intent)).resolves.toEqual({ version: 1, operation: intent.operation, state: 'submitted' });
    expect(roleService.outcome).not.toHaveBeenCalled();
    expect(await getHandler(IPC.GROUP_PROJECT.GET_ROLE_OUTCOME)(event, 'gp', intent.operation)).toEqual({ state: 'settled', applied: true });
    const owner = roleService.read.mock.calls[0][0];
    expect(roleService.submit).toHaveBeenCalledWith(owner, intent, expect.any(Function));
    expect(roleService.outcome).toHaveBeenCalledWith(owner, 'gp', intent.operation, expect.any(Function));
    sender.emit('did-start-navigation');
    expect(() => roleService.submit.mock.calls[0][2]()).toThrow('human_window_required');
    await expect(async () => getHandler(IPC.GROUP_PROJECT.SET_ROLE)({ sender, senderFrame: {} }, intent)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(roleService.submit).toHaveBeenCalledTimes(1);
  });

  it('allows unknown dismissal only from the original human main window and refuses a non-main frame', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    const window = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? window as never : null);
    const dismiss = vi.mocked(groupProjectHost.dismissUnknown);
    dismiss.mockClear();
    await expect(async () => getHandler(IPC.GROUP_PROJECT.DISMISS_UNKNOWN)({ sender, senderFrame: {} }, 'gp-1', 'op-1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(dismiss).not.toHaveBeenCalled();
    await expect(getHandler(IPC.GROUP_PROJECT.DISMISS_UNKNOWN)({ sender, senderFrame: sender.mainFrame }, 'gp-1', 'op-1')).resolves.toBe(true);
    expect(dismiss).toHaveBeenCalledWith('gp-1', 'op-1', expect.any(Function));
    expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
  });

  it.each(['navigation', 'frame'] as const)('retires the original human %s during persistence before a modeled effect', async mode => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    const window = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? window as never : null);
    let release!: () => void, entered!: () => void, effects = 0;
    const ready = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(groupProjectHost.dismissUnknown).mockImplementationOnce(async (_id, _op, current) => { entered(); await barrier; current(); effects++; return true; });
    const pending = getHandler(IPC.GROUP_PROJECT.DISMISS_UNKNOWN)({ sender, senderFrame: sender.mainFrame }, 'gp-1', 'op-1');
    await ready; if (mode === 'navigation') sender.emit('did-start-navigation'); else sender.mainFrame = {};
    release(); await expect(pending).rejects.toThrow('human_window_required'); expect(effects).toBe(0);
  });

  describe('remote board retention (#3999)', () => {
    const humanWindow = () => {
      const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      const window = { isDestroyed: () => false };
      vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? window as never : null);
      return sender;
    };
    const target = { groupProjectId: 'gp_board' };
    const operation = '00000000-0000-4000-8000-000000000000';
    it('serves only the original human main frame, with one window scope for every step', async () => {
      const sender = humanWindow(), handler = getHandler(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION);
      await expect(async () => handler({ sender, senderFrame: {} }, 'aa:bb', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(annexClient.requestGroupBoard).not.toHaveBeenCalled();
      const event = { sender, senderFrame: sender.mainFrame };
      await handler(event, 'aa:bb', 'read', target);
      await handler(event, 'aa:bb', 'review', { target, revision: 'a'.repeat(64), action: 'clear', readProof: 'c'.repeat(64) });
      await handler(event, 'aa:bb', 'submit', { target, operation, admission: 'b'.repeat(64) });
      await handler(event, 'aa:bb', 'status', { target, operation });
      const scopes = [
        vi.mocked(annexClient.requestGroupBoard).mock.calls[0][2], vi.mocked(annexClient.reviewGroupBoard).mock.calls[0][2],
        vi.mocked(annexClient.submitGroupBoard).mock.calls[0][3], vi.mocked(annexClient.requestGroupBoardOutcome).mock.calls[0][3],
      ];
      expect(new Set(scopes).size).toBe(1);
      expect(vi.mocked(annexClient.reviewGroupBoard).mock.calls[0][1]).toEqual({ target, revision: 'a'.repeat(64), action: 'clear', readProof: 'c'.repeat(64) });
      sender.emit('did-start-navigation');
      expect(() => scopes[0].current()).toThrow('group_board_human_window_required');
    });
    it('refuses malformed or extra input before reaching another computer', async () => {
      const sender = humanWindow(), event = { sender, senderFrame: sender.mainFrame }, handler = getHandler(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION);
      for (const [action, raw] of [
        ['read', { groupProjectId: '../x' }],
        ['review', { target, revision: 'a'.repeat(64), action: 'clear', readProof: 'c'.repeat(64), agentId: 'agent' }],
        ['review', { target, revision: 'a'.repeat(64), action: 'retention', maxPerTopic: 0, maxTotal: 1, readProof: 'c'.repeat(64) }],
        ['submit', { target, operation, admission: 'short' }],
        ['status', { target, operation, admission: 'b'.repeat(64) }],
        ['delete', { target, operation }],
      ] as const) await expect(handler(event, 'aa:bb', action, raw)).rejects.toThrow('group_board_invalid');
      for (const fn of [annexClient.requestGroupBoard, annexClient.reviewGroupBoard, annexClient.submitGroupBoard, annexClient.requestGroupBoardOutcome]) expect(fn).not.toHaveBeenCalled();
    });
  });

  it('keeps scope APPLY human-only and bound to the original window through read/review/submit/status', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    const win = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? win as never : null);
    const handler = getHandler(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY), target = { groupProjectId: 'gp_scope' }, scope = { level: 'app', reach: 'local' };
    const operation = '00000000-0000-4000-8000-000000000000';
    await expect(async () => handler({ sender, senderFrame: {} }, 'aa', 'read', { target, scope })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.requestGroupScopeApply).not.toHaveBeenCalled();
    const event = { sender, senderFrame: sender.mainFrame };
    await handler(event, 'aa', 'read', { target, scope });
    await handler(event, 'aa', 'review', { target, scope, revision: 'a'.repeat(64), readProof: 'b'.repeat(64) });
    await handler(event, 'aa', 'submit', { target, operation, admission: 'c'.repeat(64) });
    await handler(event, 'aa', 'status', { target, operation });
    const scopes = [vi.mocked(annexClient.requestGroupScopeApply).mock.calls[0][3], vi.mocked(annexClient.reviewGroupScopeApply).mock.calls[0][2],
      vi.mocked(annexClient.submitGroupScopeApply).mock.calls[0][3], vi.mocked(annexClient.requestGroupScopeApplyOutcome).mock.calls[0][3]];
    expect(new Set(scopes).size).toBe(1);
    sender.emit('did-start-navigation'); expect(() => scopes[0].current()).toThrow('human_window_required');
    await expect(handler(event, 'aa', 'status', { target, operation, admission: 'c'.repeat(64) })).rejects.toThrow();
  });

  it('keeps group delete human-only and bound to the original window through read/review/submit/status', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    const win = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? win as never : null);
    const handler = getHandler(IPC.GROUP_PROJECT.REMOTE_DELETE), target = { groupProjectId: 'gp_delete' };
    const operation = '00000000-0000-4000-8000-000000000000';
    await expect(async () => handler({ sender, senderFrame: {} }, 'aa', 'read', { target })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.requestGroupDelete).not.toHaveBeenCalled();
    const event = { sender, senderFrame: sender.mainFrame };
    await handler(event, 'aa', 'read', { target });
    await handler(event, 'aa', 'review', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64) });
    await handler(event, 'aa', 'submit', { target, operation, admission: 'c'.repeat(64) });
    await handler(event, 'aa', 'status', { target, operation });
    const scopes = [vi.mocked(annexClient.requestGroupDelete).mock.calls[0][2], vi.mocked(annexClient.reviewGroupDelete).mock.calls[0][2],
      vi.mocked(annexClient.submitGroupDelete).mock.calls[0][3], vi.mocked(annexClient.requestGroupDeleteOutcome).mock.calls[0][3]];
    expect(new Set(scopes).size).toBe(1);
    sender.emit('did-start-navigation'); expect(() => scopes[0].current()).toThrow('human_window_required');
    await expect(handler(event, 'aa', 'status', { target, operation, admission: 'c'.repeat(64) })).rejects.toThrow();
  });

  it('refuses malformed or extra scope APPLY and delete input before reaching another computer', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false }), win = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? win as never : null);
    const event = { sender, senderFrame: sender.mainFrame }, target = { groupProjectId: 'gp' }, scope = { level: 'app', reach: 'local' }, revision = 'a'.repeat(64), readProof = 'b'.repeat(64), operation = '00000000-0000-4000-8000-000000000000';
    for (const raw of [undefined, null, target, { target }, { target, scope: 'app' }, { target, scope, extra: 1 }]) await expect(getHandler(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY)(event, 'aa', 'read', raw)).rejects.toThrow('group_scope_apply_invalid');
    for (const raw of [undefined, null, target, { target, extra: 1 }]) await expect(getHandler(IPC.GROUP_PROJECT.REMOTE_DELETE)(event, 'aa', 'read', raw)).rejects.toThrow('group_delete_invalid');
    for (const [channel, code, change] of [[IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, 'group_scope_apply_invalid', { target, scope, revision, readProof }], [IPC.GROUP_PROJECT.REMOTE_DELETE, 'group_delete_invalid', { target, revision, readProof }]] as const) {
      for (const [action, raw] of [['review', { ...change, extra: 1 }], ['review', { ...change, readProof: 'short' }], ['review', { ...change, revision: 'short' }], ['submit', { target, operation, admission: 'short' }], ['status', { target, operation: 'short' }],
        ['status', { target, operation, admission: readProof }], ['other', { target, operation }]] as const) await expect(getHandler(channel)(event, 'aa', action, raw)).rejects.toThrow(code);
    }
    for (const fn of [annexClient.requestGroupScopeApply, annexClient.reviewGroupScopeApply, annexClient.submitGroupScopeApply, annexClient.requestGroupScopeApplyOutcome,
      annexClient.requestGroupDelete, annexClient.reviewGroupDelete, annexClient.submitGroupDelete, annexClient.requestGroupDeleteOutcome]) expect(fn).not.toHaveBeenCalled();
  });

  describe('remote scope preview (#3999)', () => {
    const humanWindow = () => {
      const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      const window = { isDestroyed: () => false };
      vi.mocked(BrowserWindow.fromWebContents).mockImplementation(contents => contents === sender as unknown ? window as never : null);
      return sender;
    };
    const scope = { level: 'app', reach: 'network' };
    it('serves only a human main frame and forwards exactly the target and scope, changing nothing locally', async () => {
      const sender = humanWindow(), handler = getHandler(IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW);
      await expect(async () => handler({ sender, senderFrame: {} }, 'aa:bb', 'gp_scope', scope)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(annexClient.requestGroupScopePreview).not.toHaveBeenCalled();
      await handler({ sender, senderFrame: sender.mainFrame }, 'aa:bb', 'gp_scope', scope);
      expect(vi.mocked(annexClient.requestGroupScopePreview).mock.calls[0].slice(0, 3)).toEqual(['aa:bb', { groupProjectId: 'gp_scope' }, scope]);
      for (const fn of [groupProjectHost.previewScope, groupProjectHost.setScope, groupProjectHost.update]) expect(fn).not.toHaveBeenCalled();
    });
    it('refuses malformed or extra input before reaching another computer', async () => {
      const sender = humanWindow(), event = { sender, senderFrame: sender.mainFrame }, handler = getHandler(IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW);
      for (const [id, raw] of [['../x', scope], ['gp_scope', { ...scope, confirmLeaving: [] }], ['gp_scope', { level: 'project', reach: 'local' }], ['gp_scope', null]] as const) {
        await expect(handler(event, 'aa:bb', id, raw)).rejects.toThrow('group_scope_invalid');
      }
      expect(annexClient.requestGroupScopePreview).not.toHaveBeenCalled();
    });
    it('leaves the local preview as it was: the host answer, unchanged', async () => {
      const answer = { scope: { level: 'app', reach: 'local' }, leaving: [{ address: 'a', name: 'A' }], returning: [] };
      vi.mocked(groupProjectHost.previewScope).mockResolvedValueOnce(answer as never);
      const result = await getHandler(IPC.GROUP_PROJECT.PREVIEW_SCOPE)(fakeEvent, 'gp-1', { level: 'app', reach: 'local' });
      expect(result).toBe(answer); expect(JSON.stringify(result)).toBe(JSON.stringify(answer));
      expect(annexClient.requestGroupScopePreview).not.toHaveBeenCalled();
    });
    it('rewrites GroupBoardHumanWindowError from window retirement to group_scope_human_window_required, but not a plain Error with that message', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW);

      const retiredSender = humanWindow();
      vi.mocked(annexClient.requestGroupScopePreview).mockImplementationOnce(async (_host, _target, _scope, window) => {
        retiredSender.emit('did-start-navigation');
        window.current();
        return { version: 1, leaving: [], returning: [] } as never;
      });
      await expect(handler({ sender: retiredSender, senderFrame: retiredSender.mainFrame }, 'aa:bb', 'gp_scope', scope))
        .rejects.toThrow('group_scope_human_window_required');

      const liveSender = humanWindow();
      vi.mocked(annexClient.requestGroupScopePreview).mockRejectedValueOnce(new Error('group_board_human_window_required'));
      await expect(handler({ sender: liveSender, senderFrame: liveSender.mainFrame }, 'aa:bb', 'gp_scope', scope))
        .rejects.toThrow('group_board_human_window_required');
    });
  });

  it('attributes a person own-grant IPC toggle explicitly at the write boundary', async () => {
    await getHandler(IPC.GROUP_PROJECT.SET_OWN_GRANT)(fakeEvent, 'gp-1', 'deliver', 'off');
    expect(groupProjectHost.update).toHaveBeenCalledWith('gp-1', { metadata: { grants: { deliver: 'off', wake: 'allow', actions: 'allow' } } }, { author: { label: 'user' } });
  });

  // ── Registration ──────────────────────────────────────────────────────

  it('registers all expected IPC handlers', () => {
    const expectedChannels = [
      IPC.GROUP_PROJECT.LIST,
      IPC.GROUP_PROJECT.CREATE,
      IPC.GROUP_PROJECT.GET,
      IPC.GROUP_PROJECT.UPDATE,
      IPC.GROUP_PROJECT.DELETE,
      IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST,
      IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES,
      IPC.GROUP_PROJECT.GET_ALL_MESSAGES,
      IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE,
      IPC.GROUP_PROJECT.DELETE_MESSAGE,
      IPC.GROUP_PROJECT.DELETE_TOPIC,
      IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION,
      IPC.GROUP_PROJECT.GET_RETENTION_CONFIG,
      IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG,
      IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION,
      IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW,
      IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY,
      IPC.GROUP_PROJECT.REMOTE_DELETE,
      IPC.GROUP_PROJECT.INJECT_MESSAGE,
    ];
    for (const channel of expectedChannels) {
      expect(handlers.has(channel), `Missing handler for ${channel}`).toBe(true);
    }
  });

  it('is idempotent — second call does not re-register', () => {
    const callCount = vi.mocked(ipcMain.handle).mock.calls.length;
    registerGroupProjectHandlers();
    expect(vi.mocked(ipcMain.handle).mock.calls.length).toBe(callCount);
  });

  it('registers handlers on their own (regression: fresh-Mac silent create failure)', () => {
    // Group-project creation is a local feature registered on its own, apart
    // from the MCP tools.
    handlers.clear();
    vi.mocked(ipcMain.handle).mockClear();
    _resetHandlersForTesting();
    registerGroupProjectHandlers();
    expect(ipcMain.handle).toHaveBeenCalled();
    expect(handlers.has(IPC.GROUP_PROJECT.CREATE)).toBe(true);
    expect(handlers.has(IPC.GROUP_PROJECT.LIST)).toBe(true);
  });

  it('subscribes to registry onChange for broadcast', () => {
    expect(groupProjectRegistry.onChange).toHaveBeenCalled();
  });

  it('tells windows of board and roster changes, and refreshes a host\'s saved rosters before they ask (#5470)', () => {
    resetGroupChangeSignalForTests();
    _resetHandlersForTesting();
    registerGroupProjectHandlers();
    vi.useFakeTimers();
    try {
      markBoardChanged(['gp-1']);
      markRosterChanged(null);
      vi.advanceTimersByTime(100);
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.GROUP_PROJECT.BULLETIN_CHANGED, ['gp-1']);
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.GROUP_PROJECT.ROSTER_CHANGED, null);

      const order: string[] = [];
      const hostChanged = vi.spyOn(groupProjectRoster, 'hostChanged').mockImplementation(() => { order.push('saved'); });
      vi.mocked(broadcastToAllWindows).mockImplementation(() => { order.push('windows'); });
      hostRosterChanged('AA:BB', ['gp-2']);
      expect(hostChanged).toHaveBeenCalledWith('aa:bb', ['gp-2']);
      expect(broadcastToAllWindows).toHaveBeenLastCalledWith(IPC.GROUP_PROJECT.ROSTER_CHANGED, ['gp-2']);
      expect(order).toEqual(['saved', 'windows']);
    } finally {
      vi.useRealTimers();
      resetGroupChangeSignalForTests();
    }
  });

  it('broadcasts project list when onChange fires', async () => {
    const projects = [{ id: 'gp-1', name: 'Test' }];
    vi.mocked(groupProjectRegistry.list).mockResolvedValue(projects as any);
    const onChangeCallback = vi.mocked(groupProjectRegistry.onChange).mock.calls[0][0];
    onChangeCallback();
    // Allow the async broadcast to settle
    await vi.waitFor(() => {
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.GROUP_PROJECT.CHANGED, projects);
    });
  });

  // ── LIST ──────────────────────────────────────────────────────────────

  describe('LIST', () => {
    it('returns list of projects', async () => {
      const projects = [{ id: 'gp-1', name: 'Project A' }];
      vi.mocked(groupProjectRegistry.list).mockResolvedValue(projects as any);
      const handler = getHandler(IPC.GROUP_PROJECT.LIST);
      const result = await handler(fakeEvent);
      expect(result).toEqual(projects);
    });
  });

  // ── CREATE ────────────────────────────────────────────────────────────

  describe('CREATE', () => {
    it('creates project and emits event', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.CREATE);
      const result = await handler(fakeEvent, 'My Project');
      expect(groupProjectRegistry.create).toHaveBeenCalledWith('My Project', undefined);
      expect(annexEventBus.emitGroupProjectChanged).toHaveBeenCalledWith('created', { id: 'gp-1', name: 'My Project' });
      expect(result).toEqual({ id: 'gp-1', name: 'My Project' });
    });

    it('forwards explicit scope and project context to the authoritative registry validator', async () => {
      const options = { projectId: 'p1', scope: { level: 'app', reach: 'local' } };
      await getHandler(IPC.GROUP_PROJECT.CREATE)(fakeEvent, 'App team', options);
      expect(groupProjectRegistry.create).toHaveBeenCalledWith('App team', options);
    });

    it.each([{ options: null }, { options: 'p1' }, { options: [] }])('rejects malformed creation options $options', ({ options }) => {
      expect(() => getHandler(IPC.GROUP_PROJECT.CREATE)(fakeEvent, 'Team', options)).toThrow();
      expect(groupProjectRegistry.create).not.toHaveBeenCalled();
    });

    it('rejects missing name argument', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.CREATE);
      expect(() => handler(fakeEvent)).toThrow();
    });

    it('rejects non-string name argument', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.CREATE);
      expect(() => handler(fakeEvent, 123)).toThrow();
    });
  });

  // ── GET ───────────────────────────────────────────────────────────────

  describe('GET', () => {
    it('returns project by ID', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET);
      const result = await handler(fakeEvent, 'gp-1');
      expect(groupProjectRegistry.get).toHaveBeenCalledWith('gp-1');
      expect(result).toEqual({ id: 'gp-1', name: 'Test Project' });
    });

    it('rejects missing ID', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET);
      expect(() => handler(fakeEvent)).toThrow();
    });
  });

  // ── UPDATE ────────────────────────────────────────────────────────────

  describe('UPDATE', () => {
    it('updates project and emits event', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.UPDATE);
      const fields = { name: 'Updated Name' };
      const result = await handler(fakeEvent, 'gp-1', fields);
      expect(groupProjectRegistry.update).toHaveBeenCalledWith('gp-1', fields);
      expect(annexEventBus.emitGroupProjectChanged).toHaveBeenCalledWith('updated', { id: 'gp-1', name: 'Updated Name', writeOutcome: { status: 'applied' } });
      expect(result).toEqual({ id: 'gp-1', name: 'Updated Name', writeOutcome: { status: 'applied' } });
    });

    it('does not emit event when update returns null', async () => {
      vi.mocked(groupProjectRegistry.update).mockResolvedValue(null as any);
      const handler = getHandler(IPC.GROUP_PROJECT.UPDATE);
      await handler(fakeEvent, 'nonexistent', { name: 'x' });
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('rejects missing fields argument', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.UPDATE);
      expect(() => handler(fakeEvent, 'gp-1')).toThrow();
    });

    it('rejects non-object fields', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.UPDATE);
      expect(() => handler(fakeEvent, 'gp-1', 'not-an-object')).toThrow();
    });
  });

  // ── DELETE ────────────────────────────────────────────────────────────

  describe('DELETE', () => {
    it('requires the reviewed token and reports deletion only after confirmation', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE);
      mockDeletion.confirm.mockResolvedValue(undefined);
      const result = await handler(fakeEvent, 'gp-1', 'review-token');
      expect(mockDeletion.confirm).toHaveBeenCalledWith('gp-1', 1, 'review-token');
      // The host emits this once when the deletion journal begins; the mock
      // confirmation above does not run the real host cascade.
      for (const [listener] of vi.mocked(groupProjectHost.onChange).mock.calls) {
        listener({ groupProjectId: 'gp-1', seq: 1, part: 'deleted', project: { id: 'gp-1', name: 'Test Project' } } as never);
      }
      expect(annexEventBus.emitGroupProjectChanged).toHaveBeenCalledWith('deleted', { id: 'gp-1', name: 'Test Project' });
      expect(result).toBe(true);
    });

    it('does not report deletion when confirmation fails', async () => {
      mockDeletion.confirm.mockRejectedValueOnce(new Error('stale impact'));
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE);
      await expect(handler(fakeEvent, 'gp-1', 'old-token')).rejects.toThrow('stale impact');
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('rejects an unchecked delete without a token', () => {
      expect(() => getHandler(IPC.GROUP_PROJECT.DELETE)(fakeEvent, 'gp-1')).toThrow();
      expect(mockDeletion.confirm).not.toHaveBeenCalled();
    });

    it('returns the impact after asking open canvases to flush', async () => {
      mockDeletion.preview.mockResolvedValueOnce({ token: 'review-token' });
      await expect(getHandler(IPC.GROUP_PROJECT.PREVIEW_DELETE)(fakeEvent, 'gp-1')).resolves.toEqual({ token: 'review-token', incompleteWindows: false });
      expect(mockDeletion.preview).toHaveBeenCalledWith('gp-1', 1);
    });

    it('rejects missing ID', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE);
      expect(() => handler(fakeEvent)).toThrow();
    });
  });

  // ── Bulletin Board ────────────────────────────────────────────────────

  describe('GET_BULLETIN_DIGEST', () => {
    it('returns digest from bulletin board', async () => {
      const digest = [{ topic: 'progress', messageCount: 5 }];
      mockBoard.getDigest.mockReturnValue(digest);
      const handler = getHandler(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST);
      const result = await handler(fakeEvent, 'gp-1');
      expect(getBulletinBoard).toHaveBeenCalledWith('gp-1');
      expect(result).toEqual(digest);
    });

    it('passes since parameter when provided', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST);
      await handler(fakeEvent, 'gp-1', '2026-03-28T00:00:00Z');
      expect(mockBoard.getDigest).toHaveBeenCalledWith('2026-03-28T00:00:00Z');
    });

    it('passes undefined since when omitted', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST);
      await handler(fakeEvent, 'gp-1');
      expect(mockBoard.getDigest).toHaveBeenCalledWith(undefined);
    });
  });

  describe('GET_TOPIC_MESSAGES', () => {
    it('returns messages for a topic', async () => {
      const messages = [{ id: 'msg-1', topic: 'progress', body: 'hello' }];
      mockBoard.getTopicMessages.mockReturnValue(messages);
      const handler = getHandler(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES);
      const result = await handler(fakeEvent, 'gp-1', 'progress');
      expect(mockBoard.getTopicMessages).toHaveBeenCalledWith('progress', undefined, undefined);
      expect(result).toEqual(messages);
    });

    it('passes since and limit parameters', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES);
      await handler(fakeEvent, 'gp-1', 'progress', '2026-03-28T00:00:00Z', 10);
      expect(mockBoard.getTopicMessages).toHaveBeenCalledWith('progress', '2026-03-28T00:00:00Z', 10);
    });

    it('rejects missing topic', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES);
      expect(() => handler(fakeEvent, 'gp-1')).toThrow();
    });
  });

  describe('GET_ALL_MESSAGES', () => {
    it('returns all messages', async () => {
      const messages = [{ id: 'msg-1', body: 'hello' }];
      mockBoard.getAllMessages.mockReturnValue(messages);
      const handler = getHandler(IPC.GROUP_PROJECT.GET_ALL_MESSAGES);
      const result = await handler(fakeEvent, 'gp-1');
      expect(mockBoard.getAllMessages).toHaveBeenCalledWith(undefined, undefined);
      expect(result).toEqual(messages);
    });

    it('passes since and limit', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.GET_ALL_MESSAGES);
      await handler(fakeEvent, 'gp-1', '2026-03-28T00:00:00Z', 50);
      expect(mockBoard.getAllMessages).toHaveBeenCalledWith('2026-03-28T00:00:00Z', 50);
    });
  });

  describe('POST_BULLETIN_MESSAGE', () => {
    it('posts message and emits event', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE);
      const result = await handler(fakeEvent, 'gp-1', 'progress', 'Done!');
      expect(mockBoard.postMessage).toHaveBeenCalledWith('user', 'progress', 'Done!');
      expect(annexEventBus.emitBulletinMessage).toHaveBeenCalledWith('gp-1', expect.objectContaining({ topic: 'progress', body: 'Done!' }));
      expect(result).toMatchObject({ id: 'msg-1', topic: 'progress', body: 'Done!' });
    });

    it('rejects missing body', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE);
      expect(() => handler(fakeEvent, 'gp-1', 'progress')).toThrow();
    });

    it('rejects missing topic', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE);
      expect(() => handler(fakeEvent, 'gp-1')).toThrow();
    });
  });

  // ── Shoulder Tap ──────────────────────────────────────────────────────

  describe('DELETE_MESSAGE', () => {
    it('calls board.deleteMessage and returns result', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE_MESSAGE);
      const result = await handler(fakeEvent, 'gp-1', 'progress', 'msg-42');
      expect(getBulletinBoard).toHaveBeenCalledWith('gp-1');
      expect(mockBoard.deleteMessage).toHaveBeenCalledWith('progress', 'msg-42');
      expect(result).toBe(true);
    });

    it('rejects missing messageId', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE_MESSAGE);
      expect(() => handler(fakeEvent, 'gp-1', 'progress')).toThrow();
    });
  });

  // ── Delete Topic ──────────────────────────────────────────────────────

  describe('DELETE_TOPIC', () => {
    it('calls board.deleteTopic and returns result', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE_TOPIC);
      const result = await handler(fakeEvent, 'gp-1', 'old-topic');
      expect(mockBoard.deleteTopic).toHaveBeenCalledWith('old-topic');
      expect(result).toBe(true);
    });

    it('rejects missing topic', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.DELETE_TOPIC);
      expect(() => handler(fakeEvent, 'gp-1')).toThrow();
    });
  });

  // ── Topic Protection ──────────────────────────────────────────────────

  describe('SET_TOPIC_PROTECTION', () => {
    it('sets topic protection and returns true', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION);
      const result = await handler(fakeEvent, 'gp-1', 'important', true);
      expect(mockBoard.setTopicProtected).toHaveBeenCalledWith('important', true);
      expect(result).toBe(true);
    });

    it('rejects missing boolean argument', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION);
      expect(() => handler(fakeEvent, 'gp-1', 'topic')).toThrow();
    });
  });

  // ── Retention Config ──────────────────────────────────────────────────

  describe('GET_RETENTION_CONFIG', () => {
    it('returns defaults when metadata is empty', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue({ id: 'gp-1', name: 'Test', metadata: {} } as any);
      const handler = getHandler(IPC.GROUP_PROJECT.GET_RETENTION_CONFIG);
      const result = await handler(fakeEvent, 'gp-1');
      expect(result).toEqual({ maxPerTopic: 500, maxTotal: 2500 });
    });

    it('returns overrides from metadata', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue({
        id: 'gp-1', name: 'Test', metadata: { maxPerTopic: 2000, maxTotal: 10000 },
      } as any);
      const handler = getHandler(IPC.GROUP_PROJECT.GET_RETENTION_CONFIG);
      const result = await handler(fakeEvent, 'gp-1');
      expect(result).toEqual({ maxPerTopic: 2000, maxTotal: 10000 });
    });
  });

  describe('SAVE_RETENTION_CONFIG', () => {
    it('updates registry metadata and calls board.setLimits', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG);
      const result = await handler(fakeEvent, 'gp-1', 2000, 10000);
      expect(groupProjectRegistry.update).toHaveBeenCalledWith('gp-1', {
        metadata: { maxPerTopic: 2000, maxTotal: 10000 },
      });
      expect(mockBoard.setLimits).toHaveBeenCalledWith(2000, 10000);
      expect(mockBoard.trimToLimits).toHaveBeenCalled();
      expect(result).toEqual({ saved: true, trimmed: 0 });
    });

    it('rejects non-integer values', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG);
      expect(() => handler(fakeEvent, 'gp-1', 'bad', 100)).toThrow();
    });
  });

  // ── Inject Message ────────────────────────────────────────────────────

  describe('INJECT_MESSAGE', () => {
    it('uses chunked paste for multi-line PTY messages', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.INJECT_MESSAGE);
      await handler(fakeEvent, 'agent-1', 'line1\nline2');
      // Terminal delivery is unchanged: a bracketed paste, then Enter.
      const writes = mockPtyWrite.mock.calls.map((c) => c[1]);
      expect(writes).toContain('\x1b[200~');
      expect(writes).toContain('line1\nline2');
      expect(writes).toContain('\x1b[201~');
      expect(writes).toContain('\r');
    });

    it('uses simple write for single-line PTY messages', async () => {
      const handler = getHandler(IPC.GROUP_PROJECT.INJECT_MESSAGE);
      await handler(fakeEvent, 'agent-1', 'hello');
      expect(mockPtyWrite).toHaveBeenCalledWith('agent-1', 'hello');
      expect(mockPtyWrite).toHaveBeenCalledWith('agent-1', '\r');
    });

    it('rejects missing message', () => {
      const handler = getHandler(IPC.GROUP_PROJECT.INJECT_MESSAGE);
      expect(() => handler(fakeEvent, 'agent-1')).toThrow();
    });
  });
});

// ── digestSinceArg validator ────────────────────────────────────────

describe('digestSinceArg', () => {
  const validate = digestSinceArg();

  it('accepts undefined', () => {
    expect(validate(undefined, 'arg2')).toBeUndefined();
  });

  it('treats null as absent', () => {
    expect(validate(null, 'arg2')).toBeUndefined();
  });

  it('accepts a single ISO timestamp string', () => {
    expect(validate('2026-07-25T10:00:00.000Z', 'arg2')).toBe('2026-07-25T10:00:00.000Z');
  });

  it('accepts a per-topic map', () => {
    const map = { general: '2026-07-25T10:00:00.000Z', tasks: '2026-07-25T11:00:00.000Z' };
    expect(validate(map, 'arg2')).toEqual(map);
  });

  it('accepts an empty map', () => {
    expect(validate({}, 'arg2')).toEqual({});
  });

  it('rejects arrays', () => {
    expect(() => validate(['2026-07-25T10:00:00.000Z'], 'arg2')).toThrow('must be a string or an object');
  });

  it('rejects numbers', () => {
    expect(() => validate(42, 'arg2')).toThrow('must be a string or an object');
  });

  it('rejects non-string map values', () => {
    expect(() => validate({ general: 42 }, 'arg2')).toThrow('arg2.general must be a string');
    expect(() => validate({ general: { nested: 'x' } }, 'arg2')).toThrow('arg2.general must be a string');
  });

  it('rejects an oversized map', () => {
    const map: Record<string, string> = {};
    for (let i = 0; i < 501; i++) map[`topic${i}`] = '2026-07-25T10:00:00.000Z';
    expect(() => validate(map, 'arg2')).toThrow('at most 500 entries');
  });

  it('accepts a map at exactly the entry limit', () => {
    const map: Record<string, string> = {};
    for (let i = 0; i < 500; i++) map[`topic${i}`] = '2026-07-25T10:00:00.000Z';
    expect(Object.keys(validate(map, 'arg2') as Record<string, string>)).toHaveLength(500);
  });

  it('rejects oversized topic keys', () => {
    expect(() => validate({ ['x'.repeat(257)]: '2026-07-25T10:00:00.000Z' }, 'arg2'))
      .toThrow('topic keys must be at most 256 characters');
  });

  it('rejects oversized timestamps', () => {
    expect(() => validate('x'.repeat(65), 'arg2')).toThrow('at most 64 characters');
    expect(() => validate({ general: 'x'.repeat(65) }, 'arg2')).toThrow('arg2.general must be at most 64 characters');
  });

  it('rejects prototype-polluting keys', () => {
    const payload = JSON.parse('{"__proto__": {"polluted": true}, "general": "2026-07-25T10:00:00.000Z"}');
    expect(() => validate(payload, 'arg2')).toThrow('may not contain the key');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    expect(() => validate({ constructor: '2026-07-25T10:00:00.000Z' }, 'arg2'))
      .toThrow('may not contain the key "constructor"');
    expect(() => validate({ prototype: '2026-07-25T10:00:00.000Z' }, 'arg2'))
      .toThrow('may not contain the key "prototype"');
  });
});


describe('change status IPC (#3550)', () => {
  it('reads one group project\'s operations from the host, and rejects anything but an id', async () => {
    const operations = { operations: [{ id: 'w1', groupProjectId: 'gp-1', op: 'update', section: 'details', author: { label: 'user' }, since: 't', outcome: { status: 'applied' } }], omittedQueued: 0 };
    vi.mocked(groupProjectHost.operations).mockResolvedValueOnce(operations as never);
    expect(await getHandler(IPC.GROUP_PROJECT.GET_OPERATIONS)(fakeEvent, 'gp-1')).toEqual(operations);
    expect(groupProjectHost.operations).toHaveBeenLastCalledWith('gp-1');
    expect(() => getHandler(IPC.GROUP_PROJECT.GET_OPERATIONS)(fakeEvent, 42)).toThrow('must be a string');
  });

  it('tells every window which group project\'s changes moved', () => {
    const [listener] = vi.mocked(groupProjectHost.onOperationsChanged).mock.calls.at(-1)!;
    listener('gp-1');
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.GROUP_PROJECT.OPERATIONS_CHANGED, 'gp-1');
  });
});

describe('membership policy IPC (#3546)', () => {
  const view = { groupProjectId: 'gp-1', managed: true, autoJoin: false, members: [], excluded: [] };

  it('passes one create request with both toggles and host-relative exclusions to the host', async () => {
    const options = { scope: { level: 'project' as const, projectId: 'proj', reach: 'network' as const }, membership: { autoJoin: true, includeLinkedComputers: true, excluded: ['excluded@computer'] } };
    await getHandler(IPC.GROUP_PROJECT.CREATE)(fakeEvent, 'Team', options);
    expect(groupProjectHost.create).toHaveBeenCalledWith('Team', options);
  });

  it('reads verified coverage for every group from the coverage service, read-only', async () => {
    const list = vi.spyOn(coverageService, 'listCoverage').mockResolvedValue([]);
    expect(await getHandler(IPC.GROUP_PROJECT.GET_COVERAGE)(fakeEvent)).toEqual([]);
    expect(list).toHaveBeenLastCalledWith(undefined);
    await getHandler(IPC.GROUP_PROJECT.GET_COVERAGE)(fakeEvent, 'gp-1');
    expect(list).toHaveBeenLastCalledWith('gp-1');
    list.mockRestore();
  });

  it('previews the selected ongoing policy and exclusions through the membership service', async () => {
    const preview = vi.spyOn(membershipService, 'previewAutoJoin').mockResolvedValue({ coverage: { groupProjectId: 'preview', scoped: true, copies: [], localUnknown: false, complete: true, repositoryMatches: [] }, wouldJoin: [], unreadableProjects: [] });
    const scope = { level: 'project', projectId: 'proj', reach: 'network' };
    const options = { autoJoin: true, includeLinkedComputers: false, excluded: ['agent'] };
    await getHandler(IPC.GROUP_PROJECT.PREVIEW_AUTO_JOIN)(fakeEvent, scope, options);
    expect(preview).toHaveBeenCalledWith(scope, options);
    preview.mockRestore();
  });

  it.each([
    { autoJoin: true, includeLinkedComputers: true },
    { autoJoin: false, includeLinkedComputers: true },
    { autoJoin: true, includeLinkedComputers: false },
  ])('delegates toggle changes to the host-enforced membership service: %j', async (options) => {
    const set = vi.spyOn(membershipService, 'setAutomaticMembership').mockResolvedValue(view);
    expect(await getHandler(IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP)(fakeEvent, 'gp-1', options)).toEqual(view);
    expect(set).toHaveBeenCalledWith('gp-1', options);
    set.mockRestore();
  });

  it('propagates host-only refusal without trying another writer', async () => {
    const set = vi.spyOn(membershipService, 'setAutomaticMembership').mockRejectedValue(new Error('Only the computer that holds this group project can change automatic membership.'));
    await expect(getHandler(IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP)(fakeEvent, 'gp-1', { autoJoin: true, includeLinkedComputers: true })).rejects.toThrow('Only the computer that holds this group project');
    set.mockRestore();
  });

  it('passes the exact unlink review list, and propagates stale refusal', async () => {
    const confirm = vi.spyOn(membershipService, 'confirmUnlinkedMembers').mockResolvedValue(view);
    await getHandler(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS)(fakeEvent, 'gp-1', { confirmLeaving: ['agent@computer'] });
    expect(confirm).toHaveBeenCalledWith('gp-1', ['agent@computer']);
    confirm.mockRejectedValue(new Error('Review the change again.'));
    await expect(getHandler(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS)(fakeEvent, 'gp-1', { confirmLeaving: [] })).rejects.toThrow('Review the change again');
    confirm.mockRestore();
  });

  it('refuses malformed unlink addresses before invoking the service', () => {
    const confirm = vi.spyOn(membershipService, 'confirmUnlinkedMembers');
    expect(() => getHandler(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS)(fakeEvent, 'gp-1', { confirmLeaving: [42] })).toThrow(/member addresses/);
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});


it('marks remote create as a person only at the human IPC boundary', async () => {
  const { groupProjectRemoteCreate } = await import('../services/group-project-remote-create');
  const create = vi.spyOn(groupProjectRemoteCreate, 'createOn').mockResolvedValue({ status: 'waiting', requestId: 'request', host: 'other', hostName: 'Other', expiresAt: 'future' });
  try {
    await getHandler(IPC.GROUP_PROJECT.CREATE_ON_HOST)({}, 'other', 'Team', undefined, undefined);
    expect(create).toHaveBeenCalledWith('other', 'Team', undefined, undefined, { kind: 'person' });
  } finally { create.mockRestore(); }
});

vi.mock('../services/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/agent-runtime')>();
  return { ...actual, getAgentRuntime: vi.fn(actual.getAgentRuntime) };
});
import { getAgentRuntime } from '../services/agent-runtime';
import { AgentStoppingError } from '../services/agent-runtime/agent-stopping';

it.each(['sent', 'asleep', 'stopping', 'error'] as const)('chat IPC injection: %s', async (mode) => {
  const failure = mode === 'stopping' ? new AgentStoppingError('chat') : new Error('ordinary failure');
  const sendMessage = vi.fn(async () => {
    if (mode === 'stopping' || mode === 'error') throw failure;
    return { delivery: 'prompt' as const };
  });
  vi.mocked(getAgentRuntime).mockReturnValueOnce({ agentId: 'chat', kind: 'chat', isRunning: () => mode !== 'asleep', getState: () => 'idle', sendMessage } as never);
  const work = getHandler(IPC.GROUP_PROJECT.INJECT_MESSAGE)(fakeEvent, 'chat', 'hello');
  if (mode === 'sent') {
    await expect(work).resolves.toBe(true);
    expect(sendMessage).toHaveBeenCalledWith('hello', { source: 'group_project' });
  } else if (mode === 'asleep') {
    await expect(work).rejects.toThrow('Agent chat is not running');
    expect(sendMessage).not.toHaveBeenCalled();
  } else await expect(work).rejects.toThrow(failure.message);
});
