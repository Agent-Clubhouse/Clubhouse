import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll, ensure, feedData } from './pty-headless-terminal';
import { recognizeTerminalPrompt } from './terminal-prompt-state';

afterEach(disposeAll);
const screenAfter = (data: string) => new Promise<string>((resolve) => feedData('a', data, undefined, resolve));

describe('prompt recognition sees the parsed visible screen', () => {
  it('recognizes split writes and ANSI redraws without consulting old scrollback', async () => {
    ensure('a', { cols: 100, rows: 5 });
    await screenAfter('Would you like to ');
    expect(recognizeTerminalPrompt('codex-cli', await screenAfter('run the following command?\r\n› 1. Yes, proceed (y)\r\n  2. No (esc)'))).toMatchObject({ kind: 'permission' });
    expect(recognizeTerminalPrompt('codex-cli', await screenAfter('\x1b[2J\x1b[HWorking...'))).toBeUndefined();
    expect(recognizeTerminalPrompt('codex-cli', await screenAfter('\r\n'.repeat(10) + 'Ready'))).toBeUndefined();
  });
});
