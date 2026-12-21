import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolResult } from '../types';
import { emptyPane } from '../../../../shared/agent-panel-mcp';
const mocks = vi.hoisted(() => ({ register: vi.fn(), state: vi.fn(), command: vi.fn() }));
vi.mock('../tool-registry', () => ({ registerGlobalTool: mocks.register }));
vi.mock('../../agent-panel-mcp-bridge', () => ({ paneState: mocks.state, commandPane: mocks.command }));
import { registerPaneTools } from './pane-tools';
type Handler = (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>;
function handler(name: string): Handler { return mocks.register.mock.calls.find(call => call[0] === name)![2] as Handler; }
describe('pane tools', () => {
 beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.mockReturnValue({ ...emptyPane(), open: true, surface: 'changes', follow: false, selection: { path: 'a', startLine: 2, endLine: 3 } });
  mocks.command.mockReturnValue(emptyPane());
  registerPaneTools();
 });
 it('registers three own-panel tools with zero grant requirements', () => {
  expect(mocks.register).toHaveBeenCalledTimes(3);
  for (const call of mocks.register.mock.calls) {
   expect(call[3]).toEqual({ grant: [], group: 'agentPanel' });
   expect(call[1].description).toContain('calling agent');
  }
 });
 it('returns full state from the authenticated identity', async () => {
  const result = await handler('pane_state')('caller', {});
  expect(mocks.state).toHaveBeenCalledWith('caller');
  expect(JSON.parse(result.content[0].text!)).toMatchObject({ open: true, surface: 'changes', follow: false, selection: { path: 'a' } });
 });
 it('closes only the caller panel', async () => {
  await handler('pane_close')('caller', {});
  expect(mocks.command).toHaveBeenCalledWith('caller', null);
 });
 it('opens only the caller panel', async () => {
  await handler('pane_open')('caller', { surface: 'terminal' });
  expect(mocks.command).toHaveBeenCalledWith('caller', { surface: 'terminal' });
 });
 it.each(['pane_state', 'pane_open', 'pane_close'])('refuses foreign IDs without reading or mutating any panel: %s', async name => {
  const result = await handler(name)('caller', { agentId: 'victim', surface: 'terminal' });
  expect(result.isError).toBe(true);
  expect(mocks.state).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
 });
});
