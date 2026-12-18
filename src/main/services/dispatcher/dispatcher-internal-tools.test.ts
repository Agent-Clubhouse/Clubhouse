import { describe, expect, it } from 'vitest';
import {
  DISPATCHER_CONTROLLER_PREAPPROVED_TOOLS,
  DISPATCHER_CORE_TOOLS,
  DISPATCHER_INTERNAL_TOOLS,
  DISPATCHER_PREAPPROVED_VISIBLE_TOOLS,
  isDispatcherCoreTool,
  preapprovedClubhouseToolsFor,
} from './dispatcher-internal-tools';

describe('internal voice context writer', () => {
  it('is concealed with the other internal tools and preapproved for the durable Dispatcher chat and controller (#5929)', () => {
    expect(DISPATCHER_INTERNAL_TOOLS.has('voice_call_context')).toBe(true);
    expect([...DISPATCHER_CONTROLLER_PREAPPROVED_TOOLS]).toEqual(['voice_call_context']);
    expect(preapprovedClubhouseToolsFor('durable', true)).toContain('voice_call_context');
    expect(preapprovedClubhouseToolsFor('durable', false, true)).toEqual(['voice_call_context']);
    expect(preapprovedClubhouseToolsFor('durable', false, false)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('durable', false)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('helper', true)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('helper', false, true)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('quick', false, true)).toBeUndefined();
  });
});

describe('preapproved visible tools (#5640)', () => {
  it('voice_offer_floor skips the CLI ask for the durable Dispatcher chat only', () => {
    expect([...DISPATCHER_PREAPPROVED_VISIBLE_TOOLS]).toEqual(['voice_offer_floor']);
    expect(preapprovedClubhouseToolsFor('durable', true)).toEqual(['start_work', 'tell_user', 'voice_call_context', 'voice_offer_floor']);
    expect(preapprovedClubhouseToolsFor('durable', false)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('helper', true)).toBeUndefined();
    expect(preapprovedClubhouseToolsFor('quick', true)).toBeUndefined();
  });

  it('is neither concealed nor core', () => {
    for (const tool of DISPATCHER_PREAPPROVED_VISIBLE_TOOLS) {
      expect(DISPATCHER_INTERNAL_TOOLS.has(tool)).toBe(false);
      expect(DISPATCHER_CORE_TOOLS.has(tool)).toBe(false);
      expect(isDispatcherCoreTool(tool)).toBe(false);
    }
  });
});
