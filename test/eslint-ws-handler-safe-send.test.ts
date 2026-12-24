import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { wsHandlerSafeSend } from '../eslint-rules/ws-handler-safe-send.mjs';

const ruleId = 'clubhouse-annex/ws-handler-safe-send';

function lint(code: string) {
  return new Linter().verify(code, [{
    files: ['**/*.ts'],
    languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    plugins: { 'clubhouse-annex': { rules: { 'ws-handler-safe-send': wsHandlerSafeSend } } },
    rules: { [ruleId]: 'error' },
  }], { filename: 'handler.ts' }).map(message => message.messageId ?? message.message);
}

const TABLE = "const controlMessages = { 'pty:close': (ws: WebSocket) => { close(ws); } };";
const handler = (body: string) => `${TABLE}
function handleWsMessage(ws: WebSocket, data: string): void {
  safeSend(ws, data);
  ${body}
}`;

describe('ws-handler-safe-send', () => {
  it.each([
    'ws.send(data);',
    'ws?.send(data);',
    'ws!.send(data);',
    'ws.send?.(data);',
    'ws.send!(data);',
    "ws['send'](data);",
    '(ws as WebSocket).send(data);',
    '(<WebSocket>ws).send(data);',
    '(ws satisfies WebSocket).send(data);',
    'link.ws.send(data);',
    'switch (data) { case "a": { ws.send(data); break; } }',
    'void work().then(() => ws.send(data));',
    'function reply() { ws.send(data); } reply();',
  ])('rejects a raw socket send in the handler (%s)', body => {
    expect(lint(handler(body))).toEqual(['rawSend']);
  });

  it('checks an exported handler too', () => {
    expect(lint(handler('ws.send(data);').replace('function handleWsMessage', 'export function handleWsMessage'))).toEqual(['rawSend']);
  });

  it.each(['ws.send("x");', 'void work().then(() => ws.send("x"));'])('rejects a raw socket send in the table of control messages (%s)', body => {
    expect(lint(handler('').replace('close(ws);', body))).toEqual(['rawSend']);
  });

  it.each([
    'const controlMessages = { close: closeShell };',
    'const controlMessages = { close: (socket: WebSocket) => { socket.send("x"); } };',
    'const controlMessages = { close: () => {} };',
    'const controlMessages = { ...others };',
  ])('refuses an entry whose sends it could not see (%s)', table => {
    expect(lint(handler('').replace(TABLE, table))).toEqual(['hiddenEntry']);
  });

  it('checks an entry written as a method', () => {
    expect(lint(handler('').replace(TABLE, 'const controlMessages = { close(ws: WebSocket) { ws.send("x"); } };'))).toEqual(['rawSend']);
  });

  it.each([
    ['gone', ''],
    ['not an object here', 'const controlMessages = loadMessages();'],
    ['inside a function', `function outer() { ${TABLE} }`],
  ])('fails when the table of control messages is %s', (_case, table) => {
    expect(lint(handler('').replace(TABLE, table))).toEqual(['missingHandler']);
  });

  it.each([
    handler('safeSend(ws!, data);'),
    handler('other.send(data); port.postMessage(data);'),
    handler('// ws.send(data)\n const note = "ws.send(data)";'),
    `${handler('')}\nfunction safeSend(ws: WebSocket, data: string) { ws.send(data); }`,
    `function before(ws: WebSocket) { ws.send('x'); }\n${handler('')}\nfunction after(ws: WebSocket) { ws.send('x'); }`,
  ])('allows safeSend, other receivers and sends outside the handler (%s)', code => {
    expect(lint(code)).toEqual([]);
  });

  it.each([
    'function handleSocketMessage(ws: WebSocket) { safeSend(ws, "x"); }',
    'const handleWsMessage = (ws: WebSocket) => { safeSend(ws, "x"); };',
    'function outer() { function handleWsMessage(ws: WebSocket) { safeSend(ws, "x"); } }',
    'export {};',
  ])('fails when there is no top-level handler to check (%s)', code => {
    expect(lint(code)).toEqual(['missingHandler']);
  });

  it.each([
    `${TABLE} function handleWsMessage(ws: WebSocket) { dispatch(ws); }`,
    `${TABLE} function handleWsMessage(ws: WebSocket) { safeSend(other, "x"); }`,
    `${TABLE} function handleWsMessage(ws: WebSocket) {}\nfunction after(ws: WebSocket) { safeSend(ws, "x"); }`,
  ])('fails when the handler no longer replies through safeSend (%s)', code => {
    expect(lint(code)).toEqual(['noSafeSend']);
  });

  it('is an error on the real handler file through the actual flat config, and only there', async () => {
    const root = path.resolve(__dirname, '..');
    const target = path.join(root, 'src/main/services/annex-server.ts');
    // A moved file would leave the config entry matching nothing.
    expect(existsSync(target)).toBe(true);
    const eslint = new ESLint({ cwd: root, overrideConfigFile: path.join(root, 'eslint.config.mjs') });
    const [planted] = await eslint.lintText(handler('ws.send(data);'), { filePath: target });
    expect(planted.fatalErrorCount).toBe(0);
    expect(planted.messages.filter(message => message.ruleId === ruleId)).toEqual([
      expect.objectContaining({ severity: 2, messageId: 'rawSend' }),
    ]);
    const config = await eslint.calculateConfigForFile(target);
    // The entry adds a rule; the selectors every src file has are still there.
    expect(config.rules['no-restricted-syntax']).toHaveLength(3);
    const elsewhere = await eslint.calculateConfigForFile(path.join(root, 'src/main/services/annex-client.ts'));
    expect(elsewhere.rules[ruleId]).toBeUndefined();
  });
});
