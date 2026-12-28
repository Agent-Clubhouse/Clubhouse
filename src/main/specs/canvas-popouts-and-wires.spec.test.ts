import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserWindow, ipcMain, type IpcMainEvent } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { normalizeCanvasInstance } from '../../renderer/plugins/builtin/canvas/canvas-store-state';
import type { CanvasPopoutReveal } from '../../shared/canvas-index-types';
import { IPC } from '../../shared/ipc-channels';
import type { PopoutParams } from '../../shared/types';
import { newWireDisabledTools } from '../../shared/wire-defaults';
import { createMockHostEvent, installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from '../ipc/__test-utils__/mock-host-event';
import { _resetForTesting, findMainWindow, listPopoutWindows, registerWindowHandlers } from '../ipc/window-handlers';
import { bindingsFromCanvasStores } from '../services/canvas-wire-source';
import type { CanvasStoreSnapshot } from '../services/canvas-store-reader';
import { bindingManager } from '../services/clubhouse-mcp/binding-manager';
import { applyConnectionTools, readLocalDirectionTools, setLocalWake } from '../services/connection-grants';
import { applyPersistedBinding, _resetPersistedBindingSourcesForTesting } from '../services/persisted-bindings';

const host = vi.hoisted(() => ({ directory: '' }));
const windows: TestWindow[] = [];

class TestWindow extends EventEmitter {
  readonly id = windows.length + 1;
  readonly webContents = createMockHostEvent({ id: this.id }).sender;
  minimized = false;
  focused = false;
  destroyed = false;

  constructor() {
    super();
    windows.push(this);
  }

  static getAllWindows() { return windows.filter(window => !window.destroyed); }
  static fromWebContents(sender: unknown) {
    return TestWindow.getAllWindows().find(window => window.webContents === sender);
  }

  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  restore() { this.minimized = false; }
  focus() { this.focused = true; }
  loadURL() {}

  close() {
    this.destroyed = true;
    this.emit('closed');
  }
}

vi.mock('electron', async (original) => ({
  ...await original<typeof import('electron')>(),
  app: { getPath: () => host.directory, isPackaged: false },
  get BrowserWindow() { return TestWindow; },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/theme-service', () => ({ getSettings: () => ({ themeId: 'catppuccin-mocha' }) }));
vi.mock('../window-security-guards', () => ({ applyWindowSecurityGuards: vi.fn() }));
vi.mock('../telemetry/feature-events', () => ({ popoutOpened: vi.fn() }));

interface Fixture<Input, Expected> {
  scenario: string;
  inputs: Input;
  expected: Expected;
}
type Pair = { fromAgent: string; toAgent: string };
const fixtures = JSON.parse(readFileSync('specs/fixtures/canvas-popouts-and-wires.json', 'utf8')) as {
  layout: Fixture<unknown, object>[];
  popouts: Fixture<{ agents: string[] }, { open: string[] }>[];
  canvasWindow: Fixture<{ canvas: string; project: string; name: string; view: string }, { viewport: { panX: number; panY: number; zoom: number } }>[];
  startup: Fixture<{
    canvas: NonNullable<CanvasStoreSnapshot['canvases']>[number];
    wire: NonNullable<CanvasStoreSnapshot['wires']>[number];
  }, object[]>[];
  wake: Fixture<Pair & { turnOff: boolean }, { allowed: string[]; reverseWake: boolean }>[];
  restore: Fixture<Pair & { savedDisabled: string[]; olderDisabled: string[]; olderEnabled: string[] }, { disabled: string[] }>[];
};

beforeEach(() => {
  host.directory = mkdtempSync(join(tmpdir(), 'canvas-specs-'));
  bindingManager._resetForTesting();
  _resetPersistedBindingSourcesForTesting();
  _resetForTesting();
  windows.length = 0;
  vi.stubGlobal('MAIN_WINDOW_WEBPACK_ENTRY', TEST_HOST_ENTRY_URL);
  vi.stubGlobal('MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY', '/test/preload.js');
});

afterEach(() => {
  vi.unstubAllGlobals();
  removeTestTempDirSync(host.directory);
});

it('matches every fixture to its canvas or wire scenario', () => {
  for (const [file, cases] of [
    ['canvas-and-popouts', [...fixtures.layout, ...fixtures.popouts, ...fixtures.canvasWindow]],
    ['agent-wires-and-wake', [...fixtures.startup, ...fixtures.wake, ...fixtures.restore]],
  ] as const) {
    const titles = new Set(Array.from(readFileSync(`specs/${file}.feature`, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title));
    for (const { scenario } of cases) expect(titles.has(scenario), scenario).toBe(true);
  }
});

it.each(fixtures.layout)('$scenario', ({ inputs, expected }) => {
  expect(normalizeCanvasInstance(inputs, { source: 'disk' })).toMatchObject(expected);
});

function eventFrom(window: TestWindow): IpcMainEvent {
  return {
    ...createMockHostEvent({ id: window.id }),
    sender: window.webContents, senderFrame: window.webContents.mainFrame,
    ports: [], reply: vi.fn(), returnValue: undefined,
  };
}

function popoutControls() {
  const main = new TestWindow();
  installTestHostEntryUrl();
  registerWindowHandlers();

  const invoke = (channel: string, input: unknown) => {
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)?.[1];
    if (!handler) throw new Error(`Missing window handler for ${channel}`);
    return handler(eventFrom(main), input);
  };

  return {
    main,
    invoke,
    open: (agentId: string, title: string) => invoke(IPC.WINDOW.CREATE_POPOUT, { type: 'agent', agentId, title } satisfies PopoutParams),
    close: (id: number) => invoke(IPC.WINDOW.CLOSE_POPOUT, id),
    labels: () => listPopoutWindows().map(({ label }) => label),
  };
}

const [reopen, close] = fixtures.popouts;

it(reopen.scenario, async () => {
  const { agents } = reopen.inputs;
  const [firstTitle, secondTitle] = reopen.expected.open;
  const app = popoutControls();
  const id = await app.open(agents[0], firstTitle);
  const popout = BrowserWindow.getAllWindows().find(window => window.id === id) as unknown as TestWindow;
  popout.minimized = true;

  expect(await app.open(agents[0], firstTitle)).toBe(id);
  expect(popout.minimized).toBe(false);
  expect(popout.focused).toBe(true);
  expect(app.labels()).toEqual([firstTitle]);
  expect(await app.open(agents[1], secondTitle)).not.toBe(id);
  expect(app.labels()).toEqual(reopen.expected.open);
});

it(close.scenario, async () => {
  const [first, second] = close.inputs.agents;
  const app = popoutControls();
  const id = await app.open(first, 'Reviewer');
  await app.open(second, 'Author');
  await app.close(id);
  expect(findMainWindow()).toBe(app.main);
  expect(app.labels()).toEqual(close.expected.open);
  expect(await app.open(first, 'Reviewer')).not.toBe(id);
  expect(app.labels()).toEqual(['Author', 'Reviewer']);
});

it.each(fixtures.canvasWindow)('$scenario', async ({ inputs, expected }) => {
  const app = popoutControls();
  const open = (projectId?: string) => app.invoke(IPC.WINDOW.CREATE_POPOUT, {
    type: 'canvas', canvasId: inputs.canvas, title: inputs.name, projectId,
  } satisfies PopoutParams);
  const windowId: number = await open(inputs.project);
  const otherId: number = await open();
  const destination = windows.find(window => window.id === windowId)!;
  const other = windows.find(window => window.id === otherId)!;
  const reveal: CanvasPopoutReveal = {
    requestId: 'open-result', windowId, canvasId: inputs.canvas, projectId: inputs.project,
    viewId: inputs.view, targetId: inputs.view, targetKind: 'terminal', groupProjects: [],
    snapshot: {
      canvasId: inputs.canvas, name: inputs.name, nextZIndex: 1, zoomedViewId: null,
      viewport: { panX: 0, panY: 0, zoom: 1 },
      views: [{ id: inputs.view, type: 'plugin', pluginWidgetType: 'plugin:terminal:shell' }],
    },
  };
  const acknowledge = vi.mocked(ipcMain.on).mock.calls.find(([channel]) =>
    channel === IPC.WINDOW.CANVAS_POPOUT_REVEALED)?.[1];
  if (!acknowledge) throw new Error('Missing canvas reveal listener');

  const pending = app.invoke(IPC.WINDOW.REVEAL_CANVAS_POPOUT, reveal);
  expect(destination.focused).toBe(false);
  const result = { requestId: reveal.requestId, viewport: expected.viewport };
  acknowledge(eventFrom(other), result);
  expect(destination.focused).toBe(false);
  acknowledge(eventFrom(destination), result);
  await expect(pending).resolves.toEqual(result);
  expect(destination.focused).toBe(true);
  expect(other.focused).toBe(false);
  expect(app.labels()).toEqual([inputs.name, inputs.name]);
});

it.each(fixtures.startup)('$scenario', ({ inputs, expected }) => {
  const bindings = bindingsFromCanvasStores([{
    location: { scope: 'app', kvDir: host.directory },
    canvases: [inputs.canvas], wires: [inputs.wire], problems: [],
  }], new Map());
  expect(bindings).toMatchObject(expected);
  for (const binding of bindings) expect(applyPersistedBinding(binding)).toBe('created');
  expect(bindingManager.getBindingsForAgent(inputs.wire.agentId)).toMatchObject([
    { targetId: inputs.wire.targetId, disabledTools: inputs.wire.disabledTools },
  ]);
});

async function drawWire(from: string, to: string) {
  const off = newWireDisabledTools(bindingManager.getBindingsForAgent(from), from, to, 'agent');
  if (!off) throw new Error('The fixture requires a fresh agent wire');
  bindingManager.bind(from, { targetId: to, targetKind: 'agent', label: to });
  await applyConnectionTools(from, to, off, { start: true });
}

it.each(fixtures.wake)('$scenario', async ({ inputs, expected }) => {
  const { fromAgent, toAgent, turnOff } = inputs;
  await drawWire(fromAgent, toAgent);
  if (turnOff) {
    await drawWire(toAgent, fromAgent);
    await setLocalWake(fromAgent, toAgent, false);
  } else {
    expect(bindingManager.getBindingsForAgent(toAgent)).toEqual([]);
  }

  expect(readLocalDirectionTools(fromAgent, toAgent).allowed).toEqual(expected.allowed);
  expect(readLocalDirectionTools(toAgent, fromAgent).allowed.includes('wake_agent')).toBe(expected.reverseWake);
});

it.each(fixtures.restore)('$scenario', async ({ inputs, expected }) => {
  const { fromAgent, toAgent, savedDisabled, olderDisabled, olderEnabled } = inputs;
  await drawWire(fromAgent, toAgent);
  await applyConnectionTools(fromAgent, toAgent, savedDisabled);
  await setLocalWake(fromAgent, toAgent, false);

  bindingManager.unbind(fromAgent, toAgent);
  bindingManager.bind(fromAgent, { targetId: toAgent, targetKind: 'agent', label: toAgent });
  bindingManager.setDisabledTools(fromAgent, toAgent, olderDisabled, olderEnabled);
  await applyConnectionTools(fromAgent, toAgent, olderDisabled, { restore: true });
  expect(readLocalDirectionTools(fromAgent, toAgent).disabled).toEqual(expected.disabled);
});
