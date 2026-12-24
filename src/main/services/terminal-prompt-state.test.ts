import { describe, expect, it, vi, afterEach } from 'vitest';
import fixtures from './__fixtures__/terminal-prompts/screens.json';
import { holdHookWait, isHookWaiting, publishFromHookEvent, resetAppEventBus, onAppEvent } from './app-event-bus';
import { IDLE_SETTLE_MS, recognizeInputLine, recognizeTerminalPrompt, TerminalPromptState } from './terminal-prompt-state';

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

/** The message as each CLI draws it: still in the input box, then sent, with the box empty again. */
const RULE = '─'.repeat(60);
const indented = (text: string) => text.split('\n').join('\n  ');
const ECHOES: Record<string, (text: string) => string[]> = {
  'claude-code': (text) => [
    `⏺ Done.\n\n${RULE}\n❯ ${indented(text)}\n${RULE}\n  ? for shortcuts`,
    `❯ ${indented(text)}\n\n✻ Thinking…\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`,
    `⏺ Done.\n\n╭${RULE}╮\n${`> ${indented(text)}`.split('\n').map((line) => `│ ${line} │`).join('\n')}\n╰${RULE}╯\n  ? for shortcuts`,
  ],
  'codex-cli': (text) => [
    `• Done.\n\n› ${indented(text)}\n\n  ? for shortcuts`,
    `› ${indented(text)}\n\n• Working (3s • esc to interrupt)\n\n› Explain this codebase\n\n  ? for shortcuts`,
  ],
  'copilot-cli': (text) => [
    `● Done.\n\n${RULE}\n❯ ${indented(text)}\n${RULE}\n shift+tab switch mode`,
    `❯ ${indented(text)}\n\n● Thinking\n\n${RULE}\n❯ \n${RULE}\n shift+tab switch mode`,
  ],
};
const SENTENCES = [
  'Please allow this PR to land',
  'Do you want to proceed? If not, tell me why.',
  'Would you like to run the following command? npm test',
  'Approve this command and continue',
  'Do you trust the files in this folder?',
  'Do you trust the contents of this directory?',
  'Sign in with ChatGPT is broken, please fix it',
  'Paste code here when you have it',
  'Enter your API key in Settings first',
  'Press Enter to open your browser',
  'The script asks: Continue? [y/n]',
  'Continue?\nReally? (y/n)',
  '1. Yes, go on\n2. No, skip the lint step',
  'Would you like to run the following command?\n1. Yes\n2. No',
  // A whole prompt, quoted.
  ...fixtures.samples.map(({ screen }) => `The other agent shows this:\n${screen}`),
];

describe('text typed to an agent, and what agents say', () => {
  const cases = Object.keys(ECHOES).flatMap((provider) => SENTENCES.map((text) => [provider, text] as const));
  it.each(cases)('%s does not wait after "%s" is typed', (provider, text) => {
    const state = new TerminalPromptState();
    for (const screen of ECHOES[provider](text)) {
      expect(state.observe('a', provider, screen)).toBeUndefined();
      expect(state.isWaiting('a')).toBe(false);
    }
  });

  it.each(cases)('%s does not wait after its agent says "%s"', (provider, text) => {
    const state = new TerminalPromptState();
    const [screen] = ECHOES[provider]('');
    state.observe('a', provider, `${text}\n\n${screen}`);
    expect(state.isWaiting('a')).toBe(false);
  });

  it.each(fixtures.samples)('$provider still waits on its $kind prompt after a message that says the same', ({ provider, kind, screen }) => {
    const sent = provider === 'codex-cli' ? '› ' : '❯ ';
    expect(recognizeTerminalPrompt(provider, `${sent}Do you want to proceed?\n\n${screen}`)).toMatchObject({ kind });
  });

  it.each([
    ['claude-code', 'permission', 'an edit', 'Do you want to make this edit to a.ts?\n❯ 1. Yes\n  2. Yes, allow all edits during this session (shift+tab)\n  3. No'],
    ['claude-code', 'permission', 'a new file', 'Do you want to create a.ts?\n❯ 1. Yes\n  2. No'],
    ['claude-code', 'permission', 'an overwritten file', 'Do you want to overwrite a.ts?\n❯ 1. Yes\n  2. No'],
    ['claude-code', 'permission', 'a plan', 'Would you like to proceed?\n❯ 1. Yes, and auto-accept edits\n  2. Yes, manually approve edits\n  3. Type here to tell Claude what to change'],
    ['claude-code', 'confirmation', 'a question', `Which one?\n\n❯ 1. Red\n     The first\n  2. Blue\n  3. Type something.\n${RULE}\n  4. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to cancel`],
    ['copilot-cli', 'permission', 'an edit', 'Do you want to edit a.ts?\n❯ 1. Yes\n  2. No'],
    ['copilot-cli', 'permission', 'a new file', 'Do you want to create a.ts?\n❯ 1. Yes\n  2. No'],
    ['codex-cli', 'permission', 'an edit', 'Would you like to make the following edits?\n› 1. Yes, proceed (y)\n  2. No (esc)'],
  ] as const)('%s waits on its %s prompt for %s (UNVERIFIED wording, from memory)', (provider, kind, _what, screen) => {
    expect(recognizeTerminalPrompt(provider, screen)).toMatchObject({ kind });
    for (const typed of ECHOES[provider](screen)) expect(recognizeTerminalPrompt(provider, typed)).toBeUndefined();
  });

  it('reads a menu with another option chosen, a wrapped option and a key hint', () => {
    const screen = 'Would you like to run the following command?\n\n  $ npm test\n\n  1. Yes, proceed (y)\n  2. Yes, and don\'t ask again\n› 3. No, and tell Codex\n     what to do differently (esc)\n\n  Press enter to confirm or esc to cancel';
    expect(recognizeTerminalPrompt('codex-cli', screen)).toMatchObject({ kind: 'permission' });
  });
});

const box = (typed = '', hint = '  ? for shortcuts') => `${RULE}\n❯ ${typed}\n${RULE}\n${hint}`;

describe('sign-in pages without a menu', () => {
  const pages = [
    ['codex-cli', 'one line', 'Sign in with ChatGPT'],
    ['codex-cli', 'the browser', '  Sign in with ChatGPT to use Codex as part of your paid plan\n\n  Finish signing in via your browser\n\n  Press Esc to cancel'],
    ['codex-cli', 'a device code', '  Follow these steps to sign in with ChatGPT using device code authorization:\n\n  1. Open this link in your browser\n\n  2. Enter this one-time code\n\n  Press Esc to cancel'],
    ['claude-code', 'the browser', 'Browser didn\'t open? Use the url below to sign in\n\nhttps://example.test/sign-in'],
    ['copilot-cli', 'a device code', 'Enter one-time code: SAMPLE at https://example.test/device\n\nWaiting for authorization…'],
  ] as const;

  it.each(pages)('%s waits on %s until its input line is back (UNVERIFIED wording, from memory)', (provider, _what, screen) => {
    vi.useFakeTimers();
    const state = new TerminalPromptState();
    expect(state.observe('a', provider, screen)).toMatchObject({ terminalPrompt: { kind: 'login' } });
    expect(state.isWaiting('a')).toBe(true);
    state.observe('a', provider, ECHOES[provider]('')[0]);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(false);
  });

  it.each(pages)('%s does not wait after the words for %s are typed or said, or while a long draft with them hides its mark', (provider, _what, screen) => {
    const [typed] = ECHOES[provider](`First line\n${screen}`);
    const drawn = [...ECHOES[provider](screen), `${screen}\n\n${ECHOES[provider]('')[0]}`, typed.slice(typed.indexOf('First line'))];
    for (const text of drawn) expect(recognizeTerminalPrompt(provider, text)).toBeUndefined();
  });
});

describe('menus known by their form', () => {
  it.each([
    ['claude-code', 'a new MCP server', 'New MCP server found: docs\n\n❯ 1. Use this MCP server\n  2. Continue without it\n\nEnter to confirm · Esc to cancel'],
    ['claude-code', 'a custom API key', 'Do you want to use this API key?\n\n  1. Yes\n❯ 2. No (recommended)\n\nEnter to confirm · Esc to cancel'],
    ['claude-code', 'its full-access mode', 'WARNING\n\n❯ 1. No, exit\n  2. Yes, I accept\n\nEnter to confirm · Esc to cancel'],
    ['claude-code', 'its model picker', ' Select model\n ❯ 1. Default\n   2. Other\n\n Enter to confirm · Esc to exit'],
    ['claude-code', 'a picker with a rule above the choice', `Which?\n  1. Red\n  2. Blue\n${RULE}\n❯ 3. Chat about this\n\nEnter to select · Esc to cancel`],
    ['codex-cli', 'a menu without Yes and No', 'Select a mode\n› 1. Read only\n  2. Workspace write\n\n  Press enter to confirm or esc to go back'],
    ['copilot-cli', 'options without numbers', 'Allow this tool?\n❯ Yes\n  No\n\n↑↓ to navigate · Enter to select'],
  ])('%s waits on %s (UNVERIFIED wording, from memory)', (provider, _what, screen) => {
    expect(recognizeTerminalPrompt(provider, screen)).toBeDefined();
    for (const typed of ECHOES[provider](screen)) expect(recognizeTerminalPrompt(provider, typed)).toBeUndefined();
  });

  it.each([
    ['numbers, one marked', 'Which?\n  1. Red\n❯ 2. Blue\n  3. Green'],
    ['checkboxes, one marked', 'Which?\n❯ ☐ Red\n  ☑ Blue'],
    ['a key hint, the mark shown by color alone', 'Which?\n  1. Red\n  2. Blue\n\nEnter to confirm'],
  ])('is a prompt with %s', (_form, screen) => {
    expect(recognizeTerminalPrompt('claude-code', screen)).toMatchObject({ kind: 'confirmation' });
  });

  it.each([
    ['copilot-cli', 'options without numbers', 'Allow this tool?\n❯ Yes\n  No\n↑↓ to navigate · Enter to select'],
    ['claude-code', 'options without numbers', 'Allow this tool?\n❯ Yes\n  No\nEnter to confirm · Esc to cancel'],
    ['claude-code', 'the choice shown by color alone', 'Which?\n  1. Red\n  2. Blue\nEnter to confirm'],
    ['claude-code', 'a paragraph after the hint', 'Allow this tool?\n❯ Yes\n  No\n\nEnter to confirm · Esc to cancel\n\nctrl+e to explain'],
    ['claude-code', 'a paragraph after a hint right under the options', 'Which?\n  1. Red\n  2. Blue\nEnter to confirm\n\nctrl+e to explain'],
  ])('%s waits on a menu with the key hint right under it: %s (UNVERIFIED layout)', (provider, _what, screen) => {
    expect(recognizeTerminalPrompt(provider, screen)).toBeDefined();
    for (const typed of ECHOES[provider](screen)) expect(recognizeTerminalPrompt(provider, typed)).toBeUndefined();
  });

  it('reads a very narrow permission prompt whose last option and hint wrap', () => {
    const screen = 'Do you want\nto proceed?\n❯ 1. Yes\n  2. No, and\n     tell Claude\n     what to do\n     differently\n     (esc)\n\nEsc to\ncancel ·\nTab to\namend';
    expect(recognizeTerminalPrompt('claude-code', screen)).toMatchObject({ kind: 'permission' });
  });

  it.each([
    ['claude-code', 'slash commands', box('/mo', '  /model   Set the model\n  /mobile  Show a code')],
    ['claude-code', 'a file list', box('see @src/ma', '  + src/main.ts\n  + src/map.ts')],
    ['claude-code', 'a history search', box('npm test', '  search prompts: npm')],
    ['codex-cli', 'slash commands', '› /mo\n\n  /model   choose a model\n  /mention mention a file'],
    ['codex-cli', 'a numbered draft', '• Done.\n\n› 1. fix a\n  2. fix b\n\n  ? for shortcuts'],
    ['codex-cli', 'a message with a numbered list', '• Done.\n\n› Please do:\n  1. a\n  2. b'],
  ])('%s: %s is no prompt', (provider, _what, screen) => {
    expect(recognizeTerminalPrompt(provider, screen)).toBeUndefined();
  });

  it.each([
    ['another footer', '\n\n  gpt-5 high · ~/project'],
    ['no footer', ''],
  ])('codex-cli with %s: a key hint in the draft or the output is no menu (UNVERIFIED footer)', (_name, footer) => {
    for (const text of ['press Enter to confirm', 'why does it say\n  Esc to cancel', '']) {
      expect(recognizeTerminalPrompt('codex-cli', `• Done.\n\n› ${text}${footer}`)).toBeUndefined();
      expect(recognizeTerminalPrompt('codex-cli', `• Press Enter to confirm or Esc to cancel.\n\n› ${text}${footer}`)).toBeUndefined();
    }
    expect(recognizeTerminalPrompt('codex-cli', `• Done.\n\n› Read only\n  Write${footer}\n\n  Press enter to confirm`)).toBeDefined();
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli'])('%s waits at a line that asks to continue (UNVERIFIED wording)', (provider) => {
    for (const line of ['Press Enter to continue', 'Press any key to continue...', 'Login successful. Press Enter to continue…']) {
      expect(recognizeTerminalPrompt(provider, `Some output\n\n${line}\n`)).toMatchObject({ kind: 'confirmation' });
      expect(recognizeTerminalPrompt(provider, `${line}\n\nSome output`)).toBeUndefined();
      expect(recognizeTerminalPrompt(provider, `${line}\n\n${box()}`)).toBeUndefined();
      for (const typed of ECHOES[provider](line)) expect(recognizeTerminalPrompt(provider, typed)).toBeUndefined();
    }
    expect(recognizeTerminalPrompt(provider, 'The page says press Enter to continue')).toBeUndefined();
  });

  it('tells an empty input line from a typed one, and from one beside a possible prompt', () => {
    expect(recognizeInputLine('claude-code', `Done.\n\n${box()}`)).toBe('free');
    expect(recognizeInputLine('claude-code', box('half a mess'))).toBe('typed');
    expect(recognizeInputLine('claude-code', `Do you want to proceed?\n❯ 1. Yes\n  2. No\n${box()}`)).toBe('beside');
    expect(recognizeInputLine('claude-code', `Continue? [y/n]\n${box()}`)).toBe('beside');
    expect(recognizeInputLine('claude-code', 'Do you want to proceed?\n❯ 1. Yes\n  2. No')).toBeUndefined();
    expect(recognizeInputLine('claude-code', 'Working')).toBeUndefined();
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
    see('│ Do you want to │\n│ proceed? │\n│ ❯ 1. Yes │\n│   2. No │');
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  it('keeps a request handed to the CLI until its prompt was seen to go', () => {
    const { state, see } = start();
    state.hookTimedOut('a');
    see('Asking');
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
    see(PROMPT);
    see(EMPTY);
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(state.isWaiting('a')).toBe(false);
  });

  it.each([['drawn after', false], ['already there', true]])('ends a request handed to the CLI once the empty input line stays, %s', (_name, before) => {
    const { state, see } = start();
    if (before) see(box());
    state.hookTimedOut('a');
    if (!before) see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    expect(state.isWaiting('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(state.isWaiting('a')).toBe(false);
  });

  it.each([
    ['a prompt with it', `Do you want to proceed?\n❯ 1. Yes\n  2. No\n${box()}`],
    ['a line that asks', `Continue? [y/n]\n${box()}`],
    ['text typed in it', box('half a mess')],
    ['no input line at all', 'A prompt in words we do not know'],
  ])('keeps a request handed to the CLI while the screen shows %s', (_name, screen) => {
    const { state, see } = start();
    see(box());
    state.hookTimedOut('a');
    see(screen);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  it('keeps a prompt it saw when the input line is drawn under it', () => {
    const { state, see } = start();
    see(PROMPT);
    see(`${PROMPT}\n${box()}`);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  const OLD_LIST = '❯ 1. fix a\n  2. fix b\n\n⏺ Done.';
  const OLD_HINT = '⏺ Press Esc to cancel it.';

  it.each([
    ['a numbered message', OLD_LIST],
    ['a key hint in the output', OLD_HINT],
    ['both', `${OLD_LIST}\n${OLD_HINT}`],
  ])('ends a permission prompt that was closed or approved under %s', (_name, old) => {
    for (const after of [box(), '✻ Working… (3s · esc to interrupt)\n\n' + box()]) {
      const { state, see } = start();
      see(`${old}\n\n${PROMPT}\n\nEsc to cancel`);
      vi.advanceTimersByTime(60_000);
      expect(state.isWaiting('a')).toBe(true);
      see(`${old}\n\n${after}`);
      vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
      expect(state.isWaiting('a')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(state.isWaiting('a')).toBe(false);
    }
  });

  it('keeps a prompt it saw at another width, with the input line under it', () => {
    const { state, see } = start();
    see('Do you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently');
    see(`Do you want\nto proceed?\n❯ 1. Yes\n  2. No, and tell\n     Claude what to\n     do differently\n${box()}`);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  it('keeps waiting when the same prompt opens again right after the first', () => {
    const { state, see } = start();
    see(PROMPT);
    see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    see(PROMPT);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
    see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(state.isWaiting('a')).toBe(false);
  });

  it.each([
    ['another view', 'Transcript\n\n⏺ Read a.ts\n\nShowing detailed transcript'],
    ['a blank screen', ''],
  ])('keeps a prompt that %s covers, until the input line is back', (_name, over) => {
    for (const provider of ['claude-code', 'copilot-cli']) {
      const { state } = start();
      state.observe('a', provider, PROMPT);
      state.observe('a', provider, over);
      vi.advanceTimersByTime(60_000);
      expect(state.isWaiting('a')).toBe(true);
      state.observe('a', provider, box());
      vi.advanceTimersByTime(IDLE_SETTLE_MS);
      expect(state.isWaiting('a')).toBe(false);
    }
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli'])('%s: keeps a line that asks while an answer is typed after it', (provider) => {
    for (const line of ['Continue? [y/n]', 'Press Enter to continue']) {
      const { state } = start();
      state.observe('a', provider, `Output\n${line}`);
      state.observe('a', provider, `Output\n${line} y`);
      vi.advanceTimersByTime(60_000);
      expect(state.isWaiting('a')).toBe(true);
      state.observe('a', provider, `Output\n${line} y\nGoing on${provider === 'codex-cli' ? '' : `\n\n${box()}`}`);
      vi.advanceTimersByTime(IDLE_SETTLE_MS);
      expect(state.isWaiting('a')).toBe(false);
    }
  });

  it('keeps a prompt it saw while one of its last options is still drawn', () => {
    const { state, see } = start();
    see(PROMPT);
    see(`  2. No\n${box()}`);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  it('ends a request handed over after its prompt was closed, once the empty input line stays', () => {
    const { state, see } = start();
    const tool = { toolName: 'Bash', toolUseId: 'use-1', subagentId: 'sub-1' };
    publishFromHookEvent('a', { kind: 'permission_request', ...tool });
    see(PROMPT);
    see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(isHookWaiting('a')).toBe(false);
    // The CLI left the hook open, so its deadline hands the request over again.
    vi.advanceTimersByTime(110_000);
    holdHookWait('a', 0, tool);
    state.hookTimedOut('a');
    expect(isHookWaiting('a')).toBe(true);
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(isHookWaiting('a')).toBe(false);
    expect(state.isWaiting('a')).toBe(false);
  });

  it('keeps two open requests when one is handed over and never seen, as it can\'t tell which was closed', () => {
    const { state, see } = start();
    subagentAsks('sub-1');
    subagentAsks('sub-2');
    see(box());
    state.hookTimedOut('a');
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(isHookWaiting('a')).toBe(true);
  });

  const subagentAsks = (id: string) => publishFromHookEvent('a', { kind: 'permission_request', toolName: 'Bash', toolUseId: `use-${id}`, subagentId: id });

  it('ends a subagent\'s permission wait when its prompt was closed and no hook follows', () => {
    const { state, see } = start();
    subagentAsks('sub-1');
    see(PROMPT);
    vi.advanceTimersByTime(60_000);
    expect(isHookWaiting('a')).toBe(true);
    see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS - 1);
    expect(isHookWaiting('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isHookWaiting('a')).toBe(false);
    expect(state.isWaiting('a')).toBe(false);
  });

  it('keeps a subagent\'s permission wait whose prompt was never seen, or is up', () => {
    const { see } = start();
    subagentAsks('sub-1');
    see(box());
    vi.advanceTimersByTime(60_000);
    expect(isHookWaiting('a')).toBe(true);
    see(PROMPT);
    subagentAsks('sub-2');
    vi.advanceTimersByTime(60_000);
    expect(isHookWaiting('a')).toBe(true);
    // The first prompt goes; the second was not drawn yet.
    see(box());
    vi.advanceTimersByTime(60_000);
    expect(isHookWaiting('a')).toBe(true);
    see(PROMPT);
    vi.advanceTimersByTime(60_000);
    expect(isHookWaiting('a')).toBe(true);
    see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(isHookWaiting('a')).toBe(false);
  });

  const PICKER = 'Which?\n❯ 1. Red\n  2. Blue\n\nEnter to select · Esc to cancel';
  const ask = (subagentId?: string) => publishFromHookEvent('a', { kind: 'pre_tool', toolName: 'AskUserQuestion', subagentId });

  it('ends the agent\'s question when its picker was closed, and tells so', async () => {
    const { state, see } = start();
    const over: string[] = [];
    state.onAnswered((id) => over.push(id));
    ask();
    see(box());
    await vi.advanceTimersByTimeAsync(60_000);
    // Not before the picker was drawn.
    expect(state.isWaiting('a')).toBe(true);
    see(PICKER);
    see('');
    await vi.advanceTimersByTimeAsync(60_000);
    // Gone, but nothing shows that the CLI takes input again.
    expect(state.isWaiting('a')).toBe(true);
    see(box());
    await vi.advanceTimersByTimeAsync(IDLE_SETTLE_MS - 1);
    expect(state.isWaiting('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.isWaiting('a')).toBe(false);
    expect(over).toEqual(['a']);
  });

  it.each([['a numbered message', OLD_LIST], ['a key hint in the output', OLD_HINT]])('ends the agent\'s question when its picker was closed under %s', (_name, old) => {
    const { state, see } = start();
    ask();
    see(`${old}\n\n${PICKER}`);
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
    see(`${old}\n\n${box()}`);
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(state.isWaiting('a')).toBe(false);
  });

  it('does not end a subagent\'s question, or a later one not drawn yet, that way', () => {
    const { state, see } = start();
    ask('sub-1');
    see(PICKER);
    see(box());
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
    publishFromHookEvent('a', { kind: 'post_tool', toolName: 'AskUserQuestion', subagentId: 'sub-1' });
    ask();
    see(box());
    vi.advanceTimersByTime(60_000);
    expect(state.isWaiting('a')).toBe(true);
  });

  it.each([['recognized', PROMPT], ['not recognized', 'A prompt in words we do not know']])('keeps a subagent\'s prompt when the agent\'s own turn ends: %s', (_name, screen) => {
    const { state, see } = start();
    publishFromHookEvent('a', { kind: 'permission_request', toolName: 'Bash', subagentId: 'sub-1' });
    state.hookTimedOut('a');
    see(screen);
    publishFromHookEvent('a', { kind: 'stop', rawName: 'Stop' });
    see(screen);
    vi.advanceTimersByTime(60_000);
    see(screen);
    expect(state.isWaiting('a')).toBe(true);
    see(box());
    vi.advanceTimersByTime(IDLE_SETTLE_MS);
    expect(state.isWaiting('a')).toBe(false);
  });

  it('keeps a prompt on the screen when a message queued earlier starts a turn', () => {
    const { state, see } = start();
    see(PROMPT);
    publishFromHookEvent('a', { kind: 'notification', rawName: 'UserPromptSubmit' });
    expect(state.isWaiting('a')).toBe(true);
    see(box());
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

  it('tells once when a wait is over, however it ended', async () => {
    const { state, see } = start();
    const over: string[] = [];
    state.onAnswered((id) => over.push(id));
    see(PROMPT);
    see(EMPTY);
    await vi.advanceTimersByTimeAsync(IDLE_SETTLE_MS - 1);
    expect(over).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toEqual(['a']);

    // A question ends with a hook alone.
    publishFromHookEvent('a', { kind: 'pre_tool', toolName: 'AskUserQuestion' });
    state.noteAnswered('a');
    publishFromHookEvent('a', { kind: 'post_tool', toolName: 'AskUserQuestion' });
    state.noteAnswered('a');
    state.noteAnswered('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toEqual(['a', 'a']);

    // Not when another prompt took its place at once.
    state.hookTimedOut('a');
    state.clear('a');
    state.hookTimedOut('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toHaveLength(2);
  });

  it('does not read an agent\'s last words as a prompt after its turn, but does read a later prompt', () => {
    const { state, see } = start();
    const words = 'The plan is ready. Would you like to proceed?\n> ';
    const last = `The CLI asks:\n${PROMPT}`;
    publishFromHookEvent('a', { kind: 'notification', rawName: 'UserPromptSubmit' });
    see(words);
    expect(state.isWaiting('a')).toBe(false);
    see(last);
    publishFromHookEvent('a', { kind: 'stop', rawName: 'Stop' });
    see(last);
    vi.advanceTimersByTime(60_000);
    see(last);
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
