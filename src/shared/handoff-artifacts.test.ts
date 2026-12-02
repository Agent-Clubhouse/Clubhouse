import { expect, it } from 'vitest';
import { parseArtifactSaveRequest } from './handoff-artifacts';
const id = '11111111-1111-4111-8111-111111111111';
it.each(['save', 'cancel', 'decline'])('accepts the strict %s human request', action => {
  expect(parseArtifactSaveRequest({ action, id })).toEqual({ action, id });
});
it.each([{ action: 'decline' }, { action: 'decline', id: 'bad' }, { action: 'decline', id, path: '/untrusted' }, { action: ['decline'], id }, { action: 'withdraw', id }, null])('refuses malformed request %j', raw => {
  expect(() => parseArtifactSaveRequest(raw)).toThrow('artifact_invalid');
});

import { parseHandoffArtifactOffer } from './handoff-artifacts';
const machine = Array(32).fill('aa').join(':');
const artifactOffer = (actor: unknown) => ({ v: 1, kind: 'artifact', id, createdAt: 1, expiresAt: 2,
  from: { machine, actor, name: 'Sender' }, to: { machine }, state: 'offered',
  manifest: { v: 1, kind: 'artifact', file: { name: 'file.txt', size: 0, sha256: 'a'.repeat(64) }, inspection: { detected: 'text', archive: false, coverage: 'raw-text' }, manifest_sha256: 'b'.repeat(64) } });
it.each(['human', 'agent', 'dispatcher'])('preserves the closed %s actor', actor => {
  expect(parseHandoffArtifactOffer(artifactOffer(actor)).from.actor).toBe(actor);
});
it.each(['user', 'Agent', 'phone', {}, null])('refuses an unknown actor %j', actor => {
  expect(() => parseHandoffArtifactOffer(artifactOffer(actor))).toThrow();
});
