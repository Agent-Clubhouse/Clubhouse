import { expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: mocks }));
import { app } from './app';
import { IPC } from '../shared/ipc-channels';

it('keeps legacy notifications compatible and carries optional request tokens through clicks', async () => {
  await app.app.sendNotification('Title', 'Body', true, 'a', 'p');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.APP.SEND_NOTIFICATION, 'Title', 'Body', true, 'a', 'p');
  await app.app.sendNotification('Title', 'Body', true, 'a', 'p', 'token-B');
  expect(mocks.invoke).toHaveBeenLastCalledWith(IPC.APP.SEND_NOTIFICATION, 'Title', 'Body', true, 'a', 'p', 'token-B');
  const clicked = vi.fn();
  app.app.onNotificationClicked(clicked);
  const listener = mocks.on.mock.calls.at(-1)![1];
  listener({}, 'a', 'p', 'token-B');
  expect(clicked).toHaveBeenLastCalledWith('a', 'p', 'token-B');
  listener({}, 'a', 'p');
  expect(clicked).toHaveBeenLastCalledWith('a', 'p');
});
