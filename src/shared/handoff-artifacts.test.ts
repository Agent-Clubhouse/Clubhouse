import { expect, it } from 'vitest';
import { parseArtifactSaveRequest } from './handoff-artifacts';
const id = '11111111-1111-4111-8111-111111111111';
it.each(['save', 'cancel', 'decline'])('accepts the strict %s human request', action => {
  expect(parseArtifactSaveRequest({ action, id })).toEqual({ action, id });
});
it.each([{ action: 'decline' }, { action: 'decline', id: 'bad' }, { action: 'decline', id, path: '/untrusted' }, { action: ['decline'], id }, { action: 'withdraw', id }, null])('refuses malformed request %j', raw => {
  expect(() => parseArtifactSaveRequest(raw)).toThrow('artifact_invalid');
});
