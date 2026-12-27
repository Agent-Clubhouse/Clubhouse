import { expect, it, vi } from 'vitest';
import { isAgentRunning } from '../agent-running';
import { ChatAgentRuntime, getAgentRuntime, listChatRuntimes } from './index';

// Keep runtime lookup out of the launch and session output import cycle (#4415).
vi.mock('../agent-config', () => { throw new Error('Runtime lookup must not load durable configuration'); });
vi.mock('./chat-files', () => { throw new Error('Runtime lookup must not load chat file access'); });
vi.mock('../headless-manager', () => { throw new Error('Checking liveness must not load headless process management'); });

it('can look up runtimes and check liveness without loading the launchers', () => {
  expect(ChatAgentRuntime).toBeTypeOf('function');
  expect(listChatRuntimes()).toEqual([]);
  expect(getAgentRuntime('unregistered')).toBeUndefined();
  expect(isAgentRunning('unregistered')).toBe(false);
});
