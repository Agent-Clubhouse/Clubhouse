import { describe, expect, it } from 'vitest';
import {
  hasUnrecognizedCopilotCallback, isCopilotClubhouseHookEntry, isCopilotHooksDocument,
} from './copilot-hooks-document';

function accepts(entry: unknown, event = 'sessionStart'): boolean {
  return isCopilotHooksDocument({ version: 1, hooks: { [event]: [entry] } });
}

describe('Copilot hook documents', () => {
  it('requires a version 1 document with arrays of valid entries and no permissions', () => {
    const valid = { version: 1, hooks: { sessionStart: [{ bash: 'start' }] } };
    expect(isCopilotHooksDocument(valid)).toBe(true);
    for (const doc of [
      null, [], {}, { ...valid, version: 2 }, { ...valid, permissions: null }, { version: 1, hooks: [] },
      { version: 1, hooks: { sessionStart: {} } },
      { version: 1, hooks: { ...valid.hooks, sessionEnd: [{ bash: 'stop' }, null] } },
    ]) expect(isCopilotHooksDocument(doc), JSON.stringify(doc)).toBe(false);
  });

  it('accepts default, platform and executable commands with typed options', () => {
    expect(accepts({ bash: 'start', powershell: 'Start', timeout: 1000 })).toBe(true);
    expect(accepts({ powershell: 'Start' })).toBe(true);
    expect(accepts({ type: 'command', command: 'run', matcher: 'read' })).toBe(true);
    expect(accepts({ exec: 'node', args: ['file.js'], cwd: '.', env: { MODE: 'dev' }, timeoutSec: 5 })).toBe(true);
  });

  it('rejects unknown kinds, empty commands, mixed exec forms and non-string alternatives', () => {
    for (const entry of [
      {}, { type: 'future', bash: 'start' }, { type: '', bash: 'run' }, { bash: ' ' },
      { bash: 1, command: 'run' }, { bash: 'run', powershell: 1 }, { bash: 'run', command: 1 },
    ]) expect(accepts(entry), JSON.stringify(entry)).toBe(false);
    for (const key of ['bash', 'powershell', 'command']) {
      expect(accepts({ exec: 'app', [key]: 'run' }), key).toBe(false);
    }
  });

  it('validates timeouts, text options, every argument and each environment value', () => {
    for (const options of [
      { timeout: Infinity }, { timeoutSec: '5' }, { matcher: false }, { cwd: null },
      { args: 'file.js' }, { args: ['ok', 1] }, { env: ['MODE'] }, { env: 'MODE' }, { env: { A: 'ok', B: false } },
    ]) expect(accepts({ exec: 'app', ...options }), JSON.stringify(options)).toBe(false);
  });

  it('allows nonblank prompts only at session start', () => {
    const prompt = { type: 'prompt', prompt: 'What next?' };
    expect(accepts(prompt)).toBe(true);
    expect(accepts(prompt, 'SessionStart')).toBe(true);
    expect(accepts(prompt, 'preToolUse')).toBe(false);
    expect(accepts({ ...prompt, prompt: ' ' })).toBe(false);
  });

  const http = { type: 'http', url: 'http://example.test' };
  const https = { ...http, url: 'https://example.test' };

  it('requires HTTPS for sensitive events and whenever allowedEnvVars is present', () => {
    expect(accepts(http)).toBe(true);
    for (const event of ['preToolUse', 'PreToolUse', 'permissionRequest', 'PermissionRequest']) {
      expect(accepts(http, event), event).toBe(false);
      expect(accepts(https, event), event).toBe(true);
    }
    expect(accepts({ ...http, allowedEnvVars: [] })).toBe(false);
    expect(accepts({ ...http, allowedEnvVars: ['MODE'] })).toBe(false);
    expect(accepts({ ...https, headers: { Accept: 'text/plain' }, allowedEnvVars: ['MODE'] })).toBe(true);
  });

  it('refuses malformed URLs, other protocols, invalid headers and environment lists', () => {
    for (const patch of [
      { url: 'bad url' }, { url: [https.url] }, { url: 'file:///tmp/hooks' },
      { headers: { Accept: 1 } }, { allowedEnvVars: 'MODE' }, { allowedEnvVars: ['MODE', false] },
    ]) expect(accepts({ ...https, ...patch }), JSON.stringify(patch)).toBe(false);
  });
});

// Literal output from the two supported shell writers. These are data only.
const posix = {
  type: 'command',
  bash: 'cat | curl -s -X POST http://127.0.0.1:${CLUBHOUSE_HOOK_PORT}/hook/${CLUBHOUSE_AGENT_ID}/sessionStart'
    + ' -H \'Content-Type: application/json\' -H "X-Clubhouse-Nonce: ${CLUBHOUSE_HOOK_NONCE}" --data-binary @- || true',
  timeoutSec: 5,
};
const windows = {
  type: 'command',
  bash: 'curl -s -X POST http://127.0.0.1:%CLUBHOUSE_HOOK_PORT%/hook/%CLUBHOUSE_AGENT_ID%/permissionRequest'
    + ' -H "Content-Type: application/json" -H "X-Clubhouse-Nonce: %CLUBHOUSE_HOOK_NONCE%" -d @- || (exit /b 0)',
  timeoutSec: 120,
};

describe('Clubhouse callback ownership', () => {
  it('recognizes all quick callbacks, long permission requests and legacy fixed ports', () => {
    for (const event of [
      'preToolUse', 'postToolUse', 'errorOccurred', 'agentStop', 'sessionStart', 'sessionEnd', 'userPromptSubmitted',
    ]) {
      const bash = posix.bash.replace('sessionStart', event);
      expect(isCopilotClubhouseHookEntry({ ...posix, bash }), event).toBe(true);
    }
    expect(isCopilotClubhouseHookEntry(windows)).toBe(true);
    const fixedPort = posix.bash.replace('${CLUBHOUSE_HOOK_PORT}', '4567');
    expect(isCopilotClubhouseHookEntry({ ...posix, bash: fixedPort })).toBe(true);
  });

  it('requires exactly the generated fields and the event-specific numeric timeout', () => {
    const inherited = Object.setPrototypeOf({ type: 'command', bash: posix.bash }, { timeoutSec: 5 });
    for (const entry of [
      null, {}, inherited, { ...posix, type: 'other' }, { ...posix, cwd: '.' },
      { ...posix, timeoutSec: '5' }, { ...posix, timeoutSec: 120 }, { ...windows, timeoutSec: 5 },
    ]) expect(isCopilotClubhouseHookEntry(entry), JSON.stringify(entry)).toBe(false);
  });

  it('refuses changes to the host, path, port or event', () => {
    for (const [from, to] of [
      ['127.0.0.1', 'localhost'], ['/hook/', '/other/'], ['${CLUBHOUSE_HOOK_PORT}', ''],
      ['${CLUBHOUSE_HOOK_PORT}', '123x'], ['sessionStart', 'unknown'], ['sessionStart', 'sessionStart/extra'],
    ]) {
      const bash = posix.bash.replace(from, to);
      expect(isCopilotClubhouseHookEntry({ ...posix, bash }), bash).toBe(false);
    }
  });

  it('preserves edited commands for review even if the callback URL is unchanged', () => {
    for (const entry of [posix, windows]) {
      for (const bash of [entry.bash.replace('POST', 'HEAD'), entry.bash.replace('Nonce', 'Other')]) {
        expect(isCopilotClubhouseHookEntry({ ...entry, bash }), bash).toBe(false);
      }
    }
    const edited = { ...posix, cwd: '.' };
    expect(accepts(edited)).toBe(true);
    expect(hasUnrecognizedCopilotCallback({ hooks: { sessionStart: [edited] } })).toBe(true);
  });

  it('scans all events and command forms for reserved markers, skipping known callbacks', () => {
    const clean = { sessionStart: [posix, { bash: 'echo $CLUBHOUSE_HOME' }] };
    expect(hasUnrecognizedCopilotCallback({ hooks: clean })).toBe(false);
    for (const entry of [
      { bash: 'echo $CLUBHOUSE_AGENT_ID' }, { powershell: 'echo $env:CLUBHOUSE_HOOK_NONCE' },
      { command: 'echo X-Clubhouse-Nonce' }, { exec: 'CLUBHOUSE_AGENT_ID' },
    ]) {
      const hooks = { ...clean, sessionEnd: [{ command: 'stop' }, entry] };
      expect(hasUnrecognizedCopilotCallback({ hooks }), JSON.stringify(entry)).toBe(true);
    }
  });
});
