/** Antigravity's status read from its terminal screen, where it has no hooks (#4634). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import captured from './__fixtures__/terminal-prompts/agy-1.5.25.json';
import { disposeAll, ensure, feedData } from './pty-headless-terminal';
import { recognizeTerminalActivity, recognizeTerminalPrompt, TerminalPromptState } from './terminal-prompt-state';

const AGY = 'antigravity-cli';
const { screens } = captured;
const IDLE = [screens.idle, screens.idlePlan, screens.idleSmall, screens.idleNarrow];

// Not captured: reaching these takes a model turn. The permission wording is
// from antigravity.google/docs (modes, sandbox), and the "esc to cancel" hint
// from `agy changelog`. Where agy puts them on the screen is assumed.
const COMMAND = "Do you want to proceed?\n> 1. Yes\n  2. Yes, and always allow in this conversation for commands that start with 'npm test'\n  4. No";
const SANDBOX = 'Allow sandbox bypass for command execution?\n> 1. Yes\n  2. No';
const EDIT = 'Accept this file edit?\n> 1. Yes, accept this change\n  2. No, reject this change';
const CREATE = 'Create file\nAllow creation of this file?\n> 1. Yes, allow creation\n  2. No, deny creation';
const WORKING_FOOTER = screens.idle.screen.replace('? for shortcuts', 'esc to cancel  ');
const WORKING_LINE = screens.idle.screen.replace(/(?=─{10,}\n> )/, '⠋ Working… (esc to cancel)\n');

describe('captured agy screens', () => {
  it.each([['trust', screens.trust.screen, 'trust'], ['sign-in', screens.signIn.screen, 'login']])('reads %s as waiting for the person', (_name, screen, kind) => {
    expect(recognizeTerminalPrompt(AGY, screen)).toMatchObject({ state: 'waiting_input', kind });
    expect(recognizeTerminalActivity(AGY, screen)).toBeUndefined();
  });

  it.each(IDLE.map((s) => [s.cols, s.screen]))('reads the %i-column prompt box as idle, not as a prompt', (_cols, screen) => {
    expect(recognizeTerminalPrompt(AGY, screen)).toBeUndefined();
    expect(recognizeTerminalActivity(AGY, screen)).toBe('idle');
  });

  it.each(Object.entries(screens))('still reads %s after the terminal parses it', async (_name, { cols, screen }) => {
    ensure('a', { cols, rows: 40 });
    const parsed = await new Promise<string>((resolve) => feedData('a', screen.replace(/\n/g, '\r\n'), undefined, resolve));
    expect([recognizeTerminalPrompt(AGY, parsed)?.kind, recognizeTerminalActivity(AGY, parsed)])
      .toEqual([recognizeTerminalPrompt(AGY, screen)?.kind, recognizeTerminalActivity(AGY, screen)]);
    disposeAll();
  });
});

describe('states agy only reaches in a paid turn', () => {
  it.each([['a command', COMMAND], ['a sandbox bypass', SANDBOX], ['a file edit', EDIT], ['a file creation', CREATE]])('reads the documented panel for %s as a permission wait', (_name, screen) => {
    expect(recognizeTerminalPrompt(AGY, screen)).toMatchObject({ kind: 'permission' });
  });

  it.each([['under the box', WORKING_FOOTER], ['above the box', WORKING_LINE]])('reads "esc to cancel" %s as working', (_name, screen) => {
    expect(recognizeTerminalActivity(AGY, screen)).toBe('working');
  });
});

describe('anything else is unknown', () => {
  it.each([
    ['plain output', 'Running npm test\nAll tests passed'],
    ['a question quoted without its options', 'The script asks: Do you want to proceed? I would not.'],
    ['a hint with no prompt box', 'esc to cancel'],
    ['a prompt box with neither hint', screens.idle.screen.replace('? for shortcuts', '               ')],
  ])('%s', (_name, screen) => {
    expect(recognizeTerminalPrompt(AGY, screen)).toBeUndefined();
    expect(recognizeTerminalActivity(AGY, screen)).toBeUndefined();
  });

  it('ignores "esc to cancel" in output well above the box', () => {
    expect(recognizeTerminalActivity(AGY, `Press esc to cancel the download.\n1\n2\n3\n${screens.idle.screen}`)).toBe('idle');
  });

  it('reads no activity for the other CLIs', () => {
    expect(recognizeTerminalActivity('claude-code', screens.idle.screen)).toBeUndefined();
  });
});

describe('what gets reported', () => {
  const platform = process.platform;
  const on = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value, configurable: true });
  beforeEach(() => { vi.useFakeTimers(); on('win32'); });
  afterEach(() => { vi.useRealTimers(); on(platform); });

  it('moves from the trust screen to idle, to working, to a permission wait and back', () => {
    const state = new TerminalPromptState();
    const see = (screen: string) => state.observe('a', AGY, screen);
    expect(see(screens.trust.screen)).toMatchObject({ terminalPrompt: { kind: 'trust' } });
    expect(see(screens.idle.screen)).toMatchObject({ state: 'idle', message: 'Idle' });
    expect(state.get('a')).toBeUndefined();
    expect(see(screens.idle.screen)).toBeUndefined();
    expect(see(WORKING_FOOTER)).toMatchObject({ state: 'working', message: 'Working' });
    expect(see(COMMAND)).toMatchObject({ terminalPrompt: { kind: 'permission' } });
    // A half-drawn frame says nothing, and leaves the wait in place.
    expect(see('')).toBeUndefined();
    expect(state.get('a')).toMatchObject({ terminalPrompt: { kind: 'permission' } });
    expect(see(WORKING_FOOTER)).toMatchObject({ state: 'working' });
    expect(state.get('a')).toBeUndefined();
  });

  it('repeats working during a long turn, but not idle', () => {
    const state = new TerminalPromptState();
    state.observe('a', AGY, WORKING_FOOTER);
    vi.advanceTimersByTime(9_000);
    expect(state.observe('a', AGY, WORKING_FOOTER)).toBeUndefined();
    vi.advanceTimersByTime(1_000);
    expect(state.observe('a', AGY, WORKING_FOOTER)).toMatchObject({ state: 'working' });
    state.observe('a', AGY, screens.idle.screen);
    vi.advanceTimersByTime(60_000);
    expect(state.observe('a', AGY, screens.idle.screen)).toBeUndefined();
  });

  it('reports again after the process is cleared', () => {
    const state = new TerminalPromptState();
    state.observe('a', AGY, screens.idle.screen);
    state.clear('a');
    expect(state.observe('a', AGY, screens.idle.screen)).toMatchObject({ state: 'idle' });
  });

  it.each(['darwin', 'linux'] as const)('reads nothing from agy on %s, where its hooks report', (name) => {
    on(name);
    const state = new TerminalPromptState();
    for (const screen of [screens.trust.screen, screens.idle.screen, WORKING_FOOTER, COMMAND]) {
      expect(state.observe('a', AGY, screen)).toBeUndefined();
    }
    expect(state.observe('a', 'codex-cli', 'Sign in with ChatGPT')).toMatchObject({ terminalPrompt: { kind: 'login' } });
  });
});
