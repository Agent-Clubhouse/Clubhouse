import { describe, expect, it } from 'vitest';
import { isRemoteGroupCreateOnHostResponse } from './remote-group-parity';

describe('a paired desktop’s create-on-host reply (#5094)', () => {
  const reply = (extra: Record<string, unknown>) => ({
    outcome: { requestId: 'rc_1', host: 'aa', hostName: 'Studio', status: 'busy', reason: 'Not confirmed yet.', ...extra },
  });

  it.each([{}, { maybeCreated: undefined }, { maybeCreated: true }])('is accepted with %o', (extra) => {
    expect(isRemoteGroupCreateOnHostResponse(reply(extra))).toBe(true);
  });

  // Anything else would be read as true or false by chance.
  it.each([false, null, 'true', 1])('is refused with maybeCreated %o', (maybeCreated) => {
    expect(isRemoteGroupCreateOnHostResponse(reply({ maybeCreated }))).toBe(false);
  });
});
