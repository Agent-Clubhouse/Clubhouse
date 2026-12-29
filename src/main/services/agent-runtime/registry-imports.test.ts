import { expect, it, vi } from 'vitest';
import { isAgentRunning } from '../agent-running';
import { agentSessionOutputRoots } from './session-output';
import { isHelperMidTurn } from '../helper-evals-capture';

// Keep runtime lookup out of the launch and session output import cycle (#4415).
vi.mock('./chat-runtime', () => { throw new Error('Runtime lookup must not load the chat implementation'); });
vi.mock('../agent-config', () => { throw new Error('Runtime lookup must not load durable configuration'); });
vi.mock('../agent-system', () => { throw new Error('Runtime lookup must not load the agent launcher'); });
vi.mock('../clubhouse-mcp/tool-registry', () => { throw new Error('Runtime lookup must not load the MCP tool registry'); });
vi.mock('../dispatcher/dispatcher-service', () => { throw new Error('Runtime lookup must not load the Dispatcher'); });
vi.mock('./chat-files', () => { throw new Error('Sent files must not load the preview service'); });
vi.mock('../headless-manager', () => { throw new Error('Checking liveness must not load headless process management'); });

it('can check live agents and their output without loading the launchers', async () => {
  expect(isAgentRunning('unregistered')).toBe(false);
  expect(isHelperMidTurn('unregistered')).toBe(false);
  expect(await agentSessionOutputRoots('unregistered')).toEqual([]);
  await import('./checkpoint-tracker');
  await import('../clubhouse-mcp/tools/helper-delivery');
  await import('../annex-held-messages');
});

it('can read sent files without loading chat file previews', async () => {
  await import('./chat-sent-files');
});

it('can load context checks and patch preparation without starting the launcher import cycle', async () => {
  await import('../context-window');
  await import('../agent-patch-delete');
});

it('can load Annex call forwarding without loading the agent launcher or configuration writers', async () => {
  await import('../annex-agent-calls');
});

it('can record usage from terminal and headless runs without loading the Dispatcher or launchers', async () => {
  await import('../terminal-usage');
  await import('../headless-exit');
});

it('can check helper activity and observe agents without loading chat or configuration writers', async () => {
  await import('../app-event-sources');
  await import('../helper-activity');
});

it.each([
  ['helper index', () => import('../helper-index')],
  ['owner delivery', () => import('../helper-ownership/owner-delivery')],
  ['helper questions', () => import('../clubhouse-mcp/tools/helper-question-tools')],
] as const)('can load %s without the launcher or MCP tool registry', async (_, load) => {
  await load();
});
