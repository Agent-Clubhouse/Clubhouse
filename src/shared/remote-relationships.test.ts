import { expect, it } from 'vitest';
import { parseRelationshipAction, parseRelationshipSelection } from './remote-relationships';

it('accepts only registered-ID-shaped selections and the allocated personal operations', () => {
  expect(parseRelationshipSelection({ projectId: 'p', agentId: 'a' })).toEqual({ projectId: 'p', agentId: 'a' });
  expect(parseRelationshipAction({ kind: 'remove-source', fromId: 'a', toId: 'b', source: 'card_link' })).toMatchObject({ source: 'card_link' });
  for (const selection of [null, [], { projectId: '/path', agentId: 'a', path: '/private' }, { projectId: 'p', agentId: 'a@other-host' }]) {
    expect(() => parseRelationshipSelection(selection)).toThrow('invalid_relationship_selection');
  }
  for (const action of [null, [], { kind: 'remove-source', fromId: 'a', toId: 'b', source: 'helper' },
    { kind: 'set-tools', fromId: 'a', toId: 'b', allow: ['invented'] },
    { kind: 'set-tools', fromId: 'a', toId: 'b', allow: [], actorId: 'dispatcher' },
    { kind: 'connect', targetId: 'b', twoWay: false, allow: [], allowBack: ['send_message'] }]) {
    expect(() => parseRelationshipAction(action)).toThrow('invalid_relationship_action');
  }
});
