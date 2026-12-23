import { describe, expect, it, vi, afterEach } from 'vitest';
import fixtures from './__fixtures__/terminal-prompts/screens.json';
import { publishFromHookEvent, resetAppEventBus, onAppEvent } from './app-event-bus';
import { IDLE_SETTLE_MS, recognizeTerminalPrompt, TerminalPromptState } from './terminal-prompt-state';

afterEach(() => { vi.useRealTimers(); resetAppEventBus(); });

describe('provider terminal prompts', () => {
  it.each(fixtures.samples)('$provider $kind', ({ provider, kind, screen }) => {
    expect(recognizeTerminalPrompt(provider, screen)).toMatchObject({ kind });
  });
  it('uses only fixed copy and excludes paths, login codes and all other screen text', () => {
    const prompt = recognizeTerminalPrompt('codex-cli', 'Enter your API key: [REDACTED SAMPLE]');
    expect(prompt).toEqual({ state: 'waiting_input', kind: 'login', label: 'Sign in required in terminal' });
    expect(JSON.stringify(prompt)).not.toContain('REDACTED');
  });
  it('does not classify unknown providers, ordinary output or old scrollback', () => {
    expect(recognizeTerminalPrompt('unknown', 'Continue? [y/n]')).toBeUndefined();
    expect(recognizeTerminalPrompt('codex-cli', 'Running npm test\nAll tests passed')).toBeUndefined();
    expect(recognizeTerminalPrompt('codex-cli', 'Continue? [y/n]' + ' '.repeat(16_384))).toBeUndefined();
    expect(recognizeTerminalPrompt('claude-code', 'Would you like to run the following command?')).toBeUndefined();
  });
  it('keeps a timeout visible across unmatched output and elapsed time until execution resumes', () => {
    vi.useFakeTimers();
    const state = new TerminalPromptState();
    state.hookTimedOut('a');
    vi.advanceTimersByTime(600_000);
    expect(state.observe('a', 'codex-cli', '')).toBeUndefined();
    expect(state.get('a')).toMatchObject({ state: 'waiting_input', terminalPrompt: { kind: 'permission' } });
    state.clear('a');
    expect(state.get('a')).toBeUndefined();
  });
  it('emits once for repeated frames, can change kind, and isolates agents', () => {
    const state = new TerminalPromptState();
    expect(state.observe('a', 'copilot-cli', 'Continue? [y/n]')).toBeDefined();
    expect(state.observe('a', 'copilot-cli', 'Continue? [y/n]')).toBeUndefined();
    expect(state.observe('a', 'copilot-cli', 'Sign in to GitHub')).toMatchObject({ terminalPrompt: { kind: 'login' } });
    expect(state.get('b')).toBeUndefined();
  });
});

describe('when a wait is over', () => {
  const CLAUDE = 'claude-code';
  const PROMPT = 'Bash command\n  npm test\nDo you want to proceed?\n❯ 1. Yes\n  2. No';
  const EMPTY = '> \n  ? for shortcuts';
  function start() {
    vi.useFakeTimers();
    resetAppEventBus();
    const state = new TerminalPromptState();
    onAppEvent((event) => state.follow(event));
    const see = (screen: string) => state.observe('a', CLAUDE, screen);
    return { state, see };
  }

  it('ends once a denied prompt has left the screen and stayed gone', () => {
    const { state, see } = start();
    see(PROMPT);
    see(EMPTY);
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    expect(state.isWaiting('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(state.isWaiting('a')).toBe(false);
  });

  it('goes on when the prompt is drawn again, and when a narrow screen wraps it', () => {
    const { state, see } = start();
    see(PROMPT);
    see('');
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    see(PROMPT);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
    see('│ Do you want to │\n│ proceed? │\n 1. Yes');
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  it('keeps a request handed to the CLI until its prompt was seen to go', () => {
    const { state, see } = start();
    state.hookTimedOut('a');
    see(EMPTY);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
    see(PROMPT);
    see(EMPTY);
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(state.isWaiting('a')).toBe(false);
  });

  it.each([
    ['the turn ends', { kind: 'stop', rawName: 'Stop' }],
    ['the person submits a new prompt', { kind: 'notification', rawName: 'UserPromptSubmit' }],
  ] as const)('ends when %s, whatever the CLI worded its prompt like', (_name, fact) => {
    const { state } = start();
    publishFromHookEvent('a', { kind: 'pre_tool', toolName: 'Edit' });
    state.hookTimedOut('a');
    publishFromHookEvent('b', fact);
    expect(state.isWaiting('a')).toBe(true);
    publishFromHookEvent('a', fact);
    expect(state.isWaiting('a')).toBe(false);
  });

  it('does not read an agent\'s last words as a prompt after its turn, but does read a later prompt', () => {
    const { state, see } = start();
    const words = 'The plan is ready. Would you like to proceed?\n> ';
    publishFromHookEvent('a', { kind: 'notification', rawName: 'UserPromptSubmit' });
    see(words);
    expect(state.isWaiting('a')).toBe(true);
    publishFromHookEvent('a', { kind: 'stop', rawName: 'Stop' });
    see(words);
    vi.advanceTimersByTime(60_000);
    see(words);
    expect(state.isWaiting('a')).toBe(false);
    see(EMPTY);
    see(PROMPT);
    expect(state.isWaiting('a')).toBe(true);
  });

  it('waits on a question tool until it is answered or its turn moves on', () => {
    const { state } = start();
    const ask = () => publishFromHookEvent('a', { kind: 'pre_tool', toolName: 'AskUserQuestion' });
    ask();
    expect(state.isWaiting('a')).toBe(true);
    publishFromHookEvent('a', { kind: 'post_tool', toolName: 'AskUserQuestion' });
    expect(state.isWaiting('a')).toBe(false);
    ask();
    publishFromHookEvent('a', { kind: 'notification', rawName: 'UserPromptSubmit' });
    expect(state.isWaiting('a')).toBe(false);
  });
});
