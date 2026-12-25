import { describe, it, expect, beforeEach, vi } from 'vitest';

type FakeWindow = {
  isDestroyed: () => boolean;
  isVisible?: () => boolean;
  isMinimized?: () => boolean;
  restore?: () => void;
  focus?: () => void;
  webContents: { capturePage: () => Promise<{ toPNG: () => Buffer }>; send?: (...args: unknown[]) => void };
};
const win = vi.hoisted(() => ({
  current: null as null | FakeWindow,
  focused: null as null | FakeWindow,
  main: null as null | FakeWindow,
  popouts: [] as Array<{ window: FakeWindow; label: string }>,
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => win.current), getFocusedWindow: vi.fn(() => win.focused) },
}));
vi.mock('./window-handlers', () => ({
  findMainWindow: () => win.main ?? undefined,
  listPopoutWindows: () => win.popouts,
}));

vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/feedback-telemetry', () => ({ recordFeedbackRefused: vi.fn() }));

const svc = vi.hoisted(() => ({
  enabled: true,
  service: {
    start: vi.fn(async () => {}),
    status: vi.fn(() => ({ started: true, canCapture: true })),
    // Like the service: start, probe secure storage again, then status().
    currentStatus: vi.fn(async () => { await svc.service.start(); return svc.service.status(); }),
    connect: vi.fn(async (inv: string) => ({ connected: inv === 'good', status: {} })),
    disconnect: vi.fn(async () => ({ forgotten: true, revoked: true, status: {} })),
    captureDraft: vi.fn(async (sources: Array<{ label: string; grab: () => Promise<Buffer | null> }>) => ({
      draftId: 'd1',
      preview: (await sources[0].grab())?.toString() ?? null,
      labels: sources.map((x) => x.label),
    })),
    send: vi.fn(async () => ({ id: 'r1', status: 'saved-local' })),
    cancel: vi.fn(),
    releaseHeldReports: vi.fn(async () => ({ released: 2, remaining: 0, failed: 0, status: {} })),
    clearHeldReports: vi.fn(async () => ({ cleared: 2, remaining: 0, failed: 0, status: {} })),
    onChange: vi.fn(() => () => {}),
  },
}));
vi.mock('../services/framebriar', () => ({
  isFeedbackEnabled: () => svc.enabled,
  getFeedbackService: () => Promise.resolve(svc.service),
  getLoadedFeedbackService: () => (svc.enabled ? svc.service : null),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { captureFromShortcut, captureSources, registerFeedbackHandlers, validateSendInput } from './feedback-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { appLog } from '../services/log-service';
import { recordFeedbackRefused } from '../telemetry/feedback-telemetry';
import { _resetBreadcrumbsForTests, recentBreadcrumbs } from '../services/breadcrumbs';

const DRAFT_ID = '0b5c6a2e-1f3d-4c8e-9a7b-2d4e6f8a0c1e';
type HandlerFn = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, HandlerFn>();
const event = createMockHostEvent();
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  handlers.clear();
  svc.enabled = true;
  win.current = { isDestroyed: () => false, webContents: { capturePage: async () => ({ toPNG: () => Buffer.from('png') }) } };
  win.focused = null;
  win.main = null;
  win.popouts = [];
  vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: HandlerFn) => { handlers.set(channel, handler); });
  vi.mocked(ipcMain.on).mockImplementation(((channel: string, handler: HandlerFn) => { handlers.set(channel, handler); }) as never);
  _resetBreadcrumbsForTests(() => 1_000);
  registerFeedbackHandlers();
});

describe('feedback IPC', () => {
  it('registers every request channel', () => {
    expect([...handlers.keys()].sort()).toEqual([
      IPC.FEEDBACK.CANCEL, IPC.FEEDBACK.CAPTURE, IPC.FEEDBACK.CONNECT, IPC.FEEDBACK.DISCONNECT, IPC.FEEDBACK.GET_STATUS, IPC.FEEDBACK.SEND,
      IPC.FEEDBACK.RECORD_BREADCRUMB, IPC.FEEDBACK.RELEASE_HELD, IPC.FEEDBACK.CLEAR_HELD,
    ].sort());
  });

  it("records an app window's breadcrumbs, even with feedback stopped (#2303)", () => {
    svc.enabled = false;
    call(IPC.FEEDBACK.RECORD_BREADCRUMB, { kind: 'event', code: 'view.canvas' });
    call(IPC.FEEDBACK.RECORD_BREADCRUMB, { kind: 'performance', code: 'ui.long_frame', value: 640 });
    expect(recentBreadcrumbs().map((b) => [b.kind, b.code, b.value])).toEqual([
      ['performance', 'ui.long_frame', 640],
      ['event', 'view.canvas', undefined],
    ]);
  });

  it('drops breadcrumbs from callers that are not application windows, and main-only codes', () => {
    call(IPC.FEEDBACK.RECORD_BREADCRUMB, { kind: 'error', code: 'chat.start_failed.claude' });
    expect(() => call(IPC.FEEDBACK.RECORD_BREADCRUMB, 'view.canvas')).toThrow();
    win.current = null;
    call(IPC.FEEDBACK.RECORD_BREADCRUMB, { kind: 'event', code: 'view.canvas' });
    expect(recentBreadcrumbs()).toEqual([]);
  });

  it('reports a stopped service and refuses actions once quit begins', async () => {
    svc.enabled = false;
    expect(await call(IPC.FEEDBACK.GET_STATUS)).toMatchObject({ started: false, canCapture: false, state: 'disconnected', storage: { available: true }, outbox: { pending: 0 } });
    expect(svc.service.start).not.toHaveBeenCalled();
    await expect(call(IPC.FEEDBACK.CONNECT, 'good')).rejects.toThrow(/quitting/);
    await expect(call(IPC.FEEDBACK.CAPTURE)).rejects.toThrow(/quitting/);
    await expect(call(IPC.FEEDBACK.SEND, { draftId: DRAFT_ID, notes: 'x', includeScreenshot: false })).rejects.toThrow(/quitting/);
    await expect(call(IPC.FEEDBACK.RELEASE_HELD, 'token')).rejects.toThrow(/quitting/);
    await expect(call(IPC.FEEDBACK.CLEAR_HELD, 'token')).rejects.toThrow(/quitting/);
    expect(svc.service.releaseHeldReports).not.toHaveBeenCalled();
    expect(svc.service.clearHeldReports).not.toHaveBeenCalled();
    await call(IPC.FEEDBACK.CANCEL, 'd1');
    expect(svc.service.cancel).not.toHaveBeenCalled();
  });

  it('starts on status', async () => {
    expect(await call(IPC.FEEDBACK.GET_STATUS)).toEqual({ started: true, canCapture: true });
    expect(svc.service.start).toHaveBeenCalled();
  });

  it('refuses callers that are not application windows', async () => {
    win.current = null;
    await expect(async () => call(IPC.FEEDBACK.GET_STATUS)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(async () => call(IPC.FEEDBACK.CONNECT, 'good')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(async () => call(IPC.FEEDBACK.DISCONNECT)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(async () => call(IPC.FEEDBACK.SEND, { draftId: DRAFT_ID, notes: 'x', includeScreenshot: false })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => call(IPC.FEEDBACK.CANCEL, 'd1')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(svc.service.connect).not.toHaveBeenCalled();
  });

  it('connects and disconnects through the service', async () => {
    expect(await call(IPC.FEEDBACK.CONNECT, 'good')).toMatchObject({ connected: true });
    expect(svc.service.connect).toHaveBeenCalledWith('good');
    expect(await call(IPC.FEEDBACK.DISCONNECT)).toMatchObject({ forgotten: true });
    expect(() => call(IPC.FEEDBACK.CONNECT, 'x'.repeat(300))).toThrow();
    expect(() => call(IPC.FEEDBACK.CONNECT, 42)).toThrow();
  });

  it("captures the calling window's own contents", async () => {
    expect(await call(IPC.FEEDBACK.CAPTURE)).toEqual({ draftId: 'd1', preview: 'png', labels: ['This window'] });
    win.current = null;
    await expect(async () => call(IPC.FEEDBACK.CAPTURE)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    win.current = { isDestroyed: () => true, webContents: { capturePage: async () => ({ toPNG: () => Buffer.from('png') }) } };
    await expect(async () => call(IPC.FEEDBACK.CAPTURE)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(svc.service.captureDraft).toHaveBeenCalledTimes(1);
  });

  it('sends a validated review', async () => {
    const input = { draftId: DRAFT_ID, notes: 'hi', includeScreenshot: true, scene: 'agents' };
    expect(await call(IPC.FEEDBACK.SEND, input)).toEqual({ id: 'r1', status: 'saved-local' });
    expect(svc.service.send).toHaveBeenCalledWith(input);
  });

  it('refuses a send with no draft id before it reaches the service', () => {
    expect(() => call(IPC.FEEDBACK.SEND, { notes: 'hi', includeScreenshot: false })).toThrow(/draftId/);
    expect(svc.service.send).not.toHaveBeenCalled();
  });

  it('releases with exactly the token the renderer confirmed', async () => {
    expect(await call(IPC.FEEDBACK.RELEASE_HELD, 'the-confirmed-token')).toMatchObject({ released: 2 });
    expect(svc.service.releaseHeldReports).toHaveBeenCalledWith('the-confirmed-token');
    expect(() => call(IPC.FEEDBACK.RELEASE_HELD, 42)).toThrow();
    expect(() => call(IPC.FEEDBACK.RELEASE_HELD, 'x'.repeat(129))).toThrow();
    expect(svc.service.releaseHeldReports).toHaveBeenCalledTimes(1);
  });

  it('clears with exactly the token the renderer confirmed, and never without one', async () => {
    expect(await call(IPC.FEEDBACK.CLEAR_HELD, 'the-confirmed-token')).toMatchObject({ cleared: 2 });
    expect(svc.service.clearHeldReports).toHaveBeenCalledWith('the-confirmed-token');
    expect(() => call(IPC.FEEDBACK.CLEAR_HELD)).toThrow();
    expect(() => call(IPC.FEEDBACK.CLEAR_HELD, '')).toThrow();
    expect(() => call(IPC.FEEDBACK.CLEAR_HELD, 42)).toThrow();
    expect(() => call(IPC.FEEDBACK.CLEAR_HELD, 'x'.repeat(129))).toThrow();
    expect(svc.service.clearHeldReports).toHaveBeenCalledTimes(1);
  });

  it('refuses held actions from callers that are not application windows', async () => {
    win.current = null;
    await expect(async () => call(IPC.FEEDBACK.RELEASE_HELD, 'token')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(async () => call(IPC.FEEDBACK.CLEAR_HELD, 'token')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(svc.service.releaseHeldReports).not.toHaveBeenCalled();
    expect(svc.service.clearHeldReports).not.toHaveBeenCalled();
  });
});

function fakeWindow(png: string, over: Partial<FakeWindow> = {}): FakeWindow {
  return {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    restore: vi.fn(),
    focus: vi.fn(),
    webContents: { capturePage: async () => ({ toPNG: () => Buffer.from(png) }), send: vi.fn() },
    ...over,
  };
}

describe('captureSources (#2100)', () => {
  it('puts the starting window first, then the main window and pop-outs', async () => {
    const main = fakeWindow('main');
    const pop = fakeWindow('pop');
    win.main = main;
    win.popouts = [{ window: pop, label: 'Agent: faithful-urchin' }];
    const sources = captureSources(pop as never);
    expect(sources.map((x) => x.label)).toEqual(['Agent: faithful-urchin', 'Main window']);
    expect((await sources[0].grab())?.toString()).toBe('pop');
  });

  it('leaves out hidden, minimized and closed windows', () => {
    win.main = fakeWindow('main');
    win.popouts = [
      { window: fakeWindow('hidden', { isVisible: () => false }), label: 'Hidden' },
      { window: fakeWindow('min', { isMinimized: () => true }), label: 'Minimized' },
      { window: fakeWindow('closed', { isDestroyed: () => true }), label: 'Closed' },
      { window: fakeWindow('ok'), label: 'Canvas window' },
    ];
    expect(captureSources(null).map((x) => x.label)).toEqual(['Main window', 'Canvas window']);
  });

  it('still captures a starting window it does not know', () => {
    win.main = fakeWindow('main');
    expect(captureSources(fakeWindow('other') as never).map((x) => x.label)).toEqual(['This window', 'Main window']);
  });
});

describe('captureFromShortcut (#2101)', () => {
  it('captures from the focused window and hands the draft to the main window', async () => {
    const main = fakeWindow('main', { isMinimized: () => true });
    const pop = fakeWindow('pop');
    win.main = main;
    win.popouts = [{ window: pop, label: 'Agent: faithful-urchin' }];
    win.focused = pop;
    await captureFromShortcut();
    expect(svc.service.captureDraft).toHaveBeenCalledTimes(1);
    expect(svc.service.captureDraft).toHaveBeenCalledWith(expect.any(Array), 'shortcut');
    expect(main.restore).toHaveBeenCalled();
    expect(main.focus).toHaveBeenCalled();
    // The minimized main window isn't captured, but it is restored to show the review.
    expect(main.webContents.send).toHaveBeenCalledWith(IPC.FEEDBACK.CAPTURED, expect.objectContaining({ draftId: 'd1', labels: ['Agent: faithful-urchin'] }));
  });

  it('does nothing when feedback cannot capture or is stopped', async () => {
    win.main = fakeWindow('main');
    svc.service.status.mockReturnValueOnce({ started: true, canCapture: false });
    await captureFromShortcut();
    svc.enabled = false;
    await captureFromShortcut();
    expect(svc.service.captureDraft).not.toHaveBeenCalled();
    // Quitting isn't a refusal worth recording; not being set up is.
    expect(vi.mocked(recordFeedbackRefused).mock.calls).toEqual([['not-configured']]);
  });

  it('captures nothing when there is no main window to review in', async () => {
    win.focused = fakeWindow('pop');
    await captureFromShortcut();
    expect(svc.service.captureDraft).not.toHaveBeenCalled();
    expect(recordFeedbackRefused).toHaveBeenCalledWith('no-main-window');
  });

  it('captures from the window the menu fired in when Electron passes one', async () => {
    win.main = fakeWindow('main');
    const pop = fakeWindow('pop');
    win.popouts = [{ window: pop, label: 'Canvas window' }];
    win.focused = win.main;
    await captureFromShortcut(pop as never);
    expect(win.main.webContents.send).toHaveBeenCalledWith(IPC.FEEDBACK.CAPTURED, expect.objectContaining({ labels: ['Canvas window', 'Main window'] }));
  });
});

describe('flattened bytes the service never sees, on a Send that leaves the image out', () => {
  const OVER_CAP = 'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4 + 4);
  const left = { draftId: DRAFT_ID, notes: 'n', includeScreenshot: false, shotId: 's1' };
  beforeEach(() => { vi.mocked(appLog).mockClear(); registerFeedbackHandlers(); });

  it.each([
    ['over the cap', OVER_CAP, 'too-large'],
    ['not base64', 'not base64!', 'not-base64'],
  ])('%s: dropped with any flag, logged with no bytes, and the note still goes', async (_name, annotatedPng, reason) => {
    await call(IPC.FEEDBACK.SEND, { ...left, annotatedPng, noEdits: true });
    expect(svc.service.send).toHaveBeenLastCalledWith(left);
    expect(appLog).toHaveBeenCalledWith('core:feedback', 'warn', expect.any(String), { meta: { reason, length: annotatedPng.length } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(annotatedPng);
  });

  it('bytes of a usable shape go on to the service, which validates them', async () => {
    const input = { ...left, annotatedPng: Buffer.from('png-bytes').toString('base64') };
    await call(IPC.FEEDBACK.SEND, input);
    expect(svc.service.send).toHaveBeenLastCalledWith(input);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('a Send with the image is refused for the same bytes, not trimmed', async () => {
    svc.service.send.mockClear();
    expect(() => call(IPC.FEEDBACK.SEND, { ...left, includeScreenshot: true, annotatedPng: OVER_CAP })).toThrow(/annotatedPng/);
    expect(svc.service.send).not.toHaveBeenCalled();
  });

  it('a value that isn\'t a string stays a hard error', async () => {
    svc.service.send.mockClear();
    expect(() => call(IPC.FEEDBACK.SEND, { ...left, annotatedPng: 42 })).toThrow(/annotatedPng/);
    expect(svc.service.send).not.toHaveBeenCalled();
  });
});

describe('validateSendInput', () => {
  it('accepts only a boolean includeDiagnostics', () => {
    const ok = { draftId: DRAFT_ID, notes: '', includeScreenshot: true };
    expect(() => validateSendInput({ ...ok, includeDiagnostics: false }, 'arg1')).not.toThrow();
    expect(() => validateSendInput({ ...ok, includeDiagnostics: 'yes' } as never, 'arg1')).toThrow(/includeDiagnostics/);
  });

  const ok = { draftId: DRAFT_ID, notes: 'n', includeScreenshot: false };
  it('accepts a minimal text-only review', () => {
    expect(() => validateSendInput(ok, 'arg1')).not.toThrow();
  });
  it('accepts a shot id', () => {
    expect(() => validateSendInput({ ...ok, includeScreenshot: true, shotId: 's1' }, 'arg1')).not.toThrow();
    expect(() => validateSendInput({ ...ok, includeScreenshot: false, shotId: 's1', noEdits: true }, 'arg1')).not.toThrow();
  });
  it('accepts a base64 annotated screenshot', () => {
    expect(() => validateSendInput({ ...ok, includeScreenshot: true, annotatedPng: Buffer.from('png-bytes').toString('base64') }, 'arg1')).not.toThrow();
  });
  it('doesn\'t refuse a string of bad bytes with the image left out, so they can\'t stop the note', () => {
    expect(() => validateSendInput({ ...ok, annotatedPng: 'not base64!' }, 'arg1')).not.toThrow();
    expect(() => validateSendInput({ ...ok, annotatedPng: 'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4 + 4) }, 'arg1')).not.toThrow();
    expect(() => validateSendInput({ ...ok, annotatedPng: 42 } as never, 'arg1')).toThrow(/annotatedPng/);
  });
  it.each([
    [{ ...ok, extra: 1 }, /not a recognized field/],
    [{ ...ok, notes: 3 }, /notes/],
    [{ ...ok, notes: 'x'.repeat(4001) }, /notes/],
    [{ ...ok, includeScreenshot: 'yes' }, /includeScreenshot/],
    [{ notes: 'n', includeScreenshot: false }, /draftId/],
    [{ ...ok, draftId: undefined }, /draftId/],
    [{ ...ok, draftId: '../etc' }, /draftId/],
    [{ ...ok, scene: 'x'.repeat(41) }, /scene/],
    [{ ...ok, annotatedPng: 42 }, /annotatedPng/],
    [{ ...ok, shotId: 'main' }, /shotId/],
    [{ ...ok, includeScreenshot: false, noEdits: false }, /noEdits/],
    [{ ...ok, includeScreenshot: true, noEdits: true }, /noEdits/],
    [{ ...ok, shotId: 3 }, /shotId/],
    [{ ...ok, includeScreenshot: true, annotatedPng: 'not base64!' }, /annotatedPng/],
    [{ ...ok, includeScreenshot: true, annotatedPng: 'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4 + 4) }, /annotatedPng/],
  ])('rejects %s', (value, error) => {
    expect(() => validateSendInput(value as never, 'arg1')).toThrow(error);
  });
});
