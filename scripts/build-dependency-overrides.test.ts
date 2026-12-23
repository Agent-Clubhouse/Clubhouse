import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// package.json overrides move these packages past the major version their
// consumers ask for, so check the consumers themselves still work.
const require = createRequire(import.meta.url);

describe('overridden build dependencies', () => {
  it('formats an HTML template error with the patched HTML and CSS parsers', () => {
    const formatError = require('html-webpack-plugin/lib/errors.js') as (error: Error, context: string) => { toString(): string };
    const error = new Error('Unexpected <token> & "quote" in a < b');
    error.stack = `Error: ${error.message}\n    at render (/src/index.html:3:7)\n    at html-plugin-evaluation:1:1`;
    const text = formatError(error, '/src').toString();
    expect(text).toContain('Error: Unexpected <token> & "quote" in a < b');
    expect(text).toContain('- index.html:3 render');
    expect(text).not.toContain('html-plugin-evaluation');
  });

  it('exchanges messages through the dev server\'s SockJS WebSocket library', async () => {
    const sockjsRequire = createRequire(require.resolve('sockjs'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the package ships no types
    const FayeWebSocket = sockjsRequire('faye-websocket') as any;
    const server = createServer();
    server.on('upgrade', (request, socket, head) => {
      const ws = new FayeWebSocket(request, socket, head);
      ws.on('message', (event: { data: string }) => { ws.send(`echo ${event.data}`); });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      const client = new FayeWebSocket.Client(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      const closed = new Promise<void>((resolve) => { client.on('close', () => { resolve(); }); });
      const reply = await new Promise<string>((resolve, reject) => {
        client.on('error', (event: { message: string }) => { reject(new Error(event.message)); });
        client.on('message', (event: { data: string }) => { resolve(event.data); });
        client.on('open', () => { client.send('héllo'); });
      });
      expect(reply).toBe('echo héllo');
      client.close();
      await closed;
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
  });
});
