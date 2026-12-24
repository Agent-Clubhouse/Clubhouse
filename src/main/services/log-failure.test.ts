import { expect, it, vi } from 'vitest';
import { appLog } from './log-service';
import { logFailure } from './log-failure';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

it('warns with the message of what was thrown next to the given details', () => {
  logFailure('core:mcp', 'Could not save', new Error('disk full'), { projectId: 'p1' });
  expect(appLog).toHaveBeenLastCalledWith('core:mcp', 'warn', 'Could not save', { meta: { projectId: 'p1', error: 'disk full' } });
  logFailure('core:mcp', 'Could not save', 'plain text');
  expect(appLog).toHaveBeenLastCalledWith('core:mcp', 'warn', 'Could not save', { meta: { error: 'plain text' } });
  logFailure('core:mcp', 'Could not save', 'plain text', {}, 'error');
  expect(appLog).toHaveBeenLastCalledWith('core:mcp', 'error', 'Could not save', { meta: { error: 'plain text' } });
});
