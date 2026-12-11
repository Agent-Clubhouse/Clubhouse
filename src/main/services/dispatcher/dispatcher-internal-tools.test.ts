import { describe, expect, it } from 'vitest';
import { DISPATCHER_INTERNAL_TOOLS, preapprovedClubhouseToolsFor } from './dispatcher-internal-tools';

describe('internal voice context writer', () => {
  it('is concealed with the other internal tools and preapproved only for the durable Dispatcher chat', () => {
    expect(DISPATCHER_INTERNAL_TOOLS.has('voice_call_context')).toBe(true);
    expect(preapprovedClubhouseToolsFor('durable', true)).toContain('voice_call_context');
    expect(preapprovedClubhouseToolsFor('durable', false)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('helper', true)).toBeUndefined();
  });
});
