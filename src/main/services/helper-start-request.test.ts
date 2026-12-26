import { expect, it } from 'vitest';
import { AUTO_CLI, autoOffRefusal, refusal } from './helper-start-request';

it('keeps the Auto CLI sentinel stable', () => {
  expect(AUTO_CLI).toBe('auto');
});

it('separates the orchestrator and user explanations for a refused start', () => {
  expect(refusal('no_candidate', 'Try another CLI.', 'No CLI is available.')).toEqual({
    ok: false, code: 'no_candidate', message: 'Try another CLI.', userReason: 'No CLI is available.',
  });
});

it.each([
  { view: undefined, reason: 'It isn’t turned on' },
  {
    view: {
      effective: false, source: 'project', reason: 'project_off',
      scopes: { app: { value: true, editable: false } },
    },
    reason: 'This project turned it off',
  },
] as const)('explains why Auto is off ($reason) and suggests recovery only to the orchestrator', ({ view, reason }) => {
  expect(autoOffRefusal(view)).toEqual({
    ok: false, code: 'auto_off',
    message: `Smart routing is off for you: ${reason}. Name a CLI, or ask the user to turn it on.`,
    userReason: `Smart routing is off: ${reason}.`,
  });
});
