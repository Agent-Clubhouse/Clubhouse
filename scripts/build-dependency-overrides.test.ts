import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// package.json overrides move these packages past the major version their
// consumers ask for, so check the consumers themselves still work.
const require = createRequire(import.meta.url);
const root = path.resolve(__dirname, '..');

// The callback form of image-size 0.x/1.x, which is how appdmg calls it.
type ImageSize = { width: number; height: number };
type SizeOf = (file: string, callback: (error: Error | null, size: ImageSize) => void) => void;

const measure = (sizeOf: SizeOf, file: string) => new Promise<ImageSize>((resolve, reject) => {
  sizeOf(file, (error, size) => { if (error) reject(error); else resolve(size); });
});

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

  it('gives appdmg the callback form of the patched image-size', async () => {
    // Resolve as appdmg would, on every platform: npm only installs appdmg on macOS.
    const fromAppdmg = createRequire(path.join(root, 'node_modules', 'appdmg', 'package.json'));
    expect(realpathSync.native(fromAppdmg.resolve('image-size')))
      .toBe(realpathSync.native(path.join(root, 'build', 'appdmg-image-size', 'index.js')));

    const sizeOf = fromAppdmg('image-size') as SizeOf;
    await expect(measure(sizeOf, path.join(root, 'assets', 'icon.png')))
      .resolves.toMatchObject({ width: 720, height: 720 });
    await expect(measure(sizeOf, path.join(root, 'assets', 'no-such-image.png')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.runIf(process.platform === 'darwin')('measures the DMG maker\'s default background from appdmg', async () => {
    const fromMaker = createRequire(require.resolve('@electron-forge/maker-dmg'));
    const installer = fromMaker.resolve('electron-installer-dmg');
    const appdmg = createRequire(installer).resolve('appdmg');
    const sizeOf = createRequire(appdmg)('image-size') as SizeOf;

    // electron-installer-dmg's choice when the maker sets no background.
    const background = path.join(path.dirname(installer), '..', 'resources', 'mac', 'background.png');
    await expect(measure(sizeOf, background)).resolves.toMatchObject({ width: 658, height: 498 });
  });
});
