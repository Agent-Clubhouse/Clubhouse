import { describe, expect, it } from 'vitest';
import type { Agent, SatelliteConnection } from '../../../../../shared/types';
import { namespacedAgentId } from '../../../../stores/remoteProjectStore';
import { groupParticipantAgent } from './group-participant-agent';

const LOCAL = { id: 'chat-local', name: 'Atlas', color: 'blue' } as Agent;
const peer = (dispatcher: unknown): Pick<SatelliteConnection, 'id' | 'fingerprint' | 'snapshot'> => ({
  id: 'sat-1', fingerprint: 'AB:CD', snapshot: { dispatcher } as unknown as SatelliteConnection['snapshot'],
});

describe('groupParticipantAgent (#5639)', () => {
  it("is this computer's Dispatcher for its own leg", () => {
    expect(groupParticipantAgent({ hostId: 'this-computer', primary: true }, LOCAL, [])).toBe(LOCAL);
  });

  it("is a paired computer's Dispatcher chat from this computer's snapshot of it, under this computer's ids", () => {
    const agent = groupParticipantAgent({ hostId: 'peer:ab:cd', primary: false }, LOCAL, [peer({ agent: { id: 'chat-b', name: 'Nova', color: 'red' } })]);
    expect(agent).toMatchObject({ id: namespacedAgentId('sat-1', 'chat-b'), name: 'Nova', color: 'red' });
  });

  it('is null with no snapshot of that computer, so the initials show', () => {
    expect(groupParticipantAgent({ hostId: 'peer:ab:cd', primary: false }, LOCAL, [])).toBeNull();
    expect(groupParticipantAgent({ hostId: 'peer:ab:cd', primary: false }, LOCAL, [peer(null)])).toBeNull();
    expect(groupParticipantAgent({ hostId: 'elsewhere', primary: false }, LOCAL, [])).toBeNull();
  });
});
