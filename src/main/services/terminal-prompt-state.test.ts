import { describe, expect, it, vi, afterEach } from 'vitest';
import fixtures from './__fixtures__/terminal-prompts/screens.json';
import { recognizeTerminalPrompt, TerminalPromptState } from './terminal-prompt-state';

afterEach(() => vi.useRealTimers());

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
