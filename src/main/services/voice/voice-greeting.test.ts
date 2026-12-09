/**
 * The call greeting's wording: first person, generic, and never naming the
 * role or its controller (the same words voice-model-facing-words.test.ts
 * keeps out of every model-facing string).
 */
import { describe, it, expect, vi } from 'vitest';
import { CALL_GREETING_INSTRUCTION, CALL_GREETING_LINE, CALL_GREETING_TRIGGER, triggerCallGreeting } from './voice-greeting';

/** The words that would make the voice speak of itself in the third person. */
const THIRD_PERSON = /\bdispatcher\b|\bcontroller\b/i;

describe('the call greeting', () => {
  it('never names the role or its controller', () => {
    expect(CALL_GREETING_INSTRUCTION).not.toMatch(THIRD_PERSON);
  });

  it('asks the voice to speak first, briefly and in the first person, with a generic example', () => {
    expect(CALL_GREETING_INSTRUCTION).toMatch(/^As soon as the call starts, speak first/);
    expect(CALL_GREETING_INSTRUCTION).toContain('one or two short, casual sentences, in the first person');
    expect(CALL_GREETING_INSTRUCTION).toContain('"Hey, what\'s going on?"');
  });

  it('greets once, says nothing about their work, and yields to the person', () => {
    expect(CALL_GREETING_INSTRUCTION).toContain('Greet only once, at the start; never again in this call, even after a pause.');
    expect(CALL_GREETING_INSTRUCTION).toContain('no status, no news and nothing about their work');
    expect(CALL_GREETING_INSTRUCTION).toContain('If they start talking, stop and listen.');
  });

  it('names no one: it uses only what the voice is already told', () => {
    expect(CALL_GREETING_INSTRUCTION).not.toMatch(/\$\{|Navi|Juniper/);
  });
});

describe('the greeting trigger hands a backend both the ask and the exact line', () => {
  it('passes the trigger and the line, once, to a backend that offers opening prompts', () => {
    const promptStart = vi.fn();
    expect(triggerCallGreeting({ promptStart, isClosed: false }, { supportsOpeningPrompt: true })).toBe(true);
    expect(promptStart).toHaveBeenCalledWith(CALL_GREETING_TRIGGER, CALL_GREETING_LINE);
    expect(CALL_GREETING_LINE).not.toMatch(THIRD_PERSON);
  });
});
